// Meeting-management DB logic, split out from the createServerFn wrappers in
// `meetings.ts` (which the server-modules guard test forbids from exporting
// db-touching functions). Directly integration-testable by mocking `#/db`.
import { and, asc, eq, gte, ne, sql } from "drizzle-orm";
import { db } from "#/db";
import {
	clubs,
	meetings,
	meetingVoteSessions,
	members,
	roleDefinitions,
	roleSlots,
	venues,
} from "#/db/schema";
import { utcToZonedWallTime, zonedWallTimeToUtc } from "#/lib/datetime";
import {
	isMeetingCancelled,
	MEETING_ALREADY_CANCELLED_MESSAGE,
	MEETING_CANCEL_COMPLETED_MESSAGE,
	MEETING_CANCEL_PAST_MESSAGE,
	MEETING_CANCELLED_MESSAGE,
	MEETING_NOT_CANCELLED_MESSAGE,
	MEETING_REOPEN_NOT_COMPLETED_MESSAGE,
	MEETING_RESTORE_PAST_MESSAGE,
	meetingHasStarted,
} from "#/lib/meeting-cancellation-notice";
import {
	assertMeetingAccepts,
	isMeetingLocked,
	type MeetingWriteOptions,
	meetingDatePassed,
	meetingDateReached,
} from "#/lib/meeting-lifecycle";
import { deriveMeetingNumber } from "#/lib/meeting-number";
import {
	localDateKey,
	localDayRange,
	urlKeysForMeetings,
} from "#/lib/meeting-url";
import { normalizePresentationUrl } from "#/lib/presentation-url";
import { venueParts } from "#/lib/venue";
import { logActivity } from "./activity";
import type { AttendancePlanStatus as PlanStatus } from "./attendance-plan-logic";
import { listPlanForMeetings } from "./attendance-plan-logic";
import { isReadableClub } from "./club-readable-logic";
import { getActiveMembership } from "./guards";
import { loadTmodMemberId } from "./meeting-authz-logic";
import {
	loadRosterWithContact,
	type RosterContact,
} from "./meeting-contacts-logic";
import { generateMeetingSlots, localSlotDate } from "./meeting-create-logic";
import {
	freezeMeetingNumber,
	resolveMeetingNumber,
} from "./meeting-number-logic";
import { lockMeetingForSlotEdit } from "./meeting-slot-lock";
import {
	keyOfFrom,
	resolveMeetingUrlKey,
	urlKeysForClubMeetings,
} from "./meeting-url-key-logic";
import { meetingRowAccepts } from "./meeting-write-gate";
import { loadPublicClubRoster } from "./members-logic";
import {
	joinedLocation,
	resolveVenuePick,
	resolveVenueWrite,
	resolveVenueWriteKeeping,
	VENUE_JOIN_COLUMNS,
} from "./venue-logic";
import { closeAllVotesTx, sessionOpenNow } from "./voting-logic";

/**
 * A connection: the pool, or a transaction handle (mirrors
 * `meeting-create-logic.ts`). Only `applyMeetingMetaPatch` takes one today —
 * see the note on its `conn` parameter.
 */
type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

export interface UpcomingMeetingRow {
	id: string;
	scheduledAt: Date;
	theme: string | null;
	location: string | null;
	status: (typeof meetings.$inferSelect)["status"];
	timezone: string;
	/** The canonical URL key (`resolveMeetingUrlKey`), counting cancelled
	 *  meetings on the same date (#1396). */
	urlKey: string;
	/** Stored or derived from the nearest anchor, exactly as `loadPastMeetings`
	 *  numbers a past meeting (#358); null when none can be determined (#1434). */
	meetingNumber: number | null;
	openSlots: number;
	totalSlots: number;
}

/**
 * Upcoming, non-cancelled meetings for a club, each with an open-slot count —
 * the seam behind the PUBLIC, session-less `listUpcomingMeetings`. The exact
 * complement of `loadPastMeetings` on the instant axis (`gte(scheduledAt, now)`
 * vs `lt(scheduledAt, before)`); see that module's header for why neither uses
 * `isMeetingOver`.
 *
 * Returns `[]` for an archived (or unknown) club (#544). Lifted out of the
 * `createServerFn` handler for the reason this module exists at all: a handler
 * body is unreachable from a test, so the gate would have been unassertable
 * where the query used to sit.
 *
 * The `Public` in the name is the convention every gated seam here follows
 * (`loadPublicClubRoles`, `loadPublicClubRoster`, `loadPublicSeasonGrid`,
 * `resolvePublicMeetingKey`). It is the only in-NAME signal that a seam is
 * archive-gated, and #544 happened because the gate was unfindable — so leaving
 * one of them unmarked would make a reader check the body instead of the name.
 */
export async function loadPublicUpcomingMeetings(
	clubId: string,
): Promise<UpcomingMeetingRow[]> {
	if (!(await isReadableClub(clubId))) return [];
	const rows = await db
		.select({
			id: meetings.id,
			scheduledAt: meetings.scheduledAt,
			theme: meetings.theme,
			room: meetings.room,
			...VENUE_JOIN_COLUMNS,
			status: meetings.status,
			timezone: clubs.timezone,
			openSlots: sql<number>`count(*) filter (where ${roleSlots.status} = 'open')::int`,
			totalSlots: sql<number>`count(${roleSlots.id})::int`,
		})
		.from(meetings)
		.innerJoin(clubs, eq(clubs.id, meetings.clubId))
		.leftJoin(venues, eq(venues.id, meetings.venueId))
		.leftJoin(roleSlots, eq(roleSlots.meetingId, meetings.id))
		.where(
			and(
				eq(meetings.clubId, clubId),
				gte(meetings.scheduledAt, new Date()),
				ne(meetings.status, "cancelled"),
			),
		)
		.groupBy(meetings.id, clubs.timezone, venues.id)
		.orderBy(asc(meetings.scheduledAt));
	if (rows.length === 0) return [];
	// The club's full meeting spine, ordered: ONE query serving both the url
	// keys and the numbers (no per-row lookup, the N+1 trap
	// `loadPastMeetings` names). Cancelled rows stay in: a cancelled meeting can
	// be the number anchor, and it collides url keys on the same date (#1396).
	const spine = await db
		.select({
			id: meetings.id,
			scheduledAt: meetings.scheduledAt,
			status: meetings.status,
			meetingNumber: meetings.meetingNumber,
		})
		.from(meetings)
		.where(eq(meetings.clubId, clubId))
		.orderBy(asc(meetings.scheduledAt));
	const keys = keyOfFrom(urlKeysForMeetings(spine, rows[0].timezone));
	return rows.map(({ room, venueName, venueAddress, ...r }) => ({
		...r,
		location: joinedLocation({ venueName, venueAddress, room }),
		urlKey: keys(r.id),
		meetingNumber: deriveMeetingNumber(spine, r.id),
	}));
}

export interface PublicNextMeetingKey {
	clubSlug: string;
	/** Null when the club has no scheduled meeting today or later. */
	urlKey: string | null;
}

/**
 * The club's next meeting by the PHASE rule, not the instant rule: today's
 * meeting stays "next" until its club-local day ends or it is completed,
 * matching `meetingPhase` (#541). Null for an archived or unknown club (#544).
 *
 * The seam behind the PUBLIC, session-less `getPublicNextMeetingKey`, which
 * both `/club/:clubId/next` and `/next` resolve through, so the two URLs can
 * never name different meetings. `status = 'scheduled'` AND a date at or after
 * the start of today (club-local) is exactly "not cancelled and not
 * `isMeetingOver`" (`isMeetingLocked` is `status === 'completed'`).
 *
 * The instant rule used by `loadPublicUpcomingMeetings` and
 * `loadNextMeetingSummary` drops a meeting the moment it starts, which is right
 * for an invite and wrong for a link a member taps five minutes into the
 * meeting. Those two stay as they are.
 *
 * Returns the slug and one key, nothing else: no PII, no `join_url`, no slots.
 */
