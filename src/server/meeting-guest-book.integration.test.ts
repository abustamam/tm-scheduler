/**
 * DB-backed tests for the per-meeting guest book (#1690): `captureMeetingGuestVisit`
 * (the write) and `loadMeetingGuestBook` (the public payload).
 *
 * `#/db` is mocked to the TEST_DATABASE_URL client; the suite skips when it is
 * unset (a bootstrapped worktree has one).
 */
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clubs, guests, meetingAttendance, meetings } from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { captureMeetingGuestVisit, GuestBookClosedError, loadMeetingGuestBook } =
	await import("#/server/guest-pipeline-logic");

const MIN = 60 * 1000;
const NOW = new Date("2026-09-10T18:00:00Z");
const at = (offsetMin: number) => new Date(NOW.getTime() + offsetMin * MIN);

async function seedMeeting(
	clubId: string,
	startOffsetMin: number,
	opts: {
		status?: "scheduled" | "completed" | "cancelled";
		lengthMinutes?: number;
		joinUrl?: string | null;
	} = {},
): Promise<string> {
	const [m] = await testDb
		.insert(meetings)
		.values({
			clubId,
			scheduledAt: at(startOffsetMin),
			lengthMinutes: opts.lengthMinutes ?? 60,
			status: opts.status ?? "scheduled",
			joinUrl: opts.joinUrl ?? null,
		})
		.returning({ id: meetings.id });
	if (!m) throw new Error("seed meeting failed");
	return m.id;
}

const attendanceFor = (meetingId: string) =>
	testDb
		.select()
		.from(meetingAttendance)
		.where(eq(meetingAttendance.meetingId, meetingId));

const guestsOf = (clubId: string) =>
	testDb.select().from(guests).where(eq(guests.clubId, clubId));

