// Batch meeting-create DB logic, split out from the `batch-meetings.ts`
// createServerFn wrappers (the server-modules guard forbids db-touching exports
// there). Directly integration-testable by mocking `#/db`.
//
// This mirrors `applyCreateMeeting` (fetch club, zonedWallTimeToUtc, insert with
// the club's defaultMeetingMinutes + generated role slots) but for many dates in
// ONE transaction, fetching the club's role definitions ONCE and reusing them.
// No activity-log entry — single-create doesn't log creation, so batch keeps
// parity.
import { asc, desc, eq } from "drizzle-orm";
import { db } from "#/db";
import { clubs, meetings, roleDefinitions } from "#/db/schema";
import { utcToZonedWallTime, zonedWallTimeToUtc } from "#/lib/datetime";
import {
	type MeetingFormDefaults,
	meetingFormDefaults,
} from "#/lib/meeting-form-defaults";
import { effectiveVenue, type VenueRef } from "#/lib/venue";
import { insertMeetingWithSlots } from "./meeting-create-logic";
import { getRecurrenceRule } from "./recurrence-rule-logic";
import {
	loadVenueNames,
	resolveVenuePick,
	resolveVenueWrite,
} from "./venue-logic";

type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

export interface BatchCreateInput {
	clubId: string;
	/**
	 * Wall-clock datetime-local strings (`YYYY-MM-DDTHH:mm`) in the club
	 * timezone — already generated + pruned of removed rows by the caller.
	 */
	wallTimes: string[];
	location?: string | null;
	/** A venue picker's pair (#1703): `venueId` (null is "No venue") wins over `location`. */
	venueId?: string | null;
	room?: string | null;
	/**
	 * Run inside the caller's transaction instead of opening one. The caller
	 * then owns the commit (and any club write lock it already holds), so the
	 * batch and whatever the caller logs beside it are one all-or-nothing unit.
	 */
	tx?: DbOrTx;
}

export interface BatchCreateResult {
	createdCount: number;
	/**
	 * The rows this call really inserted (a date a concurrent writer took at
	 * the same instant is NOT here). `date` is the club-local YYYY-MM-DD.
	 */
	created: { meetingId: string; date: string }[];
	/** Local calendar dates (YYYY-MM-DD) skipped because one already existed. */
	skippedDates: string[];
}

/** The local calendar date (YYYY-MM-DD, club tz) of a wall-clock string. */
function localDate(wall: string): string {
	return wall.slice(0, 10);
}

/**
 * Create every non-duplicate meeting for the batch in ONE all-or-nothing
 * transaction, each with role slots from the club's template. A generated date
 * that already has a meeting on the SAME calendar date (club tz) is skipped —
 * so re-running an identical batch creates nothing new.
 */
export async function applyBatchCreateMeetings(
	input: BatchCreateInput,
): Promise<BatchCreateResult> {
	const conn: DbOrTx = input.tx ?? db;
	const [club] = await conn
		.select()
		.from(clubs)
		.where(eq(clubs.id, input.clubId));
	if (!club) throw new Error("Club not found.");

	// Fetch the role template ONCE and reuse it across every meeting in the batch.
	const defs = await conn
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

	// Existing meetings' local dates (any status) occupy their calendar date.
	const existing = await conn
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(eq(meetings.clubId, input.clubId));
	const takenDates = new Set(
		existing.map((m) =>
			utcToZonedWallTime(m.scheduledAt, club.timezone).slice(0, 10),
		),
	);

	// De-dupe within the batch too, and skip any date already taken.
	const skippedDates: string[] = [];
	const toCreate: { scheduledAt: Date; date: string }[] = [];
	const seen = new Set<string>();
	for (const wall of input.wallTimes) {
		const date = localDate(wall);
		if (seen.has(date)) continue; // duplicate within the submitted batch
		seen.add(date);
		if (takenDates.has(date)) {
			skippedDates.push(date);
			continue;
		}
		toCreate.push({
			scheduledAt: zonedWallTimeToUtc(wall, club.timezone),
			date,
		});
	}

	if (toCreate.length === 0) {
		return { createdCount: 0, created: [], skippedDates };
	}

	const created: { meetingId: string; date: string }[] = [];
	const run = async (conn: DbOrTx) => {
		// Typed text only, no club default applied here (#1702): batch create is
		// an officer's, so an unknown name mints a venue. Nothing is minted when
		// every date was skipped (the early return above).
		const venue =
			input.venueId !== undefined
				? await resolveVenuePick(
						conn,
						input.clubId,
						{ venueId: input.venueId, room: input.room },
						null,
					)
				: await resolveVenueWrite(
						conn,
						input.clubId,
						input.location,
						"officer",
					);
		for (const { scheduledAt, date } of toCreate) {
			const id = await insertMeetingWithSlots(
				conn,
				{
					clubId: input.clubId,
					scheduledAt,
					lengthMinutes: club.defaultMeetingMinutes,
					location: venue.location,
					venueId: venue.venueId,
					room: venue.room,
					joinUrl: club.defaultJoinUrl,
				},
				defs,
			);
			if (id) created.push({ meetingId: id, date });
		}
	};
	if (input.tx) await run(input.tx);
	else await db.transaction((tx) => run(tx));

	return { createdCount: created.length, created, skippedDates };
}

/**
 * The local calendar dates (YYYY-MM-DD, club tz) of every existing meeting for a
 * club. Powers the batch preview's "already scheduled — will skip" greying so
 * the client marks duplicates before committing (the server re-checks on write).
 */
export async function listClubMeetingDates(clubId: string): Promise<string[]> {
	const club = await db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
	if (!club) throw new Error("Club not found.");
	const rows = await db
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(eq(meetings.clubId, clubId));
	return [
		...new Set(
			rows.map((m) =>
				utcToZonedWallTime(m.scheduledAt, club.timezone).slice(0, 10),
			),
		),
	];
}

/**
 * What the batch and single meeting forms open on (#1086): the standing
 * schedule, else the latest meeting of ANY status, else fixed fallbacks. The
 * precedence lives in `meetingFormDefaults`; this only loads its inputs.
 * `now` is injectable so a test never reads the clock.
 */
export async function getMeetingFormDefaultsLogic(
	clubId: string,
	now: Date = new Date(),
): Promise<MeetingFormDefaults & VenueRef> {
	const club = await db.query.clubs.findFirst({ where: eq(clubs.id, clubId) });
	if (!club) throw new Error("Club not found.");
	const rule = await getRecurrenceRule(clubId);
	const [latest] = await db
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(eq(meetings.clubId, clubId))
		.orderBy(desc(meetings.scheduledAt))
		.limit(1);
	const clubDefaultVenue = {
		venueId: club.defaultVenueId,
		room: club.defaultRoom,
	};
	// The picker's starting pair (#1703): the schedule's, else the club default's.
	const pair = effectiveVenue(rule, clubDefaultVenue);
	const defaults = meetingFormDefaults({
		rule,
		latestMeetingWall: latest
			? utcToZonedWallTime(latest.scheduledAt, club.timezone)
			: null,
		clubDefaultVenue,
		venues: await loadVenueNames(db, [club.defaultVenueId, rule?.venueId]),
		today: utcToZonedWallTime(now, club.timezone).slice(0, 10),
		nowTime: utcToZonedWallTime(now, club.timezone).slice(11, 16),
	});
	return { ...defaults, venueId: pair.venueId, room: pair.room };
}
