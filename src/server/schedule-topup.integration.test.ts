/**
 * DB-backed tests for the #190 read-triggered schedule top-up: keep `keep_ahead`
 * future `scheduled` meetings materialized from a standing recurrence rule,
 * idempotently, skipping taken dates and honoring cancellation-as-skip.
 *
 * Run with:
 *   TEST_DATABASE_URL=postgresql://dev:dev@localhost:5432/tm_test_190 \
 *     bunx vitest run src/server/schedule-topup.integration.test.ts
 */
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clubMeetingRecurrence,
	clubs,
	meetings,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import { utcToZonedWallTime, zonedWallTimeToUtc } from "#/lib/datetime";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { ensureScheduleToppedUp, planTopUpInstants, TOP_UP_MAX_WINDOWS } =
	await import("./schedule-topup-logic");
const { resolveVenueWrite } = await import("./venue-logic");
const { saveRecurrenceRule } = await import("./recurrence-rule-logic");

const TZ = "America/Chicago";
// A Monday noon UTC — deterministic "now" so occurrence dates are stable.
const NOW = new Date("2026-06-01T12:00:00Z");

/** Local calendar date (club tz) of a meeting instant. */
function localDate(instant: Date): string {
	return utcToZonedWallTime(instant, TZ).slice(0, 10);
}

/** Weekday (0=Sun…6=Sat) of a YYYY-MM-DD read as a calendar date. */
function weekdayOf(ymd: string): number {
	return new Date(`${ymd}T00:00:00Z`).getUTCDay();
}

async function seedWeeklyRule(
	clubId: string,
	overrides: Partial<typeof clubMeetingRecurrence.$inferInsert> = {},
) {
	// The location is a venue pair now (#1702): resolve the text as an officer.
	const venue = await resolveVenueWrite(
		testDb,
		clubId,
		"location" in overrides ? overrides.location : "Main Hall",
		"officer",
	);
	await testDb.insert(clubMeetingRecurrence).values({
		clubId,
		mode: "interval",
		weekday: 4, // Thursday
		intervalWeeks: 1,
		anchorDate: "2026-01-01",
		timeOfDay: "18:45",
		keepAhead: 4,
		enabled: true,
		...overrides,
		...venue,
	});
}

/** Clear the meeting seedClub created so each test starts from zero meetings. */
async function clearMeetings(clubId: string) {
	await testDb.delete(meetings).where(eq(meetings.clubId, clubId));
}

async function futureScheduled(clubId: string) {
	const rows = await testDb
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(and(eq(meetings.clubId, clubId), eq(meetings.status, "scheduled")));
	return rows
		.map((r) => r.scheduledAt)
		.filter((d) => d.getTime() > NOW.getTime())
		.sort((a, b) => a.getTime() - b.getTime());
}