export async function loadPublicNextMeetingKey(
	clubId: string,
	now: Date,
): Promise<PublicNextMeetingKey | null> {
	if (!(await isReadableClub(clubId))) return null;
	const [club] = await db
		.select({ slug: clubs.slug, timezone: clubs.timezone })
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	if (!club) return null;
	// The day boundary is club-local, never UTC: at 23:30 in Los Angeles on
	// meeting day it is already tomorrow in UTC, and tonight's meeting is still
	// the next one.
	const { start } = localDayRange(
		localDateKey(now, club.timezone),
		club.timezone,
	);
	const [next] = await db
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, clubId),
				eq(meetings.status, "scheduled"),
				gte(meetings.scheduledAt, start),
			),
		)
		.orderBy(asc(meetings.scheduledAt))
		.limit(1);
	if (!next) return { clubSlug: club.slug, urlKey: null };
	return {
		clubSlug: club.slug,
		urlKey: await resolveMeetingUrlKey(clubId, next.scheduledAt, club.timezone),
	};
}

export interface NextMeetingSummary {
	/** `clubs.timezone` — every date shown beside this summary is formatted in it. */
	timezone: string;
	nextMeeting: {
		id: string;
		/** The canonical public URL key (`resolveMeetingUrlKey`), so a same-day
		 *  pair gets the disambiguated key rather than the bare date. */
		urlKey: string;
		scheduledAt: Date;
		location: string | null;
		/** The venue's address (#1704), for the invite's `{address}`; null when
		 *  the venue has none. Optional as `theme` is, for older fixtures. */
		address?: string | null;
		/** Added for marketing blasts (#931). Always set by
		 *  `loadNextMeetingSummary`; optional only so the VPM page's existing
		 *  fixtures, which predate it, still describe a valid summary. */
		theme?: string | null;
		/** Stored or derived (#358) — `resolveMeetingNumber`. Null when the club
		 *  has never numbered a meeting. Added for #931; optional as above. */
		meetingNumber?: number | null;
	} | null;
}

/**
 * The club's soonest non-cancelled meeting at or after `now` — the same
 * predicate as `getNextMeeting` — in a deliberately SLIM shape (#899).
 *
 * Slim on purpose: the result reaches invite drafts a guest receives, so it
 * must never carry `meetings.join_url` (withheld from every shareable artifact,
 * #731/#754). Do NOT widen this to `loadMeetingDetail`, which does carry it.
 *
 * Not archive-gated: the caller's server fn gates (`requireClubAdminView`).
 */
export async function loadNextMeetingSummary(
	clubId: string,
	now: Date,
): Promise<NextMeetingSummary> {
	const [club] = await db
		.select({ timezone: clubs.timezone })
		.from(clubs)
		.where(eq(clubs.id, clubId))
		.limit(1);
	const timezone = club?.timezone ?? "UTC";
	const [next] = await db
		.select({
			id: meetings.id,
			scheduledAt: meetings.scheduledAt,
			room: meetings.room,
			...VENUE_JOIN_COLUMNS,
			theme: meetings.theme,
		})
		.from(meetings)
		.leftJoin(venues, eq(venues.id, meetings.venueId))
		.where(
			and(
				eq(meetings.clubId, clubId),
				gte(meetings.scheduledAt, now),
				ne(meetings.status, "cancelled"),
			),
		)
		.orderBy(asc(meetings.scheduledAt))
		.limit(1);
	if (!next) return { timezone, nextMeeting: null };
	const [urlKey, meetingNumber] = await Promise.all([
		resolveMeetingUrlKey(clubId, next.scheduledAt, timezone),
		resolveMeetingNumber(next.id),
	]);
	return {
		timezone,
		nextMeeting: {
			id: next.id,
			urlKey,
			scheduledAt: next.scheduledAt,
			location: joinedLocation(next),
			address: venueParts(
				{ name: next.venueName, address: next.venueAddress },
				next.room,
			).address,
			theme: next.theme,
			meetingNumber,
		},
	};
}

export interface MeetingCreateInput {
	clubId: string;
	/** HTML datetime-local value, interpreted in the club timezone. */
	scheduledAt: string;
	theme?: string | null;
	location?: string | null;
	/** What a venue picker sent (#1703). When `venueId` is present (null is "No
	 *  venue") it wins over `location`, and `room` rides with it. */
	venueId?: string | null;
	room?: string | null;
	/** Raw video-call join link (#731) — normalized here, never trusted as typed. */
	joinUrl?: string | null;
	wordOfTheDay?: string | null;
	notes?: string | null;
}

/**
 * Create a meeting and auto-generate its slots from the club's role template.
 * The meeting's length is copied from the club's `defaultMeetingMinutes` at
 * insert (copy-at-insert) so a later club-default change never moves this
 * meeting's end time.
 */
export async function applyCreateMeeting(input: MeetingCreateInput) {
	const club = await db.query.clubs.findFirst({
		where: eq(clubs.id, input.clubId),
	});
	if (!club) throw new Error("Club not found.");
	const scheduledAt = zonedWallTimeToUtc(input.scheduledAt, club.timezone);

	const defs = await db
		.select()
		.from(roleDefinitions)
		// The club's whole BANK, and `standing` is what keeps a contest role off an
		// ordinary meeting (#801). `generateSlotRows` filters `standing && enabled`
		// and this bare `select()` carries the real column, so the gate is closed
		// by DATA rather than by anything written here;
		// `template-role-leak.integration.test.ts` measures that end to end.
		//
		// An `isNull(roleDefinitions.templateId)` used to sit beside the club id,
		// under a comment calling the template scope the only thing stopping this
		// club's Chief Judge and Contestants from landing on every meeting. 0083
		// pinned `template_id` NULL with a CHECK, so that predicate matched every
		// row and the sentence describing it was false. Removed rather than left
		// as decoration a reader would trust.
		.where(eq(roleDefinitions.clubId, input.clubId))
		.orderBy(asc(roleDefinitions.sortOrder));

	return db.transaction(async (tx) => {
		// Typed text only: no club default is applied on the server (#1702). The
		// create is an officer's, so an unknown name mints a venue.
		const venue =
			input.venueId !== undefined
				? await resolveVenuePick(
						tx,
						input.clubId,
						{ venueId: input.venueId, room: input.room },
						null,
					)
				: await resolveVenueWrite(tx, input.clubId, input.location, "officer");
		const [meeting] = await tx
			.insert(meetings)
			.values({
				clubId: input.clubId,
				scheduledAt,
				// #1521: the date this meeting was created on; a reschedule never
				// touches it, so the top-up keeps the vacated date reserved.
				slotDate: await localSlotDate(tx, club.id, scheduledAt, club.timezone),
				lengthMinutes: club.defaultMeetingMinutes,
				location: venue.location,
				venueId: venue.venueId,
				room: venue.room,
				// Server-authoritative (#731): the client runs the same function for
				// a fast error message, but THIS is the value that is stored.
				// Omitted: the club default (#1534). An explicit value, blank
				// included, is the caller's choice, and blank stays null.
				joinUrl:
					input.joinUrl === undefined
						? club.defaultJoinUrl
						: normalizePresentationUrl(input.joinUrl),
				theme: input.theme?.trim() || null,
				wordOfTheDay: input.wordOfTheDay?.trim() || null,
				notes: input.notes?.trim() || null,
			})
			.returning({ id: meetings.id });

		// The SAME seam as the batch, top-up and MCP paths (#512, #910): the
		// club default agenda when one is set, the club's roles otherwise, and
		// the evaluator links either way — shared rather than reimplemented, so
		// the creation routes cannot drift.
		await generateMeetingSlots(tx, input.clubId, meeting.id, defs);
		return { meetingId: meeting.id };
	});
}

