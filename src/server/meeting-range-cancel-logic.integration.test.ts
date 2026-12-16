/**
 * DB-backed tests for the range cancel (#1855): `planRangeCancel` and
 * `applyRangeCancel` against the test database, with an injected `now` so every
 * date is fixed. The apply hands that `now` to `cancelMeetingIn`, and the test's
 * restore takes it too, so no check in this suite reads the real clock and the
 * fixed January-March 2027 dates keep working after they are in the past.
 *
 * Each test states its card: protects / fails_when / no_claim.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	clubMeetingRecurrence,
	clubs,
	meetings,
	roleSlots,
} from "#/db/schema";
import { zonedWallTimeToUtc } from "#/lib/datetime";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	waitForLockWait,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const {
	applyRangeCancel,
	planRangeCancel,
	rangePlanHash,
	RANGE_BAD_DATE_MESSAGE,
	RANGE_END_BEFORE_START_MESSAGE,
	RANGE_START_PAST_MESSAGE,
	RANGE_TOO_LONG_MESSAGE,
	RANGE_TOO_MANY_DATES_MESSAGE,
} = await import("./meeting-range-cancel-logic");
const { ensureScheduleToppedUp } = await import("./schedule-topup-logic");
const { applyRestoreMeeting } = await import("./meetings-logic");

const TZ = "America/Chicago";
const NOW = new Date("2027-01-10T18:00:00Z"); // Sunday noon Chicago

const at = (date: string, time = "18:45") =>
	zonedWallTimeToUtc(`${date}T${time}`, TZ);

describe.skipIf(!hasTestDb)("range cancel (#1855)", () => {
	let seed: SeededClub;
	let userId: string;

	beforeEach(async () => {
		seed = await seedClub();
		userId = seed.adminUserId;
		await testDb.delete(meetings).where(eq(meetings.clubId, seed.clubId));
		await testDb
			.update(clubs)
			.set({ timezone: TZ })
			.where(eq(clubs.id, seed.clubId));
	});
	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	async function seedRule(
		overrides: Partial<typeof clubMeetingRecurrence.$inferInsert> = {},
	) {
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: seed.clubId,
			mode: "interval",
			weekday: 4,
			intervalWeeks: 1,
			anchorDate: "2026-01-01",
			timeOfDay: "18:45",
			keepAhead: 4,
			enabled: true,
			...overrides,
		});
	}

	const range = (startDate: string, endDate: string) => ({
		clubId: seed.clubId,
		startDate,
		endDate,
	});

	async function preview(startDate: string, endDate: string, now = NOW) {
		const plan = await planRangeCancel(testDb, range(startDate, endDate), now);
		return { plan, hash: rangePlanHash(seed.clubId, userId, plan) };
	}

	async function apply(
		startDate: string,
		endDate: string,
		hash: string,
		now = NOW,
	) {
		return applyRangeCancel(
			{
				...range(startDate, endDate),
				planHash: hash,
				userId,
				actorMemberId: seed.adminMemberId,
			},
			now,
		);
	}

	async function allMeetings() {
		return testDb
			.select({
				id: meetings.id,
				scheduledAt: meetings.scheduledAt,
				status: meetings.status,
			})
			.from(meetings)
			.where(eq(meetings.clubId, seed.clubId))
			.orderBy(meetings.scheduledAt);
	}

	async function insertMeeting(
		date: string,
		status: "scheduled" | "cancelled" | "completed" = "scheduled",
		time = "18:45",
	) {
		const [row] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: at(date, time),
				slotDate: date,
				status,
			})
			.returning({ id: meetings.id });
		if (!row) throw new Error("insert failed");
		return row.id;
	}

	const dates = (rows: { date: string }[]) => rows.map((r) => r.date);

	/** A second connection: runs `work` in a transaction and holds it open until
	 *  `release()`, which commits. `pid` is its backend, for `waitForLockWait`. */
	async function holdTx(
		work: (
			tx: Parameters<Parameters<typeof testDb.transaction>[0]>[0],
		) => Promise<void>,
	) {
		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let pid = 0;
		const ready = new Promise<void>((resolve, reject) => {
			testDb
				.transaction(async (tx) => {
					const res = await tx.execute(sql`select pg_backend_pid() as pid`);
					pid = Number((res.rows[0] as { pid: number }).pid);
					await work(tx);
					resolve();
					await gate;
				})
				.catch(reject);
		});
		await ready;
		return { pid, release };
	}

	// The weekly fixture of AC 1: four meetings the top-up made on Jan 14-Feb 4.
	async function januaryFixture() {
		await seedRule();
		const res = await ensureScheduleToppedUp(seed.clubId, NOW);
		expect(res.created).toBe(4);
	}

	// protects=Ramadan: every rule date in the range becomes a cancelled meeting,
	// and the top-up then fills in AFTER the range, never inside it;
	// fails_when=placeholders are inserted `scheduled` (the club would see live
	// meetings), or the top-up regenerates a range date;
	// no_claim=the 4 future meetings after the range come from the shared top-up
	// planner, not from the range code.
	it("AC1: creates cancelled placeholders and the top-up skips them", async () => {
		await januaryFixture();
		const { plan, hash } = await preview("2027-02-08", "2027-03-08");
		expect(dates(plan.toCreate)).toEqual([
			"2027-02-11",
			"2027-02-18",
			"2027-02-25",
			"2027-03-04",
		]);
		expect(plan.toCancel).toEqual([]);
		expect(plan.noRule).toBe(false);

		const res = await apply("2027-02-08", "2027-03-08", hash);
		expect(res).toMatchObject({ ok: true, created: 4, cancelled: 0 });
		const cancelled = (await allMeetings()).filter(
			(m) => m.status === "cancelled",
		);
		expect(cancelled).toHaveLength(4);

		const later = new Date("2027-02-05T18:00:00Z");
		const topUp = await ensureScheduleToppedUp(seed.clubId, later);
		expect(topUp.created).toBe(4);
		const futureScheduled = (await allMeetings())
			.filter(
				(m) =>
					m.status === "scheduled" && m.scheduledAt.getTime() > later.getTime(),
			)
			.map((m) => m.scheduledAt.toISOString());
		expect(futureScheduled).toEqual(
			["2027-03-11", "2027-03-18", "2027-03-25", "2027-04-01"].map((d) =>
				at(d).toISOString(),
			),
		);
	});

	// protects=an existing meeting on a range date is cancelled, not duplicated;
	// fails_when=toCreate also lists Feb 18 (a second meeting on a taken date), or
	// toCancel misses the hand-made meeting; no_claim=none beyond protects.
	it("AC1a: a hand-made meeting in the range is cancelled, its date not re-created", async () => {
		await januaryFixture();
		const handMade = await insertMeeting("2027-02-18");
		const { plan } = await preview("2027-02-08", "2027-03-08");
		expect(dates(plan.toCreate)).toEqual([
			"2027-02-11",
			"2027-02-25",
			"2027-03-04",
		]);
		expect(plan.toCancel.map((m) => [m.meetingId, m.date])).toEqual([
			[handMade, "2027-02-18"],
		]);
	});

	// protects=a long break does not starve the schedule: 52 cancelled rule dates
	// fill the whole first top-up window and the top-up must page past them;
	// fails_when=the top-up reads one window of 52 and creates 0 meetings forever
	// after the break; no_claim=none beyond protects.
	it("AC1b: after a range covering 52 rule dates the top-up still creates 4", async () => {
		await seedRule();
		const { plan, hash } = await preview("2027-01-11", "2028-01-06");
		expect(plan.toCreate).toHaveLength(52);
		const res = await apply("2027-01-11", "2028-01-06", hash);
		expect(res).toMatchObject({ ok: true, created: 52 });
		const topUp = await ensureScheduleToppedUp(seed.clubId, NOW);
		expect(topUp.created).toBe(4);
		const scheduled = (await allMeetings()).filter(
			(m) => m.status === "scheduled",
		);
		expect(scheduled.map((m) => m.scheduledAt.toISOString())).toEqual(
			["2028-01-13", "2028-01-20", "2028-01-27", "2028-02-03"].map((d) =>
				at(d).toISOString(),
			),
		);
	});

	// protects=cancelling keeps every role slot and its holder, the notice names
	// the holders, and restore returns the meeting with the same holders;
	// fails_when=the cancel clears a slot, the notice is missing or restore loses
	// a holder; no_claim=the holder is a member, not a guest.
	it("AC2: a meeting with claimed slots keeps them, notices, and restores", async () => {
		await januaryFixture();
		const [meeting] = await testDb
			.select({ id: meetings.id })
			.from(meetings)
			.where(
				and(
					eq(meetings.clubId, seed.clubId),
					eq(meetings.scheduledAt, at("2027-01-28")),
				),
			);
		if (!meeting) throw new Error("fixture meeting missing");
		const slots = await testDb
			.select({ id: roleSlots.id })
			.from(roleSlots)
			.where(eq(roleSlots.meetingId, meeting.id));
		expect(slots.length).toBeGreaterThan(0);
		await testDb
			.update(roleSlots)
			.set({
				assignedMemberId: seed.memberId,
				status: "claimed",
				claimedAt: NOW,
			})
			.where(eq(roleSlots.id, slots[0]?.id ?? ""));

		const { plan, hash } = await preview("2027-01-28", "2027-01-28");
		expect(plan.toCancel).toHaveLength(1);
		expect(plan.toCancel[0]?.holders).toEqual([
			{ roleName: "Timer", name: "Member User" },
		]);
		const res = await apply("2027-01-28", "2027-01-28", hash);
		if (!res.ok) throw new Error("stale");
		expect(res.cancelled).toBe(1);
		expect(res.notices).toHaveLength(1);
		expect(res.notices[0]?.text).toContain("Timer: Member User");

		const after = await testDb
			.select({
				assignedMemberId: roleSlots.assignedMemberId,
				status: roleSlots.status,
			})
			.from(roleSlots)
			.where(eq(roleSlots.meetingId, meeting.id));
		expect(after).toHaveLength(slots.length);
		expect(
			after.filter((s) => s.assignedMemberId === seed.memberId),
		).toHaveLength(1);

		await applyRestoreMeeting({
			meetingId: meeting.id,
			actorMemberId: seed.adminMemberId,
			now: NOW,
		});
		const [restored] = await testDb
			.select({ status: meetings.status })
			.from(meetings)
			.where(eq(meetings.id, meeting.id));
		expect(restored?.status).toBe("scheduled");
		const held = await testDb
			.select({ id: roleSlots.id })
			.from(roleSlots)
			.where(
				and(
					eq(roleSlots.meetingId, meeting.id),
					eq(roleSlots.assignedMemberId, seed.memberId),
				),
			);
		expect(held).toHaveLength(1);
	});

	// protects=completed, started and already-cancelled meetings are left alone
	// and shown with ONE reason, in the single cancel's own refusal order;
	// fails_when=the status changes, or precedence flips (a cancelled meeting that
	// has started reads already_cancelled; a completed one reads started);
	// no_claim=`started` is decided by the injected clock here.
	it("AC3: skipped meetings keep their status and one reason, by precedence", async () => {
		const now = new Date("2027-02-12T15:00:00Z");
		const completed = await insertMeeting("2027-02-18", "completed");
		const alreadyCancelled = await insertMeeting("2027-02-25", "cancelled");
		const startedScheduled = await insertMeeting(
			"2027-02-12",
			"scheduled",
			"08:00",
		);
		const startedCancelled = await insertMeeting(
			"2027-02-12",
			"cancelled",
			"07:00",
		);
		const startedCompleted = await insertMeeting(
			"2027-02-12",
			"completed",
			"06:00",
		);
		const live = await insertMeeting("2027-02-26");

		const { plan, hash } = await preview("2027-02-12", "2027-02-26", now);
		const reasons = Object.fromEntries(
			plan.skipped.map((s) => [s.meetingId, s.reason]),
		);
		expect(reasons).toEqual({
			[completed]: "completed",
			[alreadyCancelled]: "already_cancelled",
			[startedScheduled]: "started",
			[startedCancelled]: "started",
			[startedCompleted]: "completed",
		});
		// Oldest first.
		expect(plan.skipped.map((s) => s.scheduledAt)).toEqual(
			[...plan.skipped.map((s) => s.scheduledAt)].sort(),
		);
		expect(plan.toCancel.map((m) => m.meetingId)).toEqual([live]);

		await apply("2027-02-12", "2027-02-26", hash, now);
		const byId = new Map((await allMeetings()).map((m) => [m.id, m.status]));
		expect(byId.get(completed)).toBe("completed");
		expect(byId.get(alreadyCancelled)).toBe("cancelled");
		expect(byId.get(startedScheduled)).toBe("scheduled");
		expect(byId.get(startedCancelled)).toBe("cancelled");
		expect(byId.get(startedCompleted)).toBe("completed");
		expect(byId.get(live)).toBe("cancelled");
	});

	// protects=same-day meetings list in time order, then id;
	// fails_when=the list is in database order; no_claim=two meetings cannot share
	// an instant (unique index), so the id tie-break is never reached here.
	it("lists toCancel by instant", async () => {
		const late = await insertMeeting("2027-02-11", "scheduled", "20:00");
		const early = await insertMeeting("2027-02-11", "scheduled", "08:00");
		const { plan } = await preview("2027-02-11", "2027-02-11");
		expect(plan.toCancel.map((m) => m.meetingId)).toEqual([early, late]);
	});

	// protects=a re-run writes nothing; fails_when=a second apply creates or
	// cancels again, or the log gains rows; no_claim=none beyond protects.
	it("AC4: running the same range twice changes 0 rows the second time", async () => {
		await januaryFixture();
		await insertMeeting("2027-02-18");
		const first = await preview("2027-02-08", "2027-03-08");
		await apply("2027-02-08", "2027-03-08", first.hash);
		const before = await allMeetings();
		const [{ n: logsBefore } = { n: 0 }] = await testDb
			.select({ n: sql<number>`count(*)::int` })
			.from(activityLog)
			.where(eq(activityLog.clubId, seed.clubId));

		const second = await preview("2027-02-08", "2027-03-08");
		expect(second.plan.toCreate).toEqual([]);
		expect(second.plan.toCancel).toEqual([]);
		const res = await apply("2027-02-08", "2027-03-08", second.hash);
		expect(res).toMatchObject({ ok: true, created: 0, cancelled: 0 });
		expect(await allMeetings()).toEqual(before);
		const [{ n: logsAfter } = { n: -1 }] = await testDb
			.select({ n: sql<number>`count(*)::int` })
			.from(activityLog)
			.where(eq(activityLog.clubId, seed.clubId));
		expect(logsAfter).toBe(logsBefore);
	});

	// protects=a one-day range blocks a single week; fails_when=it creates 0 or
	// more than 1; no_claim=none beyond protects.
	it("AC5: a one-day range on a rule date creates exactly one cancelled meeting", async () => {
		await seedRule();
		const { plan, hash } = await preview("2027-03-04", "2027-03-04");
		expect(dates(plan.toCreate)).toEqual(["2027-03-04"]);
		await apply("2027-03-04", "2027-03-04", hash);
		const rows = await allMeetings();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.status).toBe("cancelled");
	});

	// protects=a club with no usable rule still cancels what exists, and says so;
	// fails_when=no rule throws, or toCreate is non-empty, or noRule is false;
	// no_claim=none beyond protects.
	it("AC6: no rule, or a disabled one, creates nothing and still cancels", async () => {
		const live = await insertMeeting("2027-02-11");
		const noRule = await preview("2027-02-08", "2027-02-20");
		expect(noRule.plan).toMatchObject({ noRule: true, toCreate: [] });
		expect(noRule.plan.toCancel.map((m) => m.meetingId)).toEqual([live]);

		await seedRule({ enabled: false });
		const disabled = await preview("2027-02-08", "2027-02-20");
		expect(disabled.plan).toMatchObject({ noRule: true, toCreate: [] });
		await apply("2027-02-08", "2027-02-20", disabled.hash);
		const rows = await allMeetings();
		expect(rows).toHaveLength(1);
		expect(rows[0]?.status).toBe("cancelled");
	});

	// protects=a refused range writes 0 rows; fails_when=any of the six inputs is
	// accepted, or a row appears; no_claim=refusal text is covered in the unit file.
	it("AC7: refuses bad ranges and writes nothing", async () => {
		await seedRule();
		const cases: [string, string, string][] = [
			["2027-02-30", "2027-03-08", RANGE_BAD_DATE_MESSAGE],
			["2027-2-8", "2027-03-08", RANGE_BAD_DATE_MESSAGE],
			["2027-01-09", "2027-01-20", RANGE_START_PAST_MESSAGE],
			["2027-02-10", "2027-02-09", RANGE_END_BEFORE_START_MESSAGE],
			["2027-01-10", "2028-01-11", RANGE_TOO_LONG_MESSAGE],
			// 53 Thursdays in 366 days: one more than the 52 cap.
			["2027-01-14", "2028-01-13", RANGE_TOO_MANY_DATES_MESSAGE],
		];
		for (const [start, end, message] of cases) {
			await expect(preview(start, end)).rejects.toThrow(message);
			await expect(apply(start, end, "x")).rejects.toThrow(message);
		}
		expect(await allMeetings()).toEqual([]);
	});

	// protects=a meeting created in the range between preview and apply makes the
	// apply stale and writes nothing; fails_when=the apply writes against the old
	// plan; no_claim=the "created" meeting is at a different instant than the rule's.
	it("AC8: a meeting created after the preview is PLAN_STALE and writes nothing", async () => {
		await januaryFixture();
		const { hash } = await preview("2027-02-08", "2027-03-08");
		await insertMeeting("2027-02-11", "scheduled", "19:30");
		const before = await allMeetings();
		const res = await apply("2027-02-08", "2027-03-08", hash);
		if (res.ok) throw new Error("expected stale");
		expect(res.stale).toBe(true);
		expect(dates(res.plan.toCreate)).toEqual([
			"2027-02-18",
			"2027-02-25",
			"2027-03-04",
		]);
		expect(res.plan.toCancel).toHaveLength(1);
		expect(res.planHash).toBe(rangePlanHash(seed.clubId, userId, res.plan));
		expect(await allMeetings()).toEqual(before);
	});

	// protects=a meeting cancelled by someone else after the preview is stale;
	// fails_when=the apply proceeds on the old plan; no_claim=none beyond protects.
	it("AC8: a meeting cancelled after the preview is PLAN_STALE", async () => {
		await januaryFixture();
		const handMade = await insertMeeting("2027-02-18");
		const { hash } = await preview("2027-02-08", "2027-03-08");
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, handMade));
		const res = await apply("2027-02-08", "2027-03-08", hash);
		expect(res.ok).toBe(false);
		const created = (await allMeetings()).filter(
			(m) => m.status === "cancelled",
		);
		expect(created).toHaveLength(1);
	});

	// protects=a conflict that appears AFTER the in-transaction re-plan (a
	// concurrent top-up taking a toCreate instant) rolls everything back as
	// PLAN_STALE; fails_when=the null from ON CONFLICT is ignored and the apply
	// commits a partial range, or throws; no_claim=the second connection is a
	// held, uncommitted insert, standing in for a concurrent top-up.
	it("AC8: a conflict after the re-plan rolls back and is PLAN_STALE", async () => {
		await januaryFixture();
		const { plan, hash } = await preview("2027-02-08", "2027-03-08");
		const firstInstant = new Date(plan.toCreate[0]?.scheduledAt ?? "");

		let release: () => void = () => {};
		const gate = new Promise<void>((r) => {
			release = r;
		});
		let blockerPid = 0;
		const inserted = new Promise<void>((resolveInserted) => {
			void testDb.transaction(async (tx) => {
				const pid = await tx.execute(sql`select pg_backend_pid() as pid`);
				blockerPid = Number((pid.rows[0] as { pid: number }).pid);
				await tx.insert(meetings).values({
					clubId: seed.clubId,
					scheduledAt: firstInstant,
					status: "scheduled",
				});
				resolveInserted();
				await gate;
			});
		});
		await inserted;

		const before = (await allMeetings()).length;
		const pending = apply("2027-02-08", "2027-03-08", hash);
		await waitForLockWait("insert into", blockerPid);
		release();
		const res = await pending;
		if (res.ok) throw new Error("expected stale");
		expect(res.stale).toBe(true);
		// Only the concurrent meeting committed; no placeholder survived.
		const rows = await allMeetings();
		expect(rows).toHaveLength(before + 1);
		expect(rows.filter((m) => m.status === "cancelled")).toHaveLength(0);
		expect(dates(res.plan.toCreate)).not.toContain("2027-02-11");
	});

	// protects=a meeting created on a range date at ANOTHER instant after the
	// apply's first re-plan (no ON CONFLICT catches it) is found by the final
	// re-plan, and the apply answers PLAN_STALE and writes nothing;
	// fails_when=the final re-plan is dropped or its condition never fires, and
	// the apply commits with a live meeting left inside the range;
	// no_claim=the concurrent insert is a committed write made while the apply
	// waits on a held row lock, standing in for a person creating a meeting.
	it("AC8: a meeting created at another instant mid-apply is caught by the final re-plan", async () => {
		await januaryFixture();
		const handMade = await insertMeeting("2027-02-18");
		const { hash } = await preview("2027-02-08", "2027-03-08");
		// Hold the hand-made meeting's row so the apply blocks AFTER its re-plan
		// and its placeholder inserts, at the cancel's lock.
		const held = await holdTx(async (tx) => {
			await tx.execute(
				sql`select id from meetings where id = ${handMade} for update`,
			);
		});
		const before = await allMeetings();
		const pending = apply("2027-02-08", "2027-03-08", hash);
		await waitForLockWait("no key update", held.pid);
		const concurrent = await insertMeeting("2027-02-11", "scheduled", "19:30");
		held.release();
		const res = await pending;
		if (res.ok) throw new Error("expected stale");
		expect(res.stale).toBe(true);
		expect(res.plan.toCancel.map((m) => m.meetingId)).toContain(concurrent);
		// Rolled back: no placeholder, and the hand-made meeting is not cancelled.
		const rows = await allMeetings();
		expect(rows).toHaveLength(before.length + 1);
		expect(rows.filter((m) => m.status === "cancelled")).toHaveLength(0);
	});

	// protects=a meeting moved to another date INSIDE the range between the
	// apply's re-plan and its lock is PLAN_STALE (the notice would carry the
	// planned date), and nothing is written; fails_when=the locked row's instant
	// is not compared with the planned one, so the move is cancelled with a notice
	// for the old date; no_claim=the move is a committed update made while the
	// apply waits on the row lock.
	it("a meeting moved inside the range before its lock is PLAN_STALE", async () => {
		await januaryFixture();
		const handMade = await insertMeeting("2027-02-18");
		const { hash } = await preview("2027-02-08", "2027-03-08");
		const held = await holdTx(async (tx) => {
			await tx
				.update(meetings)
				.set({ scheduledAt: at("2027-02-19") })
				.where(eq(meetings.id, handMade));
		});
		const pending = apply("2027-02-08", "2027-03-08", hash);
		await waitForLockWait("no key update", held.pid);
		held.release();
		const res = await pending;
		if (res.ok) throw new Error("expected stale");
		expect(res.stale).toBe(true);
		expect(res.plan.toCancel.map((m) => [m.meetingId, m.date])).toEqual([
			[handMade, "2027-02-19"],
		]);
		const rows = await allMeetings();
		expect(rows.filter((m) => m.status === "cancelled")).toHaveLength(0);
		expect(rows.find((m) => m.id === handMade)?.scheduledAt).toEqual(
			at("2027-02-19"),
		);
	});

	// protects=every placeholder is attributed in the activity log as a range
	// cancel; fails_when=`via` is missing from the placeholders or the cancels;
	// no_claim=none beyond protects.
	it("logs one meeting_edit per placeholder and per cancel, tagged via range", async () => {
		await seedRule();
		const handMade = await insertMeeting("2027-02-18");
		const { hash } = await preview("2027-02-15", "2027-02-25");
		await apply("2027-02-15", "2027-02-25", hash);
		const logs = await testDb
			.select({ detail: activityLog.detail, targetId: activityLog.targetId })
			.from(activityLog)
			.where(
				and(
					eq(activityLog.clubId, seed.clubId),
					eq(activityLog.action, "meeting_edit"),
				),
			);
		// Feb 25 placeholder + the hand-made Feb 18 cancel.
		expect(logs).toHaveLength(2);
		for (const l of logs) {
			expect(l.detail).toEqual({ change: "cancel", via: "range" });
		}
		expect(logs.map((l) => l.targetId)).toContain(handMade);
	});
});