describe.skipIf(!hasTestDb)("ensureScheduleToppedUp (#190)", () => {
	let club: SeededClub;

	beforeEach(async () => {
		club = await seedClub();
	});
	afterEach(async () => {
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
	});

	it("tops up to keep_ahead future scheduled meetings on rule dates", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);

		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(res.created).toBe(4);

		const rows = await futureScheduled(club.clubId);
		expect(rows.length).toBe(4);
		const dates = rows.map(localDate);
		expect(dates[0]).toBe("2026-06-04"); // first Thursday on/after Jun 1
		expect(dates.every((d) => weekdayOf(d) === 4)).toBe(true);
	});

	it("copies club default minutes, rule location, blank theme/WOD, and generates slots", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);
		await ensureScheduleToppedUp(club.clubId, NOW);

		const [m] = await testDb
			.select()
			.from(meetings)
			.where(eq(meetings.clubId, club.clubId))
			.limit(1);
		expect(m.location).toBe("Main Hall");
		expect(m.lengthMinutes).toBe(90); // club default
		expect(m.theme).toBeNull();
		expect(m.wordOfTheDay).toBeNull();
		expect(m.status).toBe("scheduled");

		const slots = await testDb
			.select({ id: roleSlots.id })
			.from(roleSlots)
			.where(eq(roleSlots.meetingId, m.id));
		expect(slots.length).toBeGreaterThan(0); // Timer role from the club template
	});

	it("generates no slots for a disabled role on auto-created meetings (#368)", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);
		// Disable the club's only seeded role definition ("Timer") before the
		// top-up reads the template — proves the #190 auto-create path (which
		// selects the FULL role_definitions row into `generateSlotRows`) actually
		// honors `enabled`, not just the manual "New meeting" button.
		await testDb
			.update(roleDefinitions)
			.set({ enabled: false })
			.where(eq(roleDefinitions.id, club.roleDefinitionId));

		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(res.created).toBe(4);

		const created = await testDb
			.select({ id: meetings.id })
			.from(meetings)
			.where(eq(meetings.clubId, club.clubId));
		expect(created.length).toBe(4);
		for (const m of created) {
			const slots = await testDb
				.select({ id: roleSlots.id })
				.from(roleSlots)
				.where(eq(roleSlots.meetingId, m.id));
			expect(slots.length).toBe(0);
		}
	});

	it("is idempotent — a second run creates nothing", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);
		await ensureScheduleToppedUp(club.clubId, NOW);
		const second = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(second.created).toBe(0);
		expect((await futureScheduled(club.clubId)).length).toBe(4);
	});

	it("skips a date already occupied by an existing meeting (no duplicate)", async () => {
		await clearMeetings(club.clubId);
		// A manual scheduled meeting on the first rule Thursday.
		await testDb.insert(meetings).values({
			clubId: club.clubId,
			scheduledAt: zonedWallTimeToUtc("2026-06-04T19:00", TZ),
			status: "scheduled",
		});
		await seedWeeklyRule(club.clubId);

		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		// Already 1 future scheduled → only 3 more created to reach 4.
		expect(res.created).toBe(3);
		const onJun4 = (await futureScheduled(club.clubId)).filter(
			(d) => localDate(d) === "2026-06-04",
		);
		expect(onJun4.length).toBe(1); // not duplicated
		expect((await futureScheduled(club.clubId)).length).toBe(4);
	});

	it("cancellation: a cancelled meeting keeps its date but doesn't count toward keep_ahead", async () => {
		await clearMeetings(club.clubId);
		// Cancel the first rule Thursday.
		await testDb.insert(meetings).values({
			clubId: club.clubId,
			scheduledAt: zonedWallTimeToUtc("2026-06-04T18:45", TZ),
			status: "cancelled",
		});
		await seedWeeklyRule(club.clubId);

		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(res.created).toBe(4); // cancelled one doesn't count → 4 new

		const dates = (await futureScheduled(club.clubId)).map(localDate);
		expect(dates).not.toContain("2026-06-04"); // cancelled date not resurrected
		expect(dates[0]).toBe("2026-06-11"); // rolled forward past the cancelled one

		// The cancelled meeting still exists on its date.
		const cancelled = await testDb
			.select()
			.from(meetings)
			.where(
				and(eq(meetings.clubId, club.clubId), eq(meetings.status, "cancelled")),
			);
		expect(cancelled.length).toBe(1);
		expect(localDate(cancelled[0].scheduledAt)).toBe("2026-06-04");
	});

	it("is a no-op when the rule is disabled", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId, { enabled: false });
		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(res.created).toBe(0);
		expect((await futureScheduled(club.clubId)).length).toBe(0);
	});

	it("is a no-op when the club has no rule", async () => {
		await clearMeetings(club.clubId);
		const res = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(res.created).toBe(0);
	});

	it("two concurrent top-ups create each occurrence exactly once", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);

		await Promise.all([
			ensureScheduleToppedUp(club.clubId, NOW),
			ensureScheduleToppedUp(club.clubId, NOW),
		]);

		// Deterministic occurrences + the unique (club_id, scheduled_at) index ⇒
		// the race resolves to exactly keep_ahead, never double-created.
		const rows = await futureScheduled(club.clubId);
		expect(rows.length).toBe(4);
		const dates = rows.map(localDate);
		expect(new Set(dates).size).toBe(4);
	});

	it("falls back to the club default location when the rule has none (#1086)", async () => {
		await clearMeetings(club.clubId);
		const room4 = await resolveVenueWrite(
			testDb,
			club.clubId,
			"Room 4",
			"officer",
		);
		await testDb
			.update(clubs)
			.set({
				defaultLocation: room4.location,
				defaultVenueId: room4.venueId,
				defaultRoom: room4.room,
			})
			.where(eq(clubs.id, club.clubId));
		await seedWeeklyRule(club.clubId, { location: null });
		await ensureScheduleToppedUp(club.clubId, NOW);
		const rows = await testDb
			.select({ location: meetings.location })
			.from(meetings)
			.where(eq(meetings.clubId, club.clubId));
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((r) => r.location === "Room 4")).toBe(true);
	});
});

