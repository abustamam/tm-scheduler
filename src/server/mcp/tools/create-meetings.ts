/**
 * `create_meetings` — make empty meetings on the club's default agenda (#1572).
 *
 * ## Preview, then apply, in the conversation (the `reschedule_meeting` shape)
 *
 * A call WITHOUT `planHash` writes nothing and returns, per date, "would_create"
 * or "skipped" (a meeting already exists on that club-local date, or the date is
 * listed twice), plus any date that does not exist on the club's clock (a DST
 * gap) as `blocking`. The SAME call with that hash re-plans under the club's
 * write lock; a mismatch is `PLAN_STALE` carrying the fresh plan, which is what
 * a date taken between preview and apply becomes.
 *
 * ## The write is `applyBatchCreateMeetings` and nothing else
 *
 * One date is the same call with one entry; there is no second create path. It
 * runs INSIDE this tool's transaction (its optional `tx`), so the club write
 * lock, the inserts and the `meeting_create` log rows commit or roll back
 * together. The batch returns the ids it really inserted (the insert is
 * `ON CONFLICT DO NOTHING`, so a row a concurrent writer put at the same
 * instant is not among them): one `meeting_create` per inserted row credits the
 * calling officer, the way `agenda-plan-apply.ts` does, and a planned date
 * that was neither inserted nor already skipped is reported as skipped, never
 * dropped. What the app's own create paths log is deliberately untouched.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { meetings } from "#/db/schema";
import { utcToZonedWallTime, zonedWallTimeToUtc } from "#/lib/datetime";
import { planHash } from "#/lib/mcp-plan";
import { MAX_BATCH } from "#/lib/meeting-recurrence";
import { logActivity } from "#/server/activity";
import { applyBatchCreateMeetings } from "#/server/batch-meetings-logic";
import { lockClubForWrite } from "#/server/club-write-lock";
import { VenueValidationError } from "#/server/venue-logic";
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

export const CREATE_MEETINGS_TOOL = "create_meetings";

export const NO_SUCH_TIME_MESSAGE =
	"That date and time do not exist on the club's clock (the clocks skip it that day). Pick another time.";
export const BLOCKED_MESSAGE =
	"Some dates do not exist on the club's clock. Fix them and preview again.";
const STALE_PLAN_MESSAGE =
	"The club's meetings changed since that preview. Show the user the fresh plan and ask again.";

const WALL_RE = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;

const inputSchema = {
	clubId: z.string().uuid(),
	dates: z
		.array(
			z
				.string()
				.regex(
					WALL_RE,
					"Use a club-local date and time, YYYY-MM-DDTHH:mm (24-hour).",
				),
		)
		.min(1)
		.max(MAX_BATCH)
		.describe(
			`1 to ${MAX_BATCH} club-local start times, YYYY-MM-DDTHH:mm, one meeting each.`,
		),
	location: z
		.string()
		.max(300)
		.optional()
		.describe(
			"Optional location for every new meeting, as free text. To set an exact venue send venueId (from list_venues) instead, not both.",
		),
	venueId: VENUE_ID_INPUT,
	room: ROOM_INPUT,
	planHash: z
		.string()
		.min(1)
		.max(200)
		.optional()
		.describe(
			"Omit to preview. Pass the planHash a preview returned to apply that plan.",
		),
};

type PlanLine = {
	date: string;
	time: string;
	status: "would_create" | "skipped";
	reason?: string;
};
type BlockedLine = { date: string; time: string; reason: string };
type CreatePlan = {
	timezone: string;
	/** The location every new meeting gets: the venue's short label when a venue was picked. */
	location: string | null;
	/** Present only when venueId or room was sent: the resolved pick, venue snapshot included. */
	venue?: PickPlan;
	lines: PlanLine[];
	blocking: BlockedLine[];
};

type Conn = Pick<typeof db, "select">;

