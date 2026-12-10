/**
 * `update_meeting_schedule` — change the club's standing meeting time, its
 * free-text schedule line and its default meeting length (#1514).
 *
 * ## Preview, then apply, in the conversation (the `edit_agenda` shape)
 *
 * A call WITHOUT `planHash` writes nothing and returns the plan: old → new for
 * each field sent, the future meetings a time change will delete and recreate,
 * the touched ones that will keep their old time, and a planHash. The SAME call
 * with that hash re-plans and applies. A mismatch is `PLAN_STALE` carrying the
 * fresh plan.
 *
 * ## What a time change does to future meetings
 *
 * Nothing new: it goes through `saveRecurrenceRule`, the browser's own save,
 * with the stored rule read back and only `timeOfDay` changed so every other
 * field is byte-identical. That deletes each future meeting nobody has touched
 * that sits on the old pattern's dates and tops the schedule up under the new
 * time. "Touched" is `findPristineEmptyMeetingIds`. A touched meeting keeps its
 * old time; those are moved one at a time in the app.
 *
 * The plan has to name EXACTLY the meetings the save will delete.
 * `selectOldPatternMeetings` (`recurrence-rule-logic.ts`) is the one selection
 * both the delete and this preview use, and the replacements are the top-up's
 * own slot logic (`planTopUpInstants`) run on what will remain, so a meeting is
 * listed as `recreated` only when the apply really creates it; a deleted one
 * with no replacement is listed apart. The planHash covers the stored rule, the
 * text, the length, the replacements AND both meeting sets, so a meeting
 * someone touches, or a slot the clock passes, between preview and apply is
 * `PLAN_STALE`.
 *
 * The apply is ONE transaction: lock the rule row, re-plan, compare the hash,
 * write the club columns, save the rule (delete, top-up). A throw anywhere
 * rolls the club columns back too, and a web save of the same rule waits on the
 * lock. The delete acts on the set selected inside that transaction; if it
 * differs from the planned set the transaction rolls back and the call is
 * `PLAN_STALE`.
 *
 * ## The other two fields
 *
 * The schedule line is never rewritten on its own: a time change with no
 * `scheduleText` only WARNS that the line may now be stale. Both club columns
 * go through `applyClubScheduleSettingsUpdate`, a sparse write — the profile
 * seam replaces district and mission when they are omitted. They are written
 * BEFORE the rule, so meetings recreated by the time change take the new default
 * length.
 *
 * ## Location, default location, default link (#1699)
 *
 * `location` is the standing rule's location, written through
 * `saveRecurrenceRuleIn` with the stored rule read back and only that field
 * changed. It changes no dates, so no meeting is deleted: meetings already on
 * the calendar keep their location (as in the browser), the plan counts them and
 * names `edit_meeting`. `defaultLocation` and `defaultJoinUrl` are the club's
 * defaults, validated by `clubProfileSchema`'s own fields and written sparsely
 * in the same transaction. All three: sent means change, omitted leaves alone.
 *
 * ## Refusals
 *
 * `FORBIDDEN` for a plain member, `ARCHIVED` for an archived club (both from
 * `authorizeToken`, which runs BEFORE the input bounds are checked, so a member
 * never learns them), `VALIDATION` for no field, a bad time or length, or a
 * time change on a club with no standing rule or with its schedule switched off.
 */
import { and, eq, gte } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { clubs, meetings } from "#/db/schema";
import {
	MAX_DEFAULT_MEETING_MINUTES,
	MAX_SCHEDULE_TEXT_CHARS,
	normalizeScheduleText,
} from "#/lib/club-schedule-settings";
import { utcToZonedWallTime } from "#/lib/datetime";
import { planHash } from "#/lib/mcp-plan";
import { MEETING_FIELDS } from "#/lib/meeting-limits";
import type { VenueRef } from "#/lib/venue";
import {
	applyClubScheduleSettingsUpdate,
	clubProfileSchema,
} from "#/server/clubs-logic";
import {
	getRecurrenceRule,
	lockRecurrenceRule,
	type RecurrenceRuleInput,
	type RecurrenceRuleRow,
	ruleToInput,
	saveRecurrenceRuleIn,
	selectOldPatternMeetings,
} from "#/server/recurrence-rule-logic";
import { type DbOrTx, planTopUpInstants } from "#/server/schedule-topup-logic";
import {
	loadVenueShort,
	previewVenueLabel,
	resolveVenuePick,
	resolveVenueWriteKeeping,
} from "#/server/venue-logic";
import { authorizeToken } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";
import {
	assertPickAllowed,
	assertTextOrPick,
	type PickPlan,
	pickSent,
	planVenuePick,
	ROOM_INPUT,
	VENUE_ID_INPUT,
} from "./venue-input";