/**
 * A meeting-meta PATCH (#772). Every FREE-TEXT field is a TRI-STATE, and the
 * distinction is the whole point of this interface:
 *
 *   omitted / `undefined`  leave the stored value alone
 *   `null` or blank        clear it
 *   a value                store it, trimmed
 *
 * The two NUMERIC fields are not tri-states and do not generalise from the
 * seven above. `meetingNumber` clears on null (back to derived, #358), but
 * `lengthMinutes` has nothing to clear TO — `meetings.length_minutes` is
 * `notNull().default(90)` — so for it omission is the only "leave it alone" and
 * there is no null state at all. `scheduledAt` is the same: a wall-time string
 * resolved against the club's timezone, with no "clear the date". Tidying
 * `lengthMinutes`'s `!= null` into `!== undefined` to match the loop would
 * write NULL into a NOT NULL column; the integration suite pins that.
 *
 * This replaced a full-REPLACE writer that wrote `theme: input.theme?.trim() ||
 * null` and the identical line for six more free-text columns, so omission
 * meant *null it*. A one-field editor therefore had to echo six values it was
 * not editing (via an echo helper, deleted with this change) or silently erase
 * the club's location, Word of the Day, announcements and notes while
 * reporting success. Worse, that echo was a page-load SNAPSHOT: a Toastmaster
 * saving a theme wrote back the Word of the Day as it had been when their page
 * loaded, reverting a Grammarian's save from ten minutes earlier — a LOST
 * UPDATE, one-directional, on two duties usually done the same evening.
 *
 * The patch closes both by never naming a column it was not given: the `set`
 * this builds is SPARSE, so an untouched column is absent from the SQL rather
 * than rewritten with a value the caller believed was current.
 */
export interface MeetingMetaPatchInput {
	meetingId: string;
	actorMemberId: string | null;
	/** HTML datetime-local value, interpreted in the club timezone. Omit to keep
	 *  the current time — a partial editor no longer has to resubmit it, which is
	 *  what the `canReschedule` comparison below used to force. */
	scheduledAt?: string;
	/** Meeting length in minutes. Omit to leave the current length unchanged.
	 *  NOT nullable, unlike the free-text fields: the column is `notNull()` with
	 *  a default, and the wire schema has no `.nullable()` either. */
	lengthMinutes?: number;
	theme?: string | null;
	location?: string | null;
	/** What a venue picker sent (#1703). `venueId` (null is "No venue") wins over
	 *  `location`; `room` rides with it. Omit both to leave the place alone. A
	 *  `room` sent without a `venueId` is applied to the meeting's CURRENT venue.
	 *  The same rule for the admin and the self-asserted TMOD: an archived venue
	 *  is accepted only when it is the meeting's current one. */
	venueId?: string | null;
	room?: string | null;
	/** Raw video-call join link (#731). Normalized by
	 *  `normalizePresentationUrl`, so `"tbd"`, `"n/a"` and
	 *  `"javascript:alert(1)"` all clear it — but OMITTING it now preserves the
	 *  stored link, which for an online-only club is the room itself. */
	joinUrl?: string | null;
	wordOfTheDay?: string | null;
	wodDefinition?: string | null;
	wodExample?: string | null;
	notes?: string | null;
	reminders?: string | null;
	/** Table Topics notes (#880), projected on the Table Topics slide. */
	tableTopicsNotes?: string | null;
	/** The meeting's promo note (#931), filling `{note}` in the club's blast
	 *  template. ADMIN-ONLY, refused on presence like `meetingNumber`: a blast
	 *  is the club's voice, and the self-serve TMOD arm needs no session. */
	promoNote?: string | null;
	/** The club's meeting number (#358). Omit to leave the current one alone;
	 *  pass null to clear it back to provisional/derived. ADMIN-ONLY — gated by
	 *  `canReschedule` below, which is why it is the one patch field a self-serve
	 *  TMOD cannot send at all. */
	meetingNumber?: number | null;
	/**
	 * Whether the caller holds the ADMIN grant. Defaults to true (admin). A
	 * self-serve TMOD passes false, and three fields are then refused:
	 * `scheduledAt` and `lengthMinutes` (rescheduling is a club decision,
	 * ADR-0010) and `meetingNumber` (#792).
	 *
	 * The name says "reschedule" because that was the first field it gated; read
	 * it as "this caller is an admin". `updateMeeting` derives it from
	 * `authz.via === "admin"` and nothing else, so it is the admin arm of the
	 * meeting-agenda authz rather than a per-field capability.
	 *
	 * `meetingNumber` joined the list late and the omission was NOT cosmetic:
	 * `deriveMeetingNumber` treats a stored number as the ANCHOR later meetings
	 * count forward from, so ONE write renumbers every later un-numbered meeting
	 * in the club (and null un-anchors an admin's frozen number). The
	 * `tmod-self-assert` arm grants with no session at all, so before #792 an
	 * anonymous holder of a meeting's public link who could name the Toastmaster's
	 * member id could renumber the club's season.
	 */
	canReschedule?: boolean;
}

/** The free-text columns the patch owns, each with the same tri-state. Listed
 *  once so the loop below and the audit entry cannot disagree about the set. */
const META_TEXT_FIELDS = [
	"theme",
	"wordOfTheDay",
	"wodDefinition",
	"wodExample",
	"notes",
	"reminders",
	"tableTopicsNotes",
	"promoNote",
] as const;

/**
 * The three of those columns the NARROW Word-of-the-Day writer owns (#793).
 *
 * A subset, and the `satisfies` is what says so to the compiler rather than to a
 * reader: renaming a column above without renaming it here is a type error, so
 * the two lists cannot drift into naming different columns while both still look
 * right. It stays a separate list rather than a slice because the two writers are
 * deliberately separate — the Grammarian grant reaches exactly these three and
 * must not inherit a field added to the general patch.
 */
const WOD_TEXT_FIELDS = [
	"wordOfTheDay",
	"wodDefinition",
	"wodExample",
] as const satisfies readonly (typeof META_TEXT_FIELDS)[number][];

/**
 * The one column the NARROW Table Topics writer owns (#880). Separate for the
 * reason `WOD_TEXT_FIELDS` is: the Table Topics Master's grant reaches exactly
 * this column and must not inherit anything added to the general patch.
 */
const TABLE_TOPICS_TEXT_FIELDS = [
	"tableTopicsNotes",
] as const satisfies readonly (typeof META_TEXT_FIELDS)[number][];

/**
 * The meta writers' write policy (#1138): the `plan` class, which refuses a
 * cancelled and a completed meeting, with ONE override. They accept a completed
 * meeting. The completed lock is enforced in front of them, by the resolvers
 * (`resolveMeetingAgendaAuthz` and its two narrow siblings) and the planner,
 * and `agenda-cancelled-meeting.integration.test.ts` pins that the writer itself
 * has never refused one ("still writes a completed meeting, as it did before",
 * #1088). Dropping the override would add a refusal to a writer whose callers
 * already make it, so it is kept, named, and shared by every refusal below so
 * the WHERE, the re-read and the two empty-patch checks cannot disagree.
 */
const META_WRITE_OPTIONS = {
	accept: ["completed"],
} as const satisfies Pick<MeetingWriteOptions, "accept">;

/**
 * The digital-voting switch's write policy (#1138): `plan`, with the same
 * `accept: ["completed"]` override, for its own reason. Switching on a completed
 * meeting changes what is SHOWN and opens nothing: completing already closed
 * every vote, and a vote cannot be opened or cast on a completed meeting. And
 * refusing it would strand a tally: `VoteCounterPanel`, which carries the tally
 * and the confirm-winner control, renders only while the switch is on, so a
 * meeting whose switch was turned off before it completed could never show its
 * panel again. A cancelled meeting still refuses.
 */
const DIGITAL_VOTING_SWITCH_WRITE_OPTIONS = {
	accept: ["completed"],
} as const satisfies Pick<MeetingWriteOptions, "accept">;