/** Build the plan from the meetings the club has now. */
async function buildPlan(
	conn: Conn,
	clubId: string,
	timezone: string,
	dates: string[],
	location: string | null,
	pick: PickPlan | null,
): Promise<CreatePlan> {
	const existing = await conn
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(eq(meetings.clubId, clubId));
	// Any status occupies its calendar date, as `applyBatchCreateMeetings` has it.
	const taken = new Set(
		existing.map((m) =>
			utcToZonedWallTime(m.scheduledAt, timezone).slice(0, 10),
		),
	);
	const seen = new Set<string>();
	const lines: PlanLine[] = [];
	const blocking: BlockedLine[] = [];
	for (const wall of dates) {
		const date = wall.slice(0, 10);
		const time = wall.slice(11, 16);
		if (
			utcToZonedWallTime(zonedWallTimeToUtc(wall, timezone), timezone) !== wall
		) {
			blocking.push({ date, time, reason: NO_SUCH_TIME_MESSAGE });
			continue;
		}
		if (seen.has(date)) {
			lines.push({
				date,
				time,
				status: "skipped",
				reason: "this date is listed more than once",
			});
			continue;
		}
		seen.add(date);
		if (taken.has(date)) {
			lines.push({
				date,
				time,
				status: "skipped",
				reason: "a meeting already exists at that time",
			});
			continue;
		}
		lines.push({ date, time, status: "would_create" });
	}
	return {
		timezone,
		location: pick ? pick.label : location,
		...(pick && { venue: pick }),
		lines,
		blocking,
	};
}

function summarize(plan: CreatePlan): string {
	const create = plan.lines.filter((l) => l.status === "would_create").length;
	const skip = plan.lines.length - create;
	const parts = [`Will create ${create} meeting${create === 1 ? "" : "s"}`];
	if (skip > 0) parts.push(`skip ${skip} already taken or repeated`);
	if (plan.blocking.length > 0) {
		parts.push(`${plan.blocking.length} blocked (no such time)`);
	}
	return `${parts.join("; ")}.`;
}