// #1855: a rule edit reconciles the meetings the top-up made PAST the first
// window, through the real save path.
describe.skipIf(!hasTestDb)("rule edit after a long break (#1855)", () => {
	let club: SeededClub;

	beforeEach(async () => {
		club = await seedClub();
	});
	afterEach(async () => {
		await cleanup(club.clubId, [club.adminUserId, club.memberUserId]);
	});

	// protects=after 52 cancelled dates the top-up creates its meetings past the
	// first window, and a weekday change removes those pristine old-pattern
	// meetings and tops up on the new pattern; fails_when=the old-date set reads
	// one window, so the meetings stay on Thursdays, still count toward
	// keep_ahead, and no Tuesday is created; no_claim=the meetings are pristine
	// (no slot claimed), so the touched-meeting keep rule is not exercised here.
	it("a weekday change replaces pristine meetings created past the first window", async () => {
		await clearMeetings(club.clubId);
		await seedWeeklyRule(club.clubId);
		// 52 cancelled Thursdays from 2026-06-04: a whole window of taken dates.
		const values = Array.from({ length: 52 }, (_, i) => {
			const ymd = new Date(Date.UTC(2026, 5, 4 + i * 7))
				.toISOString()
				.slice(0, 10);
			return {
				clubId: club.clubId,
				scheduledAt: zonedWallTimeToUtc(`${ymd}T18:45`, TZ),
				slotDate: ymd,
				status: "cancelled" as const,
			};
		});
		await testDb.insert(meetings).values(values);

		const topUp = await ensureScheduleToppedUp(club.clubId, NOW);
		expect(topUp.created).toBe(4);
		expect((await futureScheduled(club.clubId)).map(localDate)).toEqual([
			"2027-06-03",
			"2027-06-10",
			"2027-06-17",
			"2027-06-24",
		]);

		await saveRecurrenceRule(
			club.clubId,
			{
				mode: "interval",
				weekday: 2, // Tuesday
				intervalWeeks: 1,
				anchorDate: "2026-01-01",
				ordinals: null,
				timeOfDay: "18:45",
				location: "Main Hall",
				keepAhead: 4,
				enabled: true,
			},
			NOW,
		);

		const after = (await futureScheduled(club.clubId)).map(localDate);
		expect(after).toHaveLength(4);
		expect(after.every((d) => weekdayOf(d) === 2)).toBe(true);
		const cancelled = await testDb
			.select({ id: meetings.id })
			.from(meetings)
			.where(
				and(eq(meetings.clubId, club.clubId), eq(meetings.status, "cancelled")),
			);
		expect(cancelled).toHaveLength(52);
	});
});

// #1855: `planTopUpInstants` pages past a window that cancelled dates fill.
// Pure: no database, so these run in every environment.
describe("planTopUpInstants paging (#1855)", () => {
	const rule = {
		mode: "interval" as const,
		weekday: 4,
		intervalWeeks: 1,
		anchorDate: "2026-01-01",
		ordinals: null,
		timeOfDay: "18:45",
		keepAhead: 2,
		enabled: true,
		location: null,
	};
	// Thursdays from 2026-06-04, n of them, each as a cancelled meeting.
	const cancelledThursdays = (n: number) =>
		Array.from({ length: n }, (_, i) => {
			const d = new Date(Date.UTC(2026, 5, 4 + i * 7));
			const ymd = d.toISOString().slice(0, 10);
			return {
				scheduledAt: zonedWallTimeToUtc(`${ymd}T18:45`, TZ),
				status: "cancelled",
				slotDate: ymd,
			};
		});

	// protects=a break that fills a whole 52-date window does not stop the top-up
	// for good; fails_when=one window is read and the result is [] (the bug this
	// guards: a club silent forever after a long range cancel);
	// no_claim=the pages are contiguous; a rule that skips dates is not exercised.
	it("takes `needed` instants from the next window when the first is fully taken", () => {
		const out = planTopUpInstants({
			rule,
			timezone: TZ,
			existing: cancelledThursdays(52),
			now: NOW,
		});
		expect(out.map(localDate)).toEqual(["2027-06-03", "2027-06-10"]);
	});

	// protects=the 5-window ceiling, pinned to ABSOLUTE numbers (5 windows of 52
	// = 260 dates), so changing the cap or the window size fails here instead of
	// moving this test's fixtures along with it; fails_when=the loop is
	// unbounded, or the cap is off by one (the 260th date missed, or a 261st
	// found); no_claim=none beyond protects.
	it("examines exactly 260 dates (5 windows of 52) and no more", () => {
		expect(TOP_UP_MAX_WINDOWS).toBe(5);
		const found = planTopUpInstants({
			rule,
			timezone: TZ,
			existing: cancelledThursdays(259),
			now: NOW,
		});
		// The 260th date is free and is the last one examined: one instant.
		expect(found.map(localDate)).toEqual(["2031-05-22"]);
		const none = planTopUpInstants({
			rule,
			timezone: TZ,
			existing: cancelledThursdays(260),
			now: NOW,
		});
		expect(none).toEqual([]);
	});
});