/**
 * The UPDATE both meta writers issue, refusing a CANCELLED meeting atomically
 * (#1088).
 *
 * Neither writer locks the meeting before reading it, so the status they read
 * can be stale by the time they write. The condition lives in the UPDATE's own
 * WHERE, and that is what makes it hold: the UPDATE takes the meeting's row
 * lock, the same row `applyCancelMeeting` locks, so a cancel in flight makes it
 * wait, and under READ COMMITTED Postgres re-checks the WHERE against the row
 * the cancel committed. A cancel committed first, or committed while this
 * waited, matches no row. No explicit lock is taken up front: the
 * `upsert_agendas` apply already holds the club write lock around this, and an
 * extra meeting-row lock taken earlier would change lock order on that path.
 *
 * Matching no row is decided by reading the row again, not assumed: a meeting
 * deleted in the same window (the recurrence rule's reconcile deletes untouched
 * shells) matches no row too, and that is not-found, not cancelled.
 */
async function updateMeetingUnlessCancelled(
	tx: DbOrTx,
	meetingId: string,
	next: Partial<typeof meetings.$inferInsert>,
): Promise<void> {
	const written = await tx
		.update(meetings)
		.set(next)
		.where(
			and(
				eq(meetings.id, meetingId),
				meetingRowAccepts("plan", META_WRITE_OPTIONS),
			),
		)
		.returning({ id: meetings.id });
	if (written.length > 0) return;
	const [row] = await tx
		.select({ status: meetings.status })
		.from(meetings)
		.where(eq(meetings.id, meetingId));
	if (!row) throw new Error("Meeting not found.");
	assertMeetingAccepts(row.status, "plan", META_WRITE_OPTIONS);
	// Reachable, narrowly: a cancel commits before the UPDATE above (so it matched
	// no row), then a restore commits before the re-read (READ COMMITTED takes a
	// fresh snapshot per statement), so the re-read sees the meeting scheduled.
	// `applyRestoreMeeting` takes only the meeting-row lock, and this function
	// holds none on that row because its UPDATE matched nothing. It needs two
	// officer actions inside a window of milliseconds, nothing has been written,
	// and the save can simply be retried — so it fails loudly rather than being
	// mapped to anything more specific.
	throw new Error("The meeting changed while saving. Try again.");
}

/** Update a meeting's meta (incl. reschedule) and log a `meeting_edit`.
 *  Omitted fields are left alone — see `MeetingMetaPatchInput`.
 *
 *  `conn` defaults to `db` and every browser caller leaves it so. It exists for
 *  `upsert_agendas` (#808), whose apply already holds the club's advisory lock
 *  inside a transaction of its own: calling this on `db` from in there would
 *  write on a SECOND pooled connection while that lock is held, and — worse —
 *  those writes would not roll back with the batch, which is the whole
 *  all-or-nothing guarantee. Passing `tx` makes the UPDATE and its
 *  `meeting_edit` part of the caller's transaction; drizzle turns the inner
 *  `conn.transaction` below into a SAVEPOINT rather than a second one. */
export async function applyMeetingMetaPatch(
	input: MeetingMetaPatchInput,
	conn: DbOrTx = db,
) {
	// The whole patch is ONE transaction (#1702): the venue it may mint (an
	// officer's new text) must roll back with a refused edit, a taken meeting
	// number or a cancelled meeting, not outlive it as an active venue. On a
	// caller's `tx` this is a savepoint.
	return conn.transaction((tx) => applyMeetingMetaPatchIn(input, tx));
}

async function applyMeetingMetaPatchIn(
	input: MeetingMetaPatchInput,
	conn: DbOrTx,
) {
	// ONE round trip, not two. The club is needed for its timezone alone, and
	// only when the caller sent `scheduledAt` — which since #772 the focused
	// editors never do. `meetings.club_id` is `notNull().references(clubs.id)`,
	// so the relation always resolves.
	const meeting = await conn.query.meetings.findFirst({
		where: eq(meetings.id, input.meetingId),
		with: { club: true },
	});
	if (!meeting) throw new Error("Meeting not found.");
	const club = meeting.club;
	if (!club) throw new Error("Club not found.");

	// SPARSE by construction: a key is present only because the caller sent that
	// field. `Partial<>` rather than the full row type is the type-level half of
	// the same claim.
	const next: Partial<typeof meetings.$inferInsert> = {};
	for (const field of META_TEXT_FIELDS) {
		const value = input[field];
		// Blank and whitespace-only collapse to null alongside an explicit null:
		// the officer clearing an input and the caller passing null are the same
		// edit, and every reader of these columns already treats "" as absent.
		if (value !== undefined) next[field] = value?.trim() || null;
	}
	// The venue columns move TOGETHER (#1703): the (venueId, room) pair is what
	// is compared, not the legacy `location` text derived from it (the #1702
	// backfill never rewrote that text, so " hall " vs "hall" is not an edit).
	// When the pair changed all three are written, and the prune below never
	// drops one of them on its own.
	let venueWrite = false;
	const setVenueFields = (venue: {
		venueId: string | null;
		room: string | null;
		location: string | null;
	}) => {
		const pairChanged =
			venue.venueId !== meeting.venueId || venue.room !== meeting.room;
		// With no venue the text IS the whole value, so compare it too.
		const textChanged =
			venue.venueId === null && venue.location !== meeting.location;
		if (!pairChanged && !textChanged) return;
		venueWrite = true;
		next.location = venue.location;
		next.venueId = venue.venueId;
		next.room = venue.room;
	};
	if (input.venueId !== undefined || input.room !== undefined) {
		// A picker's pair (#1703) wins over typed text. A bare room edits the
		// room of the venue the meeting already has.
		const pickedVenueId =
			input.venueId === undefined ? meeting.venueId : input.venueId;
		const venue = await resolveVenuePick(
			conn,
			meeting.clubId,
			{
				venueId: pickedVenueId,
				// An omitted room stays only with the venue it was set on.
				room:
					input.room === undefined
						? pickedVenueId === meeting.venueId
							? meeting.room
							: null
						: input.room,
			},
			{ venueId: meeting.venueId, room: meeting.room },
		);
		setVenueFields(venue);
	} else if (input.location !== undefined) {
		// The venue (#1702): the one resolver, with the caller's role. An admin
		// (`canReschedule`) is an officer and may mint a venue from new text; the
		// ADR-0010 self-asserted TMOD may only name an active one. The text the
		// dialog round-trips keeps the stored pair. The old text column is written
		// beside the pair until #1706.
		const venue = await resolveVenueWriteKeeping(
			conn,
			meeting.clubId,
			input.location,
			input.canReschedule === false ? "tmod" : "officer",
			{ venueId: meeting.venueId, room: meeting.room },
		);
		setVenueFields(venue);
	}
	if (input.joinUrl !== undefined) {
		// Server-authoritative (#731). Reuses the `speeches.presentation_url`
		// validator rather than growing a second one.
		next.joinUrl = normalizePresentationUrl(input.joinUrl);
	}
	if (input.scheduledAt !== undefined) {
		next.scheduledAt = zonedWallTimeToUtc(input.scheduledAt, club.timezone);
	}
	if (input.lengthMinutes != null) next.lengthMinutes = input.lengthMinutes;
	if (input.meetingNumber !== undefined) {
		next.meetingNumber = input.meetingNumber;
	}

	// Reschedule (date/time or length change) is an admin-only decision. A
	// self-serve TMOD (canReschedule=false) may edit meta but must not move the
	// meeting; any actual move is rejected (ADR-0010). Omitting both fields is
	// the ordinary partial-editor case and reaches this check as "no move".
	const canReschedule = input.canReschedule ?? true;
	if (!canReschedule) {
		// The meeting number is admin-only too (#792), and unlike the two below it
		// is refused on PRESENCE rather than on an actual change. The leniency
		// below exists only because the dialog resubmits the stored time on every
		// save; NO non-admin surface sends a number at all — the input lives inside
		// the dialog's `canReschedule` branch and `meetingUpdateFromForm` maps an
		// unrendered input to `undefined` — so "sent it" and "changed it" are the
		// same event here, and the stricter form is the one that cannot be walked
		// past by guessing the stored value.
		//
		// Its own message, not the reschedule one: an officer told they may not
		// "reschedule" after touching a number would go looking for a date they
		// never typed.
		if (input.meetingNumber !== undefined) {
			throw new Error(
				"Only an admin or VP Education can set this meeting's number.",
			);
		}
		// Same presence rule (#931): no non-admin surface renders the promo note,
		// so a request carrying one did not come from this app's UI.
		if (input.promoNote !== undefined) {
			throw new Error("Only an admin can set this meeting's promo note.");
		}
		// datetime-local input is minute-precision, so compare to the minute:
		// re-submitting the current time (rounded) is a no-op, not a reschedule.
		// The dialog still sends it, so this arm has to stay.
		const toMinute = (d: Date) => Math.floor(d.getTime() / 60000);
		const timeChanged =
			next.scheduledAt !== undefined &&
			toMinute(next.scheduledAt) !== toMinute(meeting.scheduledAt);
		const lengthChanged =
			next.lengthMinutes !== undefined &&
			next.lengthMinutes !== meeting.lengthMinutes;
		if (timeChanged || lengthChanged) {
			throw new Error(
				"Only an admin or VP Education can reschedule this meeting.",
			);
		}
	}

	// Drop keys whose value is ALREADY what is stored. Deliberately after the
	// authorization check above, so that check sees exactly what the caller sent
	// rather than what survived a normalization step.
	//
	// This is what makes "the entry is the diff" true for the DIALOG too, not just
	// for a one-field editor. The dialog prefills every input from the row and
	// resubmits the lot, so without this every admin save named all eleven columns
	// in its `meeting_edit` entry — indistinguishable from the pre-#772 full-row
	// snapshot — and an officer reading the activity log to find who changed the
	// location could not tell which entry did it. It also stops the UPDATE naming
	// columns nothing changed.
	for (const key of Object.keys(next) as (keyof typeof next)[]) {
		if (
			venueWrite &&
			(key === "location" || key === "venueId" || key === "room")
		)
			continue;
		const proposed = next[key];
		const stored = meeting[key as keyof typeof meeting];
		const unchanged =
			proposed instanceof Date && stored instanceof Date
				? proposed.getTime() === stored.getTime()
				: proposed === stored;
		if (unchanged) delete next[key];
	}

	// An empty patch is a save with nothing in it — a `set` with no keys is a
	// drizzle error, and an audit entry naming no change is noise. Reachable from
	// the dialog now that an unchanged resubmit drops out above.
	//
	// A cancelled meeting refuses even this (#1088): "saved" on a meeting hidden
	// from every member is a success the caller should not be told. With no
	// UPDATE to make conditional, the status this function read is the only one
	// there is to check.
	const changed = Object.keys(next) as (keyof typeof next)[];
	if (changed.length === 0) {
		assertMeetingAccepts(meeting.status, "plan", META_WRITE_OPTIONS);
		return { clubId: meeting.clubId };
	}

	await conn.transaction(async (tx) => {
		// Refuses a cancelled meeting in the UPDATE itself (#1088) — see
		// `updateMeetingUnlessCancelled`. Throws before the `meeting_edit` below.
		await updateMeetingUnlessCancelled(tx, input.meetingId, next);
		// `before` mirrors `after` key for key, and both name only what actually
		// MOVED (unchanged keys were dropped above) — so the entry reads as the
		// diff it is rather than eleven columns of which two changed.
		//
		// The venue pair (#1702) moves with the `location` text beside it and is
		// not named in the entry: the activity feed reads the text, and an id
		// would only be noise there. The entry keeps the shape it always had.
		const logged = changed.filter(
			(k) =>
				k !== "venueId" &&
				k !== "room" &&
				!(k === "location" && next.location === meeting.location),
		);
		const before: Record<string, unknown> = {};
		const after: Record<string, unknown> = {};
		for (const key of logged) {
			before[key] = meeting[key as keyof typeof meeting];
			after[key] = next[key];
		}
		// A save that moved only the pair (the text beside it unchanged) has
		// nothing to say in the feed, so it writes no entry.
		if (logged.length > 0) {
			await logActivity(tx, {
				clubId: meeting.clubId,
				actorMemberId: input.actorMemberId,
				action: "meeting_edit",
				targetType: "meeting",
				targetId: input.meetingId,
				detail: { before, after },
			});
		}
	});

	return { clubId: meeting.clubId };
}