export const UPDATE_MEETING_SCHEDULE_TOOL = "update_meeting_schedule";

export const NO_STANDING_RULE_MESSAGE =
	"This club has no standing meeting schedule yet. Set up a meeting schedule in the app first.";
export const NOTHING_TO_CHANGE_MESSAGE =
	"Send at least one of timeOfDay, location, venueId, room, scheduleText, defaultMeetingMinutes, defaultLocation, defaultVenueId, defaultRoom or defaultJoinUrl.";
export const NO_RULE_FOR_LOCATION_MESSAGE =
	"This club has no standing meeting schedule yet, so there is no schedule location to change. Set up a meeting schedule in the app first, or send defaultLocation to set the club's default location.";
export const LOCATION_KEEPS_NOTE =
	"Meetings already on the calendar keep their current location. Use edit_meeting to move them. Meetings whose location or video-call link then differs from the defaults keep their old time if the time later changes.";
export const DEFAULT_KEEPS_NOTE =
	"Meetings that already exist keep their current location and video-call link. Use edit_meeting to change them. Meetings whose location or video-call link then differs from the defaults keep their old time if the time later changes.";
export const BAD_TIME_MESSAGE =
	"timeOfDay must be a club-local 24-hour time like 18:45.";
export const SWITCHED_OFF_MESSAGE =
	"This club's standing meeting schedule is switched off, so a new time would delete meetings and create none. Switch the schedule on in the app first, then change the time.";
export const TOUCHED_NOTE =
	"Someone has touched this meeting, so it keeps its old time. Move it on its own in the app.";
export const DEFAULTS_DIFFER_NOTE =
	"This meeting's length, venue or video-call link differs from the club's current default length, venue or video-call link. The club's default was probably changed after the meeting was created, so it stays at its old time. Move it on its own in the app.";
const STALE_PLAN_MESSAGE =
	"The club's schedule or its meetings changed since that preview. Show the user the fresh plan and ask again.";

const MAX_LOCATION_INPUT_CHARS = 10_000;

/** A meeting's location, as the browser validates it; blank is null. */
const LOCATION_FIELD = MEETING_FIELDS.location
	.transform((v) => (v.length === 0 ? null : v))
	.nullable()
	.optional();

const inputSchema = {
	clubId: z.string().uuid(),
	timeOfDay: z
		.string()
		.optional()
		.describe("The standing meeting time, club-local 24-hour HH:mm."),
	scheduleText: z
		.string()
		.max(MAX_SCHEDULE_TEXT_CHARS)
		.nullable()
		.optional()
		.describe(
			"The free-text schedule line shown to guests, e.g. '2nd & 4th Thursday, 6:45-7:45 PM'. null clears it. Never changed unless sent.",
		),
	defaultMeetingMinutes: z
		.number()
		.int()
		.positive()
		.max(MAX_DEFAULT_MEETING_MINUTES)
		.optional()
		.describe("The length new meetings get. Existing meetings keep theirs."),
	// The three location inputs are plain strings here and are validated again
	// with the browser's own schemas via `checked(...)` in the handler: those
	// schemas carry transforms, which zod cannot represent in the JSON schema the
	// MCP SDK publishes for the tool (z.toJSONSchema throws). The cap only bounds
	// the work `checked` does.
	location: z
		.string()
		.max(MAX_LOCATION_INPUT_CHARS)
		.nullable()
		.optional()
		.describe(
			"The standing schedule's meeting location, free text. null clears it (new meetings then use the club's default location). Needs an existing standing schedule. Meetings already on the calendar keep their location.",
		),
	defaultLocation: z
		.string()
		.max(MAX_LOCATION_INPUT_CHARS)
		.nullable()
		.optional()
		.describe(
			"The club's default meeting location. null clears it. Meetings that already exist keep theirs.",
		),
	// The venue pairs (#1705). Each pair is independent: sending one never
	// touches the other, and neither is sent with its own free-text field.
	venueId: VENUE_ID_INPUT.describe(
		"The standing schedule's venue, an id from list_venues. null clears the venue and its room. Do not send it with location. Needs an existing standing schedule. The club default is untouched.",
	),
	room: ROOM_INPUT.describe(
		"The standing schedule's room. Alone, it changes the room at the schedule's current venue (VALIDATION when it has none); null clears only the room.",
	),
	defaultVenueId: VENUE_ID_INPUT.describe(
		"The club's default venue, an id from list_venues. null clears the venue and its room. Do not send it with defaultLocation. The standing schedule is untouched.",
	),
	defaultRoom: ROOM_INPUT.describe(
		"The club's default room. Alone, it changes the room at the club's current default venue; null clears only the room.",
	),
	defaultJoinUrl: z
		.string()
		.max(MAX_LOCATION_INPUT_CHARS)
		.nullable()
		.optional()
		.describe(
			"The club's default video-call link, validated like the club settings page. null clears it. Meetings that already exist keep theirs.",
		),
	planHash: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned to apply that plan.",
		),
};

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