export const createMeetingsTool: McpToolDefinition = {
	name: CREATE_MEETINGS_TOOL,
	audience: "officer",
	// Adds rows only; nothing existing is changed. A repeat with the same dates
	// finds them taken and creates nothing more.
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
	},
	config: {
		title: "Create meetings",
		description:
			"Create empty meetings on the club's default agenda, one per date. " +
			`Send clubId and 1 to ${MAX_BATCH} dates as club-local YYYY-MM-DDTHH:mm, ` +
			"and an optional location (free text) or, for an exact venue, venueId from " +
			"list_venues with an optional room (not both). This makes bare meetings with the default " +
			"length and role slots; to set themes or a word of the day use " +
			"upsert_agendas or edit_meeting. Without planHash this writes nothing: " +
			"it returns, per date, would_create or skipped (a meeting already " +
			"exists that day), dates that do not exist on the club's clock as " +
			"blocking, and a planHash. Show the plan to the user; call again with " +
			"the same input plus that planHash to apply it. The result lists each " +
			"new meeting's id and date.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		// Authorize FIRST on the club id alone, so a plain member sending a bad
		// field gets FORBIDDEN and not a VALIDATION message.
		const idParsed = inputSchema.clubId.safeParse(
			(input as { clubId?: unknown }).clubId,
		);
		if (!idParsed.success) {
			throw new McpError("VALIDATION", "clubId: must be a club id.");
		}
		const { club } = await authorizeToken(ctx, idParsed.data);

		const parsed = z.object(inputSchema).safeParse(input);
		if (!parsed.success) {
			throw new McpError(
				"VALIDATION",
				parsed.error.issues
					.map((i) => `${i.path.join(".") || "input"}: ${i.message}`)
					.join("; "),
			);
		}
		const args = parsed.data;
		const location = args.location?.trim() || null;
		assertTextOrPick(
			{ text: "location", venueId: "venueId", room: "room" },
			args.location,
			args,
		);
		// A new meeting has no stored venue, so a room alone has none to sit in.
		const noVenue = { venueId: null, room: null };
		const pickOf = async (
			conn: Parameters<typeof planVenuePick>[0],
			lock: boolean,
		) =>
			pickSent(args)
				? planVenuePick(
						conn,
						club.clubId,
						noVenue,
						args,
						{ venueId: "venueId", room: "room" },
						{ lock },
					)
				: null;

		const hashOf = (plan: CreatePlan) =>
			planHash({
				tool: CREATE_MEETINGS_TOOL,
				clubId: club.clubId,
				userId: club.membershipId,
				plan,
			});

		if (args.planHash === undefined) {
			const pick = await pickOf(db, false);
			assertPickAllowed(pick);
			const plan = await buildPlan(
				db,
				club.clubId,
				club.timezone,
				args.dates,
				location,
				pick,
			);
			return {
				applied: false,
				clubId: club.clubId,
				summary: summarize(plan),
				plan,
				planHash: hashOf(plan),
			};
		}

		const expected = args.planHash;
		type Outcome =
			| { stale: CreatePlan }
			| {
					plan: CreatePlan;
					created: { meetingId: string; date: string }[];
					lost: PlanLine[];
			  };
		const outcome = await db.transaction(async (tx): Promise<Outcome> => {
			await lockClubForWrite(tx, club.clubId);
			const pick = await pickOf(tx, true);
			const plan = await buildPlan(
				tx,
				club.clubId,
				club.timezone,
				args.dates,
				location,
				pick,
			);
			if (hashOf(plan) !== expected) return { stale: plan };
			assertPickAllowed(pick);
			if (plan.blocking.length > 0) {
				throw new McpError("BLOCKED", BLOCKED_MESSAGE, {
					blocking: plan.blocking,
					plan,
				});
			}
			const wanted = plan.lines.filter((l) => l.status === "would_create");
			if (wanted.length === 0) return { plan, created: [], lost: [] };

			const walls = wanted.map((l) => `${l.date}T${l.time}`);
			// The location is resolved to a venue by the batch (#1702); text past the
			// venue name's cap is a validation error, not a server error.
			const batch = await applyBatchCreateMeetings({
				clubId: club.clubId,
				wallTimes: walls,
				// A venue pick writes the pair; text goes through the resolver.
				...(pick
					? { venueId: pick.next.venueId, room: pick.next.room }
					: { location }),
				tx,
			}).catch((err: unknown) => {
				if (err instanceof VenueValidationError) {
					throw new McpError("VALIDATION", err.message);
				}
				throw err;
			});
			const created = batch.created;
			for (const row of created) {
				await logActivity(tx, {
					clubId: club.clubId,
					actorMemberId: club.membershipId,
					action: "meeting_create",
					targetType: "meeting",
					targetId: row.meetingId,
					detail: {
						meetingId: row.meetingId,
						date: row.date,
						via: "mcp-create-meetings",
					},
				});
			}
			// Planned to create, but not inserted: a concurrent writer took the
			// instant. Reported as skipped so no date is silently dropped.
			const got = new Set(created.map((c) => c.date));
			const lost = wanted.filter((l) => !got.has(l.date));
			created.sort((a, b) => a.date.localeCompare(b.date));
			return { plan, created, lost };
		});

		if ("stale" in outcome) {
			throw new McpError("PLAN_STALE", STALE_PLAN_MESSAGE, {
				plan: outcome.stale,
				planHash: hashOf(outcome.stale),
				summary: summarize(outcome.stale),
			});
		}
		return {
			applied: true,
			clubId: club.clubId,
			summary: `Created ${outcome.created.length} meeting${outcome.created.length === 1 ? "" : "s"}.`,
			created: outcome.created,
			skipped: [
				...outcome.plan.lines.filter((l) => l.status === "skipped"),
				...outcome.lost.map((l) => ({
					date: l.date,
					time: l.time,
					status: "skipped" as const,
					reason: "a meeting was created at that time by someone else",
				})),
			],
		};
	},
};