export interface WordOfTheDayUpdateInput {
	meetingId: string;
	actorMemberId: string | null;
	/** The same tri-state the general patch gives its text columns (#793): omit
	 *  to leave the stored value alone, pass `null` or a blank string to clear
	 *  it, pass a value to store it trimmed. */
	wordOfTheDay?: string | null;
	wodDefinition?: string | null;
	wodExample?: string | null;
}

/**
 * Update ONLY a meeting's Word of the Day (word + definition + example) and log
 * a `meeting_edit` (#296). Least-privilege by construction: the narrow WOD-edit
 * capability (grammarian / TMOD / admin) funnels through here, and this function
 * physically cannot touch theme/location/times/notes — so granting it never
 * risks the rest of the meeting meta.
 *
 * A PATCH since #793, for the reason `applyMeetingMetaPatch` is one. It used to
 * REPLACE all three columns, so an omitted field was not "leave it alone" but
 * "null it", and every caller had to echo the two fields it was not editing back
 * off a page-load snapshot. #772 closed that class on the general writer and
 * left this one, whose narrower reach made the damage narrower but not absent:
 * within these three columns the interleave still ran, and it needed no race —
 * the Grammarian's editor never revalidates, so the window is the life of the
 * tab. Open `…/me/word` with no example stored, have the Toastmaster add one
 * through the Edit-meeting dialog, save the word, and the sentence was gone with
 * the save reporting success.
 */
export async function applyWordOfTheDayUpdate(
	input: WordOfTheDayUpdateInput,
	conn: DbOrTx = db,
) {
	return applyNarrowTextPatch(input, WOD_TEXT_FIELDS, conn);
}

export interface TableTopicsNotesUpdateInput {
	meetingId: string;
	actorMemberId: string | null;
	/** Tri-state, as `WordOfTheDayUpdateInput`: omit to leave it, null or blank
	 *  to clear it, a value to store it trimmed. */
	tableTopicsNotes?: string | null;
}

/**
 * Update ONLY a meeting's Table Topics notes and log a `meeting_edit` (#880).
 * The Table Topics Master's grant funnels through here, and this function
 * physically cannot touch any other column — the same least-privilege shape as
 * `applyWordOfTheDayUpdate`, whose writer it shares.
 */
export async function applyTableTopicsNotesUpdate(
	input: TableTopicsNotesUpdateInput,
	conn: DbOrTx = db,
) {
	return applyNarrowTextPatch(input, TABLE_TOPICS_TEXT_FIELDS, conn);
}

/**
 * The connector's caller who holds BOTH the Grammarian and the Table Topics
 * Master grants: the two column groups in ONE patch, so one call logs one
 * `meeting_edit`. Reaches exactly the union of the two narrow writers' columns.
 */
export async function applyWodAndTableTopicsUpdate(
	input: WordOfTheDayUpdateInput & TableTopicsNotesUpdateInput,
	conn: DbOrTx = db,
) {
	return applyNarrowTextPatch(
		input,
		[...WOD_TEXT_FIELDS, ...TABLE_TOPICS_TEXT_FIELDS],
		conn,
	);
}

/** The sparse, diffed, audited writer both narrow capabilities share. `fields`
 *  is the whole of what it may write; nothing outside it is read off `input`. */
async function applyNarrowTextPatch<
	F extends (typeof META_TEXT_FIELDS)[number],