type Change<T> = { from: T; to: T };

type MeetingLine = {
	meetingId: string;
	/** Club-local date, YYYY-MM-DD. */
	date: string;
	/** Club-local HH:mm now. */
	time: string;
};

type SchedulePlan = {
	clubId: string;
	timezone: string;
	/** Only the fields that CHANGE; a field sent with its current value is absent. */
	changes: {
		timeOfDay?: Change<string>;
		scheduleText?: Change<string | null>;
		defaultMeetingMinutes?: Change<number>;
		location?: Change<string | null>;
		defaultLocation?: Change<string | null>;
		defaultJoinUrl?: Change<string | null>;
	};
	/**
	 * Present only when a venue pair was sent (#1705): each pair's resolved pick
	 * with a snapshot of its venue, so a rename, address edit or archive between
	 * preview and apply is `PLAN_STALE`. `null` for a pair that was not sent.
	 */
	venuePicks?: { schedule: PickPlan | null; default: PickPlan | null };
	/** Future `scheduled` meetings that keep their current location and link; 0 when no location field changes. */
	futureMeetingsKeepingLocation: number;
	/** Stored club defaults, so a browser edit to them between preview and apply is `PLAN_STALE`. */
	storedClubDefaults: {
		defaultLocation: string | null;
		defaultJoinUrl: string | null;
	};
	noop: boolean;
	/** What a meeting made from now on gets: the sent default length, else the stored one. */
	lengthForNewMeetings: number;
	/** Deleted, and the save creates a replacement on the same date at `newTime`. */
	recreated: (MeetingLine & { newTime: string })[];
	/** Deleted with NO replacement (the top-up will not create one): lost. */
	removedWithoutReplacement: MeetingLine[];
	/** Every meeting the save's top-up will create, from the top-up's own slot logic. */
	created: { date: string; time: string; location: string | null }[];
	/** Touched meetings on the old pattern: they keep their time. */
	staying: (MeetingLine & { note: string })[];
	/** The stored rule the time change is made on top of (no timestamps). */
	storedRule: RecurrenceRuleInput | null;
	/** The line as stored, when a time change leaves it possibly stale. */
	currentScheduleText: string | null;
	warnings: string[];
};

function wallTime(instant: Date, tz: string): { date: string; time: string } {
	const w = utcToZonedWallTime(instant, tz);
	return { date: w.slice(0, 10), time: w.slice(11, 16) };
}

type Args = {
	timeOfDay?: string;
	scheduleText?: string | null;
	defaultMeetingMinutes?: number;
	location?: string | null;
	defaultLocation?: string | null;
	defaultJoinUrl?: string | null;
	venueId?: string | null;
	room?: string | null;
	defaultVenueId?: string | null;
	defaultRoom?: string | null;
};