describe.skipIf(!hasTestDb)("per-meeting guest book (#1690)", () => {
	let seed: SeededClub;
	let other: SeededClub;

	beforeEach(async () => {
		seed = await seedClub();
		other = await seedClub();
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
	});

	describe("captureMeetingGuestVisit", () => {
		it("writes one present, online row for the meeting; a repeat by the same email adds no row and no guest", async () => {
			// protects=AC1: exactly (M, guest, present, online), and idempotent on email
			// fails_when=mode is NULL or in_person, status is not present, a second submit adds a row or a guest
			// no_claim=email dedup only (name+phone dedup is resolveOrCreateBookGuest's own suite); `now` is injected, not the wall clock
			const m = await seedMeeting(seed.clubId, -10);
			const input = {
				clubId: seed.clubId,
				meetingId: m,
				name: "Lovelace, Ada",
				email: "ada@guest.example",
			};
			const first = await captureMeetingGuestVisit(input, NOW);
			expect(first.created).toBe(true);
			const rows = await attendanceFor(m);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({
				meetingId: m,
				guestId: first.guestId,
				status: "present",
				mode: "online",
			});

			const second = await captureMeetingGuestVisit(
				{ ...input, name: "Ada Lovelace" },
				NOW,
			);
			expect(second.guestId).toBe(first.guestId);
			expect(second.created).toBe(false);
			expect(await attendanceFor(m)).toHaveLength(1);
			expect(await guestsOf(seed.clubId)).toHaveLength(1);
		});

		it("records against the meeting the link names on a double-header day", async () => {
			// protects=AC2: M2's link records at M2 and never at M1, both open
			// fails_when=the write guesses the meeting (resolveCurrentMeeting) and lands on M1
			// no_claim=both meetings are in the window; a day with M1 ended is the phase tests' job
			const m1 = await seedMeeting(seed.clubId, -30);
			const m2 = await seedMeeting(seed.clubId, 60);
			await captureMeetingGuestVisit(
				{
					clubId: seed.clubId,
					meetingId: m2,
					name: "Hopper, Grace",
					email: "grace@guest.example",
				},
				NOW,
			);
			expect(await attendanceFor(m1)).toHaveLength(0);
			expect(await attendanceFor(m2)).toHaveLength(1);
		});

		it.each([
			["before start - 90 min", { start: 91, status: "scheduled" }, "early"],
			[
				"after end + 60 min",
				{ start: -(60 + 61), status: "scheduled" },
				"ended",
			],
			["cancelled", { start: -10, status: "cancelled" }, "cancelled"],
		] as const)("writes nothing %s and says why", async (_label, c, phase) => {
			// protects=AC3: no guests row, no attendance row, and a typed refusal carrying the phase and its copy
			// fails_when=the phase check is dropped or reordered after the insert; or copy for a phase is wrong
			// no_claim=boundaries to the millisecond are the pure-function tests'; this proves the write honours the function
			const m = await seedMeeting(seed.clubId, c.start, {
				status: c.status,
				lengthMinutes: 60,
			});
			const err = await captureMeetingGuestVisit(
				{
					clubId: seed.clubId,
					meetingId: m,
					name: "Early, Eve",
					email: "eve@guest.example",
				},
				NOW,
			).then(
				() => null,
				(e: unknown) => e,
			);
			expect(err).toBeInstanceOf(GuestBookClosedError);
			const closed = err as InstanceType<typeof GuestBookClosedError>;
			expect(closed.phase).toBe(phase);
			if (phase === "early") {
				expect(closed.message).toMatch(
					/^Sign-in for this meeting opens at .+\.$/,
				);
			} else if (phase === "ended") {
				expect(closed.message).toBe("This meeting has ended.");
			} else {
				expect(closed.message).toBe("This meeting was cancelled.");
			}
			expect(await attendanceFor(m)).toHaveLength(0);
			expect(await guestsOf(seed.clubId)).toHaveLength(0);
		});

		it("answers 'Meeting not found.' for another club's meeting and writes nothing", async () => {
			// protects=AC4: a club-B meetingId under club A's clubId is indistinguishable from a missing one
			// fails_when=the meeting read drops its club_id filter, writing A's guest into B's meeting
			// no_claim=the url key resolution is loadMeetingGuestBook's (tested below)
			const mB = await seedMeeting(other.clubId, -10);
			await expect(
				captureMeetingGuestVisit(
					{ clubId: seed.clubId, meetingId: mB, name: "Cross, Carl" },
					NOW,
				),
			).rejects.toThrow("Meeting not found.");
			expect(await attendanceFor(mB)).toHaveLength(0);
			expect(await guestsOf(seed.clubId)).toHaveLength(0);
			expect(await guestsOf(other.clubId)).toHaveLength(0);
		});

		it("writes nothing for an archived club", async () => {
			// protects=AC5 (archived half): a taken-down club accretes no PII
			// fails_when=assertClubNotArchived is skipped or moved after the insert
			// no_claim=the demo-club half is the server fn's and is in guest-pipeline.transport.test.ts
			const m = await seedMeeting(seed.clubId, -10);
			await testDb
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, seed.clubId));
			await expect(
				captureMeetingGuestVisit(
					{ clubId: seed.clubId, meetingId: m, name: "Late, Lee" },
					NOW,
				),
			).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
			expect(await attendanceFor(m)).toHaveLength(0);
			expect(await guestsOf(seed.clubId)).toHaveLength(0);
		});

		it.each([
			["absent", "in_person"],
			["excused", null],
			["present", "in_person"],
		] as const)("leaves an officer's existing %s / %s row unchanged", async (status, mode) => {
			// protects=AC6: an officer's mark (any status, any mode) survives the guest signing in
			// fails_when=the insert upserts instead of doing nothing on conflict, flipping status or mode to present/online
			// no_claim=the officer's row is seeded by a first sign-in then edited, standing in for the roll's writer
			const m = await seedMeeting(seed.clubId, -10);
			const input = {
				clubId: seed.clubId,
				meetingId: m,
				name: "Officer, Marked",
				email: "marked@guest.example",
			};
			const first = await captureMeetingGuestVisit(input, NOW);
			await testDb
				.update(meetingAttendance)
				.set({ status, mode })
				.where(
					and(
						eq(meetingAttendance.meetingId, m),
						eq(meetingAttendance.guestId, first.guestId),
					),
				);
			await captureMeetingGuestVisit(input, NOW);
			const rows = await attendanceFor(m);
			expect(rows).toHaveLength(1);
			expect(rows[0]).toMatchObject({ status, mode });
		});

		it("still validates the name", async () => {
			// protects=same copy as the club guest book for a blank name, nothing written
			// fails_when=a blank name mints a nameless guest
			// no_claim=none beyond protects
			const m = await seedMeeting(seed.clubId, -10);
			await expect(
				captureMeetingGuestVisit(
					{ clubId: seed.clubId, meetingId: m, name: "   " },
					NOW,
				),
			).rejects.toThrow("Please enter your name.");
			expect(await guestsOf(seed.clubId)).toHaveLength(0);
		});
	});

	describe("loadMeetingGuestBook", () => {
		it("carries no join URL, key or value, for a meeting that has one", async () => {
			// protects=AC8: the public JSON holds no joinUrl key and no join URL value (#1443's rule)
			// fails_when=the select (or a spread of the row) starts returning meetings.joinUrl
			// no_claim=asserts this payload only; the agenda page's own payload is not read here
			const joinUrl = "https://zoom.example/j/931-secret-room";
			const m = await seedMeeting(seed.clubId, 5, { joinUrl });
			const payload = await loadMeetingGuestBook(seed.clubId, m);
			expect(payload).not.toBeNull();
			expect(payload?.urlKey).toBeTruthy();
			expect(payload).not.toHaveProperty("joinUrl");
			const json = JSON.stringify(payload);
			expect(json).not.toContain("joinUrl");
			expect(json).not.toContain("zoom.example");
			expect(payload).toMatchObject({
				meetingId: m,
				clubName: "Test Club",
				status: "scheduled",
				lengthMinutes: 60,
			});
		});

		it("answers null for another club's meeting and for an archived club", async () => {
			// protects=an unknown key, a cross-club key and an archived club all read as not found
			// fails_when=the read drops its club scope or the archive gate
			// no_claim=none beyond protects
			const mB = await seedMeeting(other.clubId, 5);
			expect(await loadMeetingGuestBook(seed.clubId, mB)).toBeNull();
			const mA = await seedMeeting(seed.clubId, 5);
			expect(await loadMeetingGuestBook(seed.clubId, mA)).not.toBeNull();
			await testDb
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, seed.clubId));
			expect(await loadMeetingGuestBook(seed.clubId, mA)).toBeNull();
		});
	});
});