>(
	input: { meetingId: string; actorMemberId: string | null } & {
		[K in F]?: string | null;
	},
	fields: readonly F[],
	// Defaults to `db`; the connector's `edit_meeting` passes its transaction so
	// the write and its `meeting_edit` roll back with the tool's own lock.
	conn: DbOrTx = db,
) {
	const meeting = await conn.query.meetings.findFirst({
		where: eq(meetings.id, input.meetingId),
	});
	if (!meeting) throw new Error("Meeting not found.");

	// SPARSE, exactly as the general patch builds its `set`: a key is here only
	// because the caller sent that field. Seeding it from the stored row instead
	// would pass every "an omitted field is unchanged" assertion while writing
	// columns the caller never sent — which is the lost update coming back.
	const next: Partial<typeof meetings.$inferInsert> = {};
	for (const field of fields) {
		const value = input[field] as string | null | undefined;
		// Blank and whitespace-only collapse to null alongside an explicit null:
		// the Grammarian clearing an input and a caller passing null are the same
		// edit, and every reader of these columns already treats "" as absent.
		if (value !== undefined) next[field] = value?.trim() || null;
	}

	// Drop keys already holding what is stored, so the `meeting_edit` entry is the
	// DIFF rather than three columns of which one moved — the same reason
	// `applyMeetingMetaPatch` does it, and what makes the empty-patch return below
	// reachable from a save the officer changed nothing in.
	for (const key of Object.keys(next) as (keyof typeof next)[]) {
		if (next[key] === meeting[key as keyof typeof meeting]) delete next[key];
	}

	const changed = Object.keys(next) as (keyof typeof next)[];
	// A `set` with no keys is a drizzle error, and an audit entry naming no change
	// is noise. Reachable: the editor sends only what was edited, so pressing Save
	// having typed nothing sends nothing. A cancelled meeting refuses even this,
	// as the general patch does (#1088).
	if (changed.length === 0) {
		assertMeetingAccepts(meeting.status, "plan", META_WRITE_OPTIONS);
		return { clubId: meeting.clubId };
	}

	await conn.transaction(async (tx) => {
		// The resolvers in front of this refuse a cancelled meeting only on an
		// unlocked read; this is the refusal that holds (#1088).
		await updateMeetingUnlessCancelled(tx, input.meetingId, next);
		// `before` mirrors `after` key for key, and both name only what moved.
		const before: Record<string, unknown> = {};
		for (const key of changed)
			before[key] = meeting[key as keyof typeof meeting];
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { before, after: next },
		});
	});

	return { clubId: meeting.clubId };
}

/**
 * Switch digital voting off (or back on) for ONE meeting (#770). Caller enforces
 * admin authz — see `setMeetingDigitalVoting`, which deliberately does NOT take
 * the self-asserted-Toastmaster path `updateMeeting` does: an unauthenticated
 * caller must not be able to shut a room's vote.
 *
 * Switching off closes every open vote in the SAME transaction, like completing
 * a meeting does: the switch always takes effect, and a ballot racing it is
 * refused by `castVote`'s atomic insert rather than slipping in after. Votes
 * already cast are kept — switching back on and reopening a category reuses
 * its session. Switching back on reopens nothing.
 *
 * Only the MEETING's half of the rule. A club with digital voting off stays off
 * here whatever this writes (`isDigitalVotingOn`).
 */
export async function applyMeetingDigitalVoting(input: {
	meetingId: string;
	disabled: boolean;
	actorMemberId: string | null;
}): Promise<void> {
	await db.transaction(async (tx) => {
		// #1085. Under the meeting row's lock, the one `applyCancelMeeting` takes,
		// so a cancel and this switch serialise and the status read here is the
		// status the write lands on. No completed-lock check, as before: a
		// completed meeting's switch stays writable, unchanged by #1085. Under the
		// write policy (#1138) that is the `plan` class with a named override; see
		// `DIGITAL_VOTING_SWITCH_WRITE_OPTIONS` for why completed is accepted.
		const locked = await lockMeetingForSlotEdit(tx, input.meetingId);
		assertMeetingAccepts(
			locked.status,
			"plan",
			DIGITAL_VOTING_SWITCH_WRITE_OPTIONS,
		);
		const [meeting] = await tx
			.update(meetings)
			.set({ digitalVotingDisabled: input.disabled })
			.where(eq(meetings.id, input.meetingId))
			.returning({ clubId: meetings.clubId });
		if (!meeting) throw new Error("Meeting not found.");
		if (input.disabled) await closeAllVotesTx(tx, input.meetingId);
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: {
				change: input.disabled
					? "digital_voting_disabled"
					: "digital_voting_enabled",
			},
		});
	});
}

/**
 * Close out a meeting: set `status = completed`, which locks its agenda from
 * further edits (#150). Guarded to the meeting's scheduled date being today or
 * past (in the club timezone) so an upcoming meeting can't be locked by
 * accident. Idempotent-ish: re-completing an already-completed meeting is a
 * no-op update. Speech-delivered derivation is unchanged (date-based, ADR-0009).
 *
 * Under `lockMeetingForSlotEdit`, and every decision is read off the locked row
 * (#1057). Before cancellation was reachable this read the row outside any
 * transaction and decided nothing from its status, which was harmless while
 * `scheduled` and `completed` were the only two states. With `cancelled` in
 * play that shape completed a cancelled meeting from a stale tab — and then
 * `freezeMeetingNumber` stamped a number onto a meeting that never happened.
 * So a cancelled meeting is refused FIRST, ahead of the date rule, with the
 * sentence every other write on it says; Restore is the way back.
 */
/** The date rule's sentence, exported so the MCP tool can map it by identity. */
export const COMPLETE_NOT_YET_MESSAGE =
	"You can only complete a meeting on or after its scheduled date.";

export async function applyCompleteMeeting(input: {
	meetingId: string;
	actorMemberId: string | null;
}) {
	const meeting = await db.transaction(async (tx) => {
		const locked = await lockMeetingForSlotEdit(tx, input.meetingId);
		const club = await tx.query.clubs.findFirst({
			where: eq(clubs.id, locked.clubId),
			columns: { timezone: true },
		});
		if (!club) throw new Error("Club not found.");
		if (isMeetingCancelled(locked.status)) {
			throw new Error(MEETING_CANCELLED_MESSAGE);
		}
		if (!meetingDateReached(locked.scheduledAt, club.timezone)) {
			throw new Error(COMPLETE_NOT_YET_MESSAGE);
		}
		// Already completed, decided on the LOCKED row: the second of two
		// concurrent calls lands here and writes, logs and closes nothing. A
		// no-op (not a throw) so a double click in the app stays harmless;
		// the MCP tool turns the flag into its refusal.
		if (locked.status === "completed") {
			return { locked, alreadyCompleted: true, closedVotes: 0 };
		}
		await tx
			.update(meetings)
			.set({ status: "completed" })
			.where(eq(meetings.id, input.meetingId));
		const [open] = await tx
			.select({ n: sql<number>`count(*)::int` })
			.from(meetingVoteSessions)
			.where(
				and(
					eq(meetingVoteSessions.meetingId, input.meetingId),
					sessionOpenNow(),
				),
			);
		const closedVotes = open?.n ?? 0;
		// Digital voting (#510): a meeting that has been closed out cannot still be
		// voted on from the parking lot. In the SAME transaction as the status
		// change, or a ballot slips through the gap. Deliberately not routed through
		// `closeVote`, which asserts the lock this very statement is applying.
		await closeAllVotesTx(tx, input.meetingId);
		await logActivity(tx, {
			clubId: locked.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { change: "completed" },
		});
		return { locked, alreadyCompleted: false, closedVotes };
	});

	// The meeting is history now, so its number stops being provisional and is
	// frozen onto the row (#358) — becoming the anchor the next meetings count
	// from. Deliberately AFTER the commit and non-fatal (#1639): a failure (a
	// unique violation from a concurrent freeze) is logged and the stored column
	// stays null, and the display is still derived by the same rule; the completion already happened and must not report an error.
	if (!meeting.alreadyCompleted) {
		try {
			await freezeMeetingNumber(input.meetingId);
		} catch (err) {
			console.error("freezeMeetingNumber failed", input.meetingId, err);
		}
	}

	return {
		clubId: meeting.locked.clubId,
		/** True when the locked row was already completed: nothing was written. */
		alreadyCompleted: meeting.alreadyCompleted,
		/** The open ballots this call closed. */
		closedVotes: meeting.closedVotes,
	};
}