/** Build the plan from what is stored now. Read-only. */
async function buildPlan(
	conn: DbOrTx,
	clubId: string,
	args: Args,
	now: Date,
	lock = false,
): Promise<{
	plan: SchedulePlan;
	rule: RecurrenceRuleRow | null;
	/** The club default's stored pair, for the write. */
	current: VenueRef;
}> {
	const [clubRow] = await conn
		.select({
			timezone: clubs.timezone,
			meetingSchedule: clubs.meetingSchedule,
			defaultMeetingMinutes: clubs.defaultMeetingMinutes,
			defaultVenueId: clubs.defaultVenueId,
			defaultRoom: clubs.defaultRoom,
			defaultJoinUrl: clubs.defaultJoinUrl,
		})
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	// Unreachable: authorization just resolved this club.
	if (!clubRow) throw new McpError("NOT_FOUND", "Club not found.");

	const rule = await getRecurrenceRule(clubId, conn);
	// The stored locations the plan compares with and shows (#1702): each
	// pair's short label, as every reader renders it.
	const club = {
		...clubRow,
		defaultLocation: await loadVenueShort(conn, {
			venueId: clubRow.defaultVenueId,
			room: clubRow.defaultRoom,
		}),
	};
	const ruleLocation = rule ? await loadVenueShort(conn, rule) : null;
	if (args.timeOfDay !== undefined && !rule) {
		throw new McpError("VALIDATION", NO_STANDING_RULE_MESSAGE);
	}
	const schedulePickArgs = { venueId: args.venueId, room: args.room };
	const defaultPickArgs = {
		venueId: args.defaultVenueId,
		room: args.defaultRoom,
	};
	if ((args.location !== undefined || pickSent(schedulePickArgs)) && !rule) {
		throw new McpError("VALIDATION", NO_RULE_FOR_LOCATION_MESSAGE);
	}
	// The venue picks (#1705), each resolved against its own stored pair.
	const schedulePick =
		rule && pickSent(schedulePickArgs)
			? await planVenuePick(
					conn,
					clubId,
					{ venueId: rule.venueId, room: rule.room },
					schedulePickArgs,
					{ venueId: "venueId", room: "room" },
					{ lock },
				)
			: null;
	const defaultPick = pickSent(defaultPickArgs)
		? await planVenuePick(
				conn,
				clubId,
				{ venueId: clubRow.defaultVenueId, room: clubRow.defaultRoom },
				defaultPickArgs,
				{ venueId: "defaultVenueId", room: "defaultRoom" },
				{ lock },
			)
		: null;

	const changes: SchedulePlan["changes"] = {};
	const warnings: string[] = [];
	const recreated: SchedulePlan["recreated"] = [];
	const removedWithoutReplacement: SchedulePlan["removedWithoutReplacement"] =
		[];
	// The instants the save's top-up will create; located below, once every
	// field's new value is known.
	let topUpInstants: Date[] = [];
	let staying: SchedulePlan["staying"] = [];

	if (
		rule &&
		args.timeOfDay !== undefined &&
		args.timeOfDay !== rule.timeOfDay
	) {
		if (!rule.enabled) {
			throw new McpError("VALIDATION", SWITCHED_OFF_MESSAGE);
		}
		const newTime = args.timeOfDay;
		changes.timeOfDay = { from: rule.timeOfDay, to: newTime };
		const { deleted, kept } = await selectOldPatternMeetings(
			rule,
			clubId,
			club.timezone,
			now,
			conn,
		);

		// The replacements: the top-up's own slot logic, on the meetings that will
		// remain and the rule as it will be stored.
		const gone = new Set(deleted.map((m) => m.id));
		const remaining = (
			await conn
				.select({
					id: meetings.id,
					scheduledAt: meetings.scheduledAt,
					status: meetings.status,
					slotDate: meetings.slotDate,
				})
				.from(meetings)
				.where(eq(meetings.clubId, clubId))
		).filter((m) => !gone.has(m.id));
		const instants = planTopUpInstants({
			rule: { ...rule, timeOfDay: newTime },
			timezone: club.timezone,
			existing: remaining,
			now,
		});
		topUpInstants = instants;
		const createdByDate = new Map(
			instants.map((i) => {
				const w = wallTime(i, club.timezone);
				return [w.date, w.time] as const;
			}),
		);

		for (const m of deleted) {
			const line = wallTime(m.scheduledAt, club.timezone);
			const replacementTime = createdByDate.get(line.date);
			if (replacementTime === undefined) {
				removedWithoutReplacement.push({ meetingId: m.id, ...line });
			} else {
				recreated.push({
					meetingId: m.id,
					...line,
					newTime: replacementTime,
				});
			}
		}
		staying = kept.map((m) => ({
			meetingId: m.id,
			...wallTime(m.scheduledAt, club.timezone),
			note:
				m.reason === "defaults_differ" ? DEFAULTS_DIFFER_NOTE : TOUCHED_NOTE,
		}));
		if (removedWithoutReplacement.length > 0) {
			warnings.push(
				`${removedWithoutReplacement.length} meeting${removedWithoutReplacement.length === 1 ? "" : "s"} under \`removedWithoutReplacement\` will be deleted and no meeting will take ${removedWithoutReplacement.length === 1 ? "its" : "their"} place, because the new time has already passed or the schedule is already full.`,
			);
		}
	}

	if (args.scheduleText !== undefined) {
		const next = normalizeScheduleText(args.scheduleText);
		if (next !== club.meetingSchedule) {
			changes.scheduleText = { from: club.meetingSchedule, to: next };
		}
	}
	if (
		args.defaultMeetingMinutes !== undefined &&
		args.defaultMeetingMinutes !== club.defaultMeetingMinutes
	) {
		changes.defaultMeetingMinutes = {
			from: club.defaultMeetingMinutes,
			to: args.defaultMeetingMinutes,
		};
	}

	// A field sent with its stored value is not a change.
	const differs = <T>(sent: T | undefined, stored: T): Change<T> | undefined =>
		sent !== undefined && sent !== stored
			? { from: stored, to: sent }
			: undefined;
	const pickChange = (
		pick: PickPlan,
		stored: string | null,
	): Change<string | null> | undefined =>
		pick.changed ? { from: stored, to: pick.label } : undefined;
	const locationChange = schedulePick
		? pickChange(schedulePick, ruleLocation)
		: rule && differs(args.location, ruleLocation);
	if (locationChange) changes.location = locationChange;
	const defaultLocationChange = defaultPick
		? pickChange(defaultPick, club.defaultLocation)
		: differs(args.defaultLocation, club.defaultLocation);
	if (defaultLocationChange) changes.defaultLocation = defaultLocationChange;
	const defaultJoinUrlChange = differs(
		args.defaultJoinUrl,
		club.defaultJoinUrl,
	);
	if (defaultJoinUrlChange) changes.defaultJoinUrl = defaultJoinUrlChange;

	// Every location change (and a time change) goes through the rule save, whose
	// top-up always runs. A location-only change deletes nothing, so the top-up
	// works on the whole calendar. List what it will create, so the hash covers it.
	if (rule && !changes.timeOfDay && changes.location) {
		topUpInstants = planTopUpInstants({
			rule: { ...rule, location: changes.location.to },
			timezone: club.timezone,
			existing: await conn
				.select({
					scheduledAt: meetings.scheduledAt,
					status: meetings.status,
					slotDate: meetings.slotDate,
				})
				.from(meetings)
				.where(eq(meetings.clubId, clubId)),
			now,
		});
	}
	// What a new meeting will be given: the schedule's location, else the club
	// default's. A changed text is shown as the label it will have once saved
	// (a case variant of a known venue reads as that venue).
	const newRuleLocation = changes.location
		? schedulePick
			? schedulePick.label
			: await previewVenueLabel(conn, clubId, changes.location.to)
		: ruleLocation;
	const newDefaultLocation = changes.defaultLocation
		? defaultPick
			? defaultPick.label
			: await previewVenueLabel(conn, clubId, changes.defaultLocation.to)
		: club.defaultLocation;
	const created: SchedulePlan["created"] = topUpInstants.map((i) => ({
		...wallTime(i, club.timezone),
		location: newRuleLocation ?? newDefaultLocation ?? null,
	}));

	// Meetings already on the calendar are not touched by a location change; a
	// time change deletes and recreates its own set, and those take the new one.
	let futureMeetingsKeepingLocation = 0;
	if (changes.location || changes.defaultLocation || changes.defaultJoinUrl) {
		const gone = new Set([
			...recreated.map((m) => m.meetingId),
			...removedWithoutReplacement.map((m) => m.meetingId),
		]);
		const rows = await conn
			.select({ id: meetings.id })
			.from(meetings)
			.where(
				and(
					eq(meetings.clubId, clubId),
					eq(meetings.status, "scheduled"),
					gte(meetings.scheduledAt, now),
				),
			);
		futureMeetingsKeepingLocation = rows.filter((m) => !gone.has(m.id)).length;
		const n = futureMeetingsKeepingLocation;
		const count = `${n} future scheduled meeting${n === 1 ? "" : "s"}`;
		const keep = n === 1 ? "keeps" : "keep";
		if (changes.location) {
			warnings.push(
				`${count} already on the calendar ${keep} the current location. ${LOCATION_KEEPS_NOTE}`,
			);
		}
		if (changes.defaultLocation || changes.defaultJoinUrl) {
			warnings.push(
				`${count} already exist and ${keep} the current location and video-call link. ${DEFAULT_KEEPS_NOTE}`,
			);
		}
	}

	if (changes.timeOfDay && args.scheduleText === undefined) {
		warnings.push(
			club.meetingSchedule
				? `The schedule line guests see ("${club.meetingSchedule}") is left as it is and may now be out of date. Send scheduleText to change it.`
				: "No schedule line is set for guests, so nothing there can be out of date.",
		);
	}

	const noop = Object.keys(changes).length === 0;
	return {
		rule,
		current: { venueId: club.defaultVenueId, room: club.defaultRoom },
		plan: {
			clubId,
			timezone: club.timezone,
			changes,
			...((schedulePick || defaultPick) && {
				venuePicks: { schedule: schedulePick, default: defaultPick },
			}),
			futureMeetingsKeepingLocation,
			storedClubDefaults: {
				defaultLocation: club.defaultLocation,
				defaultJoinUrl: club.defaultJoinUrl,
			},
			noop,
			lengthForNewMeetings:
				args.defaultMeetingMinutes ?? club.defaultMeetingMinutes,
			recreated,
			removedWithoutReplacement,
			created,
			staying,
			storedRule: rule
				? { ...ruleToInput(rule), location: ruleLocation }
				: null,
			currentScheduleText: club.meetingSchedule,
			warnings,
		},
	};
}