/**
 * Reopen a completed meeting back to `scheduled` so an admin can amend it, then
 * complete it again (#150). No date guard — reopen is available any time,
 * admin-only.
 *
 * Under `lockMeetingForSlotEdit`, and refused unless the locked row is
 * `completed` (#1057). Reopen sets `scheduled` whatever it finds, so without
 * this it was a second way back from `cancelled` — one that skipped restore's
 * own day rule, putting a past cancelled meeting back on the calendar and
 * logging it as `reopened`. The sentence names Restore, because the officer who
 * reaches it is almost always looking at a cancelled meeting.
 */
export async function applyReopenMeeting(input: {
	meetingId: string;
	actorMemberId: string | null;
}) {
	return db.transaction(async (tx) => {
		const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
		if (!isMeetingLocked(meeting.status)) {
			throw new Error(MEETING_REOPEN_NOT_COMPLETED_MESSAGE);
		}
		await tx
			.update(meetings)
			.set({ status: "scheduled" })
			.where(eq(meetings.id, input.meetingId));
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { change: "reopened" },
		});
		return { clubId: meeting.clubId };
	});
}

/**
 * Cancel (skip) a meeting (#1057): `status = cancelled`, and every `role_slots`
 * row left exactly as it is, so a restore loses nothing. Officers get a
 * copyable notice instead of the app sending anything (ADR-0028).
 *
 * Under `lockMeetingForSlotEdit` — FOR NO KEY UPDATE on the meeting row, the
 * lock every slot-shape edit takes, and since #1057 every status writer too:
 * restore beside this, and complete and reopen above. Two officers cancelling
 * at once serialise on it, and the second re-reads `cancelled` from the row the
 * first committed; a stale tab's Complete waits behind a cancel and then
 * refuses it. A member's claim does NOT take
 * this lock (it holds the slot row, not the meeting), so it is refused by its
 * own statement instead: `claimSlotCore`'s UPDATE carries the meeting's status
 * in its WHERE, and a claim that committed before this did is kept and appears
 * in the notice.
 *
 * Refusals, in this order; the first that applies wins: completed, then
 * started, then already cancelled. A completed meeting is refused before its
 * time is looked at, so a reopen-then-cancel is the path for one that was
 * closed out by mistake. The unit is the scheduled INSTANT (`meetingHasStarted`,
 * the maintainer's rule on #1084): a meeting later today that has not started
 * can be cancelled, one that has started cannot, even before its club-local day
 * ends. Restore keeps the day rule; see `applyRestoreMeeting`.
 */
export async function applyCancelMeeting(
	input: {
		meetingId: string;
		actorMemberId: string | null;
		via?: "range";
		withinLocalDates?: { start: string; end: string };
		/** The instant the caller planned against (#1855): the locked row must
		 *  still be at it, or this throws `MEETING_MOVED_OUT_OF_RANGE_MESSAGE`. */
		expectedScheduledAt?: Date;
		/** The clock for the "started" rule; omitted, the real clock at call time. */
		now?: Date;
	},
	/** A transaction the caller holds (#1855); omitted, this opens its own. */
	conn?: CancelTx,
) {
	// The write stays inside THIS function, whichever transaction it runs on:
	// `meeting-writers.guard.test.ts` classifies it by name as a lifecycle unit.
	const run = async (tx: CancelTx) => {
		const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
		if (isMeetingLocked(meeting.status)) {
			throw new Error(MEETING_CANCEL_COMPLETED_MESSAGE);
		}
		// Off the locked row and the server clock, so the answer holds for the
		// whole write and no client's clock enters into it.
		if (meetingHasStarted(meeting.scheduledAt, input.now)) {
			throw new Error(MEETING_CANCEL_PAST_MESSAGE);
		}
		if (isMeetingCancelled(meeting.status)) {
			throw new Error(MEETING_ALREADY_CANCELLED_MESSAGE);
		}
		if (
			input.expectedScheduledAt &&
			meeting.scheduledAt.getTime() !== input.expectedScheduledAt.getTime()
		) {
			throw new Error(MEETING_MOVED_OUT_OF_RANGE_MESSAGE);
		}
		if (input.withinLocalDates) {
			const club = await tx.query.clubs.findFirst({
				where: eq(clubs.id, meeting.clubId),
				columns: { timezone: true },
			});
			if (!club) throw new Error("Club not found.");
			const date = utcToZonedWallTime(meeting.scheduledAt, club.timezone).slice(
				0,
				10,
			);
			if (
				date < input.withinLocalDates.start ||
				date > input.withinLocalDates.end
			) {
				throw new Error(MEETING_MOVED_OUT_OF_RANGE_MESSAGE);
			}
		}
		await tx
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, input.meetingId));
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: input.via
				? { change: "cancel", via: input.via }
				: { change: "cancel" },
		});
		return { clubId: meeting.clubId };
	};
	return conn ? run(conn) : db.transaction(run);
}

type CancelTx = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** `applyCancelMeeting` found the locked meeting moved since the caller planned
 *  (#1855): its instant changed, or its club-local date left the range.
 *  Compared by identity. */
export const MEETING_MOVED_OUT_OF_RANGE_MESSAGE =
	"That meeting is no longer in the date range.";

/**
 * The cancel on a transaction the caller holds (#1855): a range cancel calls it
 * once per meeting inside its one transaction, with `via: "range"` (written
 * into the activity detail) and `withinLocalDates`, which re-reads the LOCKED
 * row's club-local date so a meeting moved out of the range since the plan is
 * never cancelled: it throws `MEETING_MOVED_OUT_OF_RANGE_MESSAGE`. Same lock,
 * refusals, update and log as `applyCancelMeeting`, which holds the body.
 */
export function cancelMeetingIn(
	tx: CancelTx,
	input: {
		meetingId: string;
		actorMemberId: string | null;
		via?: "range";
		withinLocalDates?: { start: string; end: string };
		expectedScheduledAt?: Date;
		now?: Date;
	},
) {
	return applyCancelMeeting(input, tx);
}

/**
 * Put a cancelled meeting back on the calendar (#1057): `status = scheduled`,
 * with the assignments exactly as they were when it was cancelled. Same lock
 * as the cancel, same day rule: a cancelled meeting whose date has passed
 * stays cancelled. Restore cannot collide with a later top-up — a cancelled
 * row reserves its date (`schedule-topup-logic.ts`) — though the club may end
 * up one meeting over keep-ahead, which is harmless and can itself be
 * cancelled.
 */
export async function applyRestoreMeeting(input: {
	meetingId: string;
	actorMemberId: string | null;
	/** The clock for the day rule; omitted, the real clock at call time. */
	now?: Date;
}) {
	return db.transaction(async (tx) => {
		const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
		const club = await tx.query.clubs.findFirst({
			where: eq(clubs.id, meeting.clubId),
			columns: { timezone: true },
		});
		if (!club) throw new Error("Club not found.");
		if (meetingDatePassed(meeting.scheduledAt, club.timezone, input.now)) {
			throw new Error(MEETING_RESTORE_PAST_MESSAGE);
		}
		if (!isMeetingCancelled(meeting.status)) {
			throw new Error(MEETING_NOT_CANCELLED_MESSAGE);
		}
		await tx
			.update(meetings)
			.set({ status: "scheduled" })
			.where(eq(meetings.id, input.meetingId));
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { change: "restore" },
		});
		return { clubId: meeting.clubId };
	});
}

/** A cancelled meeting an officer can still find from the schedule (#1057). */
export interface CancelledMeetingRow {
	id: string;
	/** ISO instant. */
	scheduledAt: string;
	timezone: string;
	/** The canonical URL key: `-HHmm` when another meeting, live or cancelled,
	 *  shares the date (#1396). */
	urlKey: string;
}