function summarize(plan: SchedulePlan): string {
	if (plan.noop) return "Nothing to change: every value sent is already set.";
	const parts: string[] = [];
	const c = plan.changes;
	if (c.timeOfDay) {
		parts.push(
			`standing time ${c.timeOfDay.from} to ${c.timeOfDay.to} (${plan.recreated.length} meeting${plan.recreated.length === 1 ? "" : "s"} recreated, ${plan.removedWithoutReplacement.length} deleted with no replacement, ${plan.staying.length} kept at the old time)`,
		);
	}
	if (c.scheduleText) parts.push("schedule line");
	if (c.defaultMeetingMinutes) {
		parts.push(
			`default length ${c.defaultMeetingMinutes.from} to ${c.defaultMeetingMinutes.to} min`,
		);
	}
	if (c.location) parts.push("schedule location");
	if (c.defaultLocation) parts.push("club default location");
	if (c.defaultJoinUrl) parts.push("club default video-call link");
	return `Will change: ${parts.join("; ")}.`;
}

export const updateMeetingScheduleTool: McpToolDefinition = {
	name: UPDATE_MEETING_SCHEDULE_TOOL,
	audience: "officer",
	// A time change deletes untouched future meetings and recreates them.
	annotations: {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
	},
	config: {
		title: "Update meeting schedule",
		description:
			"Change the club's standing meeting time (timeOfDay, club-local HH:mm), " +
			"the standing schedule's location (location, null clears it; or venueId " +
			"from list_venues with room, never both) and the club's default venue " +
			"(defaultVenueId and defaultRoom; the two pairs are independent), its " +
			"free-text schedule line (scheduleText), the length new meetings get " +
			"(defaultMeetingMinutes), and/or the club's default location " +
			"(defaultLocation) and default video-call link (defaultJoinUrl). Send at least one. " +
			"Officers and admins may use every field, as in the app. Without " +
			"planHash this writes nothing: it returns a plan with old to new for " +
			"each field, the future meetings a time change will delete and " +
			"recreate at the new time, the touched meetings that keep their old " +
			"time, any warnings, and a planHash. Show the plan to the user; call " +
			"again with the same input plus that planHash to apply it. The " +
			"schedule line is never rewritten unless sent. Needs an existing " +
			"standing schedule for a time or location change. Meetings already on the " +
			"calendar keep their location and link when a location or default " +
			"changes (the plan counts them); use edit_meeting to move them. It " +
			"does not change the weekday or pattern.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		// Authorize FIRST, on the club id alone: a plain member sending a bad
		// length must get FORBIDDEN, not a VALIDATION message that reveals the
		// bounds. An id that is no uuid names no club to authorize against.
		const clubIdParsed = inputSchema.clubId.safeParse(
			(input as { clubId?: unknown }).clubId,
		);
		if (!clubIdParsed.success) {
			throw new McpError("VALIDATION", "clubId: must be a club id.");
		}
		const { club, user } = await authorizeToken(ctx, clubIdParsed.data);
		const clubId = club.clubId;

		// safeParse, so a bad length or text is `VALIDATION` here too and not a
		// bare ZodError the transport has to translate.
		const parsed = z.object(inputSchema).safeParse(input);
		if (!parsed.success) {
			throw new McpError(
				"VALIDATION",
				parsed.error.issues
					.map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
					.join("; "),
			);
		}
		assertTextOrPick(
			{ text: "location", venueId: "venueId", room: "room" },
			parsed.data.location,
			parsed.data,
		);
		assertTextOrPick(
			{
				text: "defaultLocation",
				venueId: "defaultVenueId",
				room: "defaultRoom",
			},
			parsed.data.defaultLocation,
			{ venueId: parsed.data.defaultVenueId, room: parsed.data.defaultRoom },
		);
		// The location fields go through the browser's own validators, so input
		// the web refuses is refused here; blank collapses to null like there.
		const fieldIssues: string[] = [];
		const checked = (
			name: string,
			schema: z.ZodType<string | null | undefined>,
			value: string | null | undefined,
		) => {
			const r = schema.safeParse(value);
			if (r.success) return r.data;
			fieldIssues.push(`${name}: ${r.error.issues[0]?.message ?? "invalid"}`);
			return undefined;
		};
		const args = {
			...parsed.data,
			location: checked("location", LOCATION_FIELD, parsed.data.location),
			defaultLocation: checked(
				"defaultLocation",
				clubProfileSchema.shape.defaultLocation,
				parsed.data.defaultLocation,
			),
			defaultJoinUrl: checked(
				"defaultJoinUrl",
				clubProfileSchema.shape.defaultJoinUrl,
				parsed.data.defaultJoinUrl,
			),
		};
		if (fieldIssues.length > 0) {
			throw new McpError("VALIDATION", fieldIssues.join("; "));
		}

		if (
			args.timeOfDay === undefined &&
			args.scheduleText === undefined &&
			args.defaultMeetingMinutes === undefined &&
			args.location === undefined &&
			args.defaultLocation === undefined &&
			args.defaultJoinUrl === undefined &&
			args.venueId === undefined &&
			args.room === undefined &&
			args.defaultVenueId === undefined &&
			args.defaultRoom === undefined
		) {
			throw new McpError("VALIDATION", NOTHING_TO_CHANGE_MESSAGE);
		}
		if (args.timeOfDay !== undefined && !TIME_RE.test(args.timeOfDay)) {
			throw new McpError("VALIDATION", BAD_TIME_MESSAGE);
		}

		const hashOf = (plan: SchedulePlan) =>
			planHash({
				tool: UPDATE_MEETING_SCHEDULE_TOOL,
				clubId,
				userId: user.id,
				plan,
			});
		const staleError = (plan: SchedulePlan) =>
			new McpError("PLAN_STALE", STALE_PLAN_MESSAGE, {
				plan,
				planHash: hashOf(plan),
				summary: summarize(plan),
			});

		const now = new Date();

		if (args.planHash === undefined) {
			const { plan } = await buildPlan(db, clubId, args, now);
			assertPickAllowed(plan.venuePicks?.schedule);
			assertPickAllowed(plan.venuePicks?.default);
			return {
				applied: false,
				clubId,
				summary: summarize(plan),
				plan,
				planHash: hashOf(plan),
			};
		}

		// Re-plan, compare and write in ONE transaction, with the rule row locked
		// so a web save of the same club waits and cannot interleave.
		type Outcome =
			| { stale: SchedulePlan }
			| { plan: SchedulePlan; created: number };
		const DRIFT = Symbol("planned delete set drifted");
		let outcome: Outcome;
		try {
			outcome = await db.transaction(async (tx): Promise<Outcome> => {
				await lockRecurrenceRule(tx, clubId);
				// The club row too: the top-up re-reads the defaults, so a browser
				// edit to them must wait until this transaction ends.
				await tx
					.select({ id: clubs.id })
					.from(clubs)
					.where(eq(clubs.id, clubId))
					.for("update");
				const { plan, rule, current } = await buildPlan(
					tx,
					clubId,
					args,
					now,
					true,
				);
				if (hashOf(plan) !== args.planHash) return { stale: plan };
				assertPickAllowed(plan.venuePicks?.schedule);
				assertPickAllowed(plan.venuePicks?.default);
				if (plan.noop) return { plan, created: 0 };

				// Club columns before the top-up, so meetings the time change recreates
				// take the new default length; but AFTER the delete selection, which
				// compares each meeting with the old default. A time change writes them
				// through `saveRecurrenceRuleIn`'s hook; otherwise right here.
				const writeClubColumns = async () => {
					await applyClubScheduleSettingsUpdate(
						{
							clubId,
							...(plan.changes.scheduleText && {
								meetingSchedule: plan.changes.scheduleText.to,
							}),
							...(plan.changes.defaultMeetingMinutes && {
								defaultMeetingMinutes: plan.changes.defaultMeetingMinutes.to,
							}),
						},
						tx,
					);
					// Sparse: only a field that was sent and changed is in the SET. The
					// default location goes through the one resolver as an officer, and
					// the old text column is written beside the pair (#1702).
					const defaultPick = plan.venuePicks?.default;
					const venue = plan.changes.defaultLocation
						? defaultPick
							? await resolveVenuePick(
									tx,
									clubId,
									{
										venueId: defaultPick.next.venueId,
										room: defaultPick.next.room,
									},
									current,
								)
							: await resolveVenueWriteKeeping(
									tx,
									clubId,
									plan.changes.defaultLocation.to,
									"officer",
									current,
								)
						: null;
					const defaults = {
						...(venue && {
							defaultLocation: venue.location,
							defaultVenueId: venue.venueId,
							defaultRoom: venue.room,
						}),
						...(plan.changes.defaultJoinUrl && {
							defaultJoinUrl: plan.changes.defaultJoinUrl.to,
						}),
					};
					if (Object.keys(defaults).length > 0) {
						await tx.update(clubs).set(defaults).where(eq(clubs.id, clubId));
					}
				};

				let created = 0;
				if ((plan.changes.timeOfDay || plan.changes.location) && rule) {
					const idsBefore = new Set(
						(
							await tx
								.select({ id: meetings.id })
								.from(meetings)
								.where(eq(meetings.clubId, clubId))
						).map((m) => m.id),
					);
					const saved = await saveRecurrenceRuleIn(
						tx,
						clubId,
						{
							...ruleToInput(rule),
							...(plan.changes.timeOfDay && {
								timeOfDay: plan.changes.timeOfDay.to,
							}),
							...(plan.changes.location &&
								(plan.venuePicks?.schedule
									? {
											venueId: plan.venuePicks.schedule.next.venueId,
											room: plan.venuePicks.schedule.next.room,
										}
									: { location: plan.changes.location.to })),
						},
						now,
						writeClubColumns,
					);
					created = saved.created;
					const planned = [
						...plan.recreated.map((m) => m.meetingId),
						...plan.removedWithoutReplacement.map((m) => m.meetingId),
					].sort();
					const deleted = [...saved.deletedMeetingIds].sort();
					if (
						planned.length !== deleted.length ||
						planned.some((id, i) => id !== deleted[i])
					) {
						throw DRIFT;
					}
					// What the top-up really created must be what the plan listed
					// (a meeting inserted since the re-plan changes the slots).
					const key = (m: {
						date: string;
						time: string;
						location: string | null;
					}) => `${m.date} ${m.time} ${m.location ?? ""}`;
					const actual = (
						await tx
							.select({
								id: meetings.id,
								scheduledAt: meetings.scheduledAt,
								location: meetings.location,
							})
							.from(meetings)
							.where(eq(meetings.clubId, clubId))
					)
						.filter((m) => !idsBefore.has(m.id))
						.map((m) =>
							key({
								...wallTime(m.scheduledAt, plan.timezone),
								location: m.location,
							}),
						)
						.sort();
					const expected = plan.created.map(key).sort();
					if (
						actual.length !== expected.length ||
						actual.some((k, i) => k !== expected[i])
					) {
						throw DRIFT;
					}
				} else {
					await writeClubColumns();
				}
				return { plan, created };
			});
		} catch (e) {
			if (e !== DRIFT) throw e;
			// Rolled back. Plan again from what is stored now.
			const { plan } = await buildPlan(db, clubId, args, now);
			throw staleError(plan);
		}

		if ("stale" in outcome) throw staleError(outcome.stale);
		return {
			applied: true,
			clubId,
			summary: summarize(outcome.plan),
			plan: outcome.plan,
			created: outcome.created,
		};
	},
};