/**
 * The club's cancelled meetings from the start of the current club-local day
 * onward, oldest first (#1057). Every other reader hides a cancelled meeting,
 * and a bare-date URL skips it, so without this list an officer who cancelled
 * one by mistake has no way back to it. Officer-only by its CALLER's gate
 * (`listCancelledMeetings`); the member view and every other reader are
 * unchanged. Today's cancelled meeting is included because it is still
 * restorable — the same day rule `applyRestoreMeeting` applies.
 */
export async function loadCancelledMeetings(
	clubId: string,
	now: Date = new Date(),
): Promise<CancelledMeetingRow[]> {
	const club = await db.query.clubs.findFirst({
		where: eq(clubs.id, clubId),
		columns: { timezone: true },
	});
	const timezone = club?.timezone ?? "UTC";
	const today = utcToZonedWallTime(now, timezone).slice(0, 10);
	const startOfToday = zonedWallTimeToUtc(`${today}T00:00`, timezone);
	const rows = await db
		.select({ id: meetings.id, scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, clubId),
				eq(meetings.status, "cancelled"),
				gte(meetings.scheduledAt, startOfToday),
			),
		)
		.orderBy(asc(meetings.scheduledAt));
	const keys = await urlKeysForClubMeetings(clubId, rows, timezone);
	return rows.map((r) => ({
		id: r.id,
		scheduledAt: r.scheduledAt.toISOString(),
		timezone,
		urlKey: keys(r.id),
	}));
}

/** Test seam for the meeting payload. `loadMeetingDetail` lives in the
 *  server-fn module and cannot be exported from there (server-modules guard),
 *  and a `createServerFn` handler is unreachable from vitest — so the payload's
 *  shape would otherwise have no gate at all. Uses the SAME two expressions as
 *  the real loader (`meetings.ts`) — deriving them differently here would only
 *  test this seam against itself. */
export async function loadMeetingDetailForTest(
	meetingId: string,
	opts: { canManage: boolean },
): Promise<{
	plan: { memberId: string; status: PlanStatus }[];
	answeredRungs: { memberId: string; status: "coming" | "not_coming" }[];
}> {
	// Active members' rows only (#1342).
	const allRungs = (
		await listPlanForMeetings(db, [meetingId], { activeOnly: true })
	).map(({ memberId, status }) => ({ memberId, status }));
	const plan = opts.canManage ? allRungs : [];
	const answeredRungs = allRungs.filter(
		(r): r is { memberId: string; status: "coming" | "not_coming" } =>
			r.status !== "reached_out",
	);
	return { plan, answeredRungs };
}

/**
 * Everything this meeting's Toastmaster needs to run the planned-attendance
 * panel (#576): the plan ladder including the officer-private `reached_out`
 * rung, and — for a SIGNED-IN Toastmaster only — the roster with contact so the
 * WhatsApp/email drafts render.
 *
 * THE TWO HALVES HAVE DIFFERENT TRUST LEVELS, and that asymmetry is the whole
 * design. `memberId` is an honour-system claim: the caller asserts it and this
 * function checks it against the meeting's Toastmaster slot, but nothing proves
 * they are that person — and the id is not even secret, since `loadMeetingDetail`
 * publishes it as `assigneeId` on the public payload and the roster picker hands
 * any visitor any member's id. So:
 *
 *  · The LADDER rides the honour-system claim. Same basis as
 *    `resolveMeetingAgendaAuthz`'s self-asserted TMOD editor, and the same shape
 *    of exposure: who has been asked to a meeting, for one meeting.
 *  · The CONTACT ROSTER requires a real session whose own membership IS the
 *    Toastmaster. It never rides the claim. `getPublicMeetingByKey` states the
 *    rule this obeys: "The soft honor-system gate on `/club/:clubId` must never
 *    carry PII (#37 / PR #284)." An earlier cut of this function returned the
 *    roster on the bare claim, which made one click from the public roster picker
 *    a bulk dump of every active member's phone and email.
 *
 * Three further bounds, each closing a way the grant outlived its purpose:
 * the claimed member must still be ACTIVE (deactivation frees only UPCOMING
 * slots — `members-logic.ts` preserves past ones as history — so without this an
 * ex-member keeps a permanent key), the meeting must not be locked, and the club
 * must not be archived.
 *
 * Returns empty arrays — never throws — for every denial, matching the
 * gated-seam convention: a caller who may not read this cannot tell the cases
 * apart, and no call site needs new error handling.
 */
export async function loadTmodPanelData(input: {
	meetingId: string;
	/** The caller's self-asserted member id. Gates the LADDER only. */
	memberId: string;
	/** The signed-in user id, or null. Resolved by the CALLER so this module
	 *  stays callable from vitest with no request context. Gates the ROSTER. */
	sessionUserId: string | null;
}): Promise<{
	plan: { memberId: string; status: PlanStatus }[];
	roster: RosterContact[];
}> {
	const empty = { plan: [], roster: [] };
	// ONE round trip for club, archive state and meeting status. The previous cut
	// fetched the meeting and then called `isReadableClubForMeeting`, which
	// re-joined meetings→clubs to re-derive the same clubId.
	const [row] = await db
		.select({
			clubId: meetings.clubId,
			status: meetings.status,
			archivedAt: clubs.archivedAt,
		})
		.from(meetings)
		.innerJoin(clubs, eq(clubs.id, meetings.clubId))
		.where(eq(meetings.id, input.meetingId))
		.limit(1);
	if (!row) return empty;
	// Archive gate: an archived club answers exactly like one that never existed.
	if (row.archivedAt !== null) return empty;
	// A locked meeting has no planning left to do, and the panel is
	// `upcoming`-only anyway — but that bound is CLIENT-side, and this fn is
	// addressable directly, so without this every meeting the club ever held
	// stays a live grant.
	if (isMeetingLocked(row.status)) return empty;

	const tmodMemberId = await loadTmodMemberId(input.meetingId);
	// No slot assignee means no grant — never "anyone qualifies".
	if (!tmodMemberId || tmodMemberId !== input.memberId) return empty;
	// Still on the roster? The write path gets this from `requireMemberInClub`;
	// comparing ids alone would let a departed ex-Toastmaster keep reading.
	const [claimed] = await db
		.select({ status: members.status })
		.from(members)
		.where(and(eq(members.id, tmodMemberId), eq(members.clubId, row.clubId)))
		.limit(1);
	if (!claimed || claimed.status !== "active") return empty;

	// The ladder: granted on the honour-system claim above.
	// Active members' rows only (#1342): the roster below is active-only too.
	const plan = (
		await listPlanForMeetings(db, [input.meetingId], { activeOnly: true })
	).map(({ memberId, status }) => ({ memberId, status }));

	// CONTACT is granted only to a real session that IS this Toastmaster. A
	// signed-in club member who is not the TMOD gets names and no contact, so this
	// gate and the write gate answer the same way for the same person — the "two
	// gates disagree" shape #560 records.
	const membership = input.sessionUserId
		? await getActiveMembership(input.sessionUserId, row.clubId)
		: null;
	const contactAllowed = membership?.id === tmodMemberId;
	if (contactAllowed) {
		return { plan, roster: await loadRosterWithContact(row.clubId) };
	}

	// NAMES without contact for everyone else who cleared the checks above.
	// Returning `[]` here looked safe and was wrong: `buildPlanPanel` builds its
	// rows FROM the roster, so an empty roster renders a panel with no rows at all
	// — withholding the ladder the caller is entitled to, not just the PII. Names
	// are already public (`loadPublicClubRoster` serves them to anyone), so the
	// honest shape is every row present with `phone`/`email` null, which renders
	// "No contact on file" and keeps the rungs usable.
	const names = await loadPublicClubRoster(row.clubId);
	return {
		plan,
		roster: names.map((m) => ({
			id: m.id,
			name: m.name,
			phone: null,
			email: null,
			preferredName: null,
		})),
	};
}
