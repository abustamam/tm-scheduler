/**
 * DB-backed tests for the public guest RSVP write path (#1443):
 * `submitGuestRsvpLogic`, and the identity half it shares with the guest book.
 * `#/db` is mocked to the test client; the suite skips without a test database.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	clubs,
	guests,
	meetingAttendance,
	meetingGuestRsvps,
	meetings,
	people,
	roleDefinitions,
	roleSlots,
	venues,
} from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { TMOD_ROLE_KEY } from "#/lib/meeting-roles";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { captureGuestVisit, GUEST_BOOK_MAX_NEW_PER_WINDOW } = await import(
	"./guest-pipeline-logic"
);
const { countMeetingGuestRsvps, loadMeetingGuestRsvps, submitGuestRsvpLogic } =
	await import("./guest-rsvp-logic");
const { guestRsvpSchema, RSVP_MEETING_REFUSED_MESSAGE } = await import(
	"./guest-rsvp-schemas"
);

const created: SeededClub[] = [];
afterEach(async () => {
	for (const c of created.splice(0)) {
		await cleanup(c.clubId, [c.adminUserId, c.memberUserId]);
	}
});

async function club(): Promise<SeededClub> {
	const c = await seedClub();
	created.push(c);
	return c;
}

const unique = () => `rsvp-${randomUUID()}@example.test`;

function rsvp(
	c: SeededClub,
	over: Partial<Parameters<typeof submitGuestRsvpLogic>[0]> = {},
	now?: Date,
) {
	return submitGuestRsvpLogic(
		{
			clubId: c.clubId,
			meetingId: c.meetingId,
			clientKey: randomUUID(),
			firstName: "Pat",
			email: null,
			phone: null,
			website: "",
			fillMs: 10_000,
			...over,
		},
		now,
	);
}

const guestsOf = (c: SeededClub) =>
	testDb.select().from(guests).where(eq(guests.clubId, c.clubId));
const rsvpsOf = (c: SeededClub) =>
	testDb
		.select()
		.from(meetingGuestRsvps)
		.where(eq(meetingGuestRsvps.clubId, c.clubId));

describe.skipIf(!hasTestDb)("submitGuestRsvp", () => {
	it("same first name + same email twice is one guest and one RSVP; the email stays off the Person", async () => {
		const c = await club();
		const email = unique();
		await rsvp(c, { email });
		await rsvp(c, { email }); // a different browser: new clientKey
		const gs = await guestsOf(c);
		expect(gs).toHaveLength(1);
		expect(await rsvpsOf(c)).toHaveLength(1);
		expect(gs[0]?.bookEmail).toBe(email);
		const [person] = await testDb
			.select({ email: people.email })
			.from(people)
			.where(eq(people.id, gs[0]?.personId ?? ""));
		expect(person?.email).toBeNull();
	});

	it("a first-name-only submit sent twice with one clientKey is one guest and one RSVP, same id", async () => {
		const c = await club();
		const clientKey = randomUUID();
		const a = await rsvp(c, { clientKey });
		const b = await rsvp(c, { clientKey });
		expect(await guestsOf(c)).toHaveLength(1);
		expect(await rsvpsOf(c)).toHaveLength(1);
		expect(a.confirmation?.rsvpId).toBeDefined();
		expect(b.confirmation?.rsvpId).toBe(a.confirmation?.rsvpId);
	});

	it("a different clientKey with no contact match is a new guest", async () => {
		const c = await club();
		await rsvp(c);
		await rsvp(c);
		expect(await guestsOf(c)).toHaveLength(2);
		expect(await rsvpsOf(c)).toHaveLength(2);
	});

	it("shares the hourly new-guest cap with the guest book", async () => {
		const c = await club();
		for (let i = 0; i < GUEST_BOOK_MAX_NEW_PER_WINDOW - 1; i++) {
			await captureGuestVisit({ clubId: c.clubId, name: `Book ${i}` });
		}
		await rsvp(c, { firstName: "Last One" });
		await expect(rsvp(c, { firstName: "One Too Many" })).rejects.toThrow(
			/too many guests/i,
		);
		await expect(
			captureGuestVisit({ clubId: c.clubId, name: "Also Refused" }),
		).rejects.toThrow(/too many guests/i);
		expect(await guestsOf(c)).toHaveLength(GUEST_BOOK_MAX_NEW_PER_WINDOW);
	});

	it("a filled honeypot or a fast submit writes nothing and answers success-shaped", async () => {
		const c = await club();
		expect(await rsvp(c, { website: "https://spam.example" })).toEqual({
			ok: true,
			confirmation: null,
		});
		expect(await rsvp(c, { fillMs: 500 })).toEqual({
			ok: true,
			confirmation: null,
		});
		expect(await rsvp(c, { fillMs: Number.NaN })).toEqual({
			ok: true,
			confirmation: null,
		});
		expect(await guestsOf(c)).toHaveLength(0);
		expect(await rsvpsOf(c)).toHaveLength(0);
	});

	it("refuses a cancelled, completed, past, or too-distant meeting, and one of another club", async () => {
		const c = await club();
		const other = await club();
		const set = (v: Partial<typeof meetings.$inferInsert>) =>
			testDb.update(meetings).set(v).where(eq(meetings.id, c.meetingId));

		await set({ status: "cancelled" });
		await expect(rsvp(c)).rejects.toThrow(RSVP_MEETING_REFUSED_MESSAGE);
		await set({ status: "completed" });
		await expect(rsvp(c)).rejects.toThrow(RSVP_MEETING_REFUSED_MESSAGE);
		await set({
			status: "scheduled",
			scheduledAt: new Date(Date.now() - 24 * 60 * 60 * 1000),
		});
		await expect(rsvp(c)).rejects.toThrow(RSVP_MEETING_REFUSED_MESSAGE);
		await set({ scheduledAt: new Date(Date.now() + 61 * 24 * 60 * 60 * 1000) });
		await expect(rsvp(c)).rejects.toThrow(RSVP_MEETING_REFUSED_MESSAGE);
		await set({ scheduledAt: new Date(Date.now() + 59 * 24 * 60 * 60 * 1000) });
		await expect(rsvp(c)).resolves.toMatchObject({ ok: true });
		// A meeting id from another club is "not found", never an RSVP.
		await expect(rsvp(c, { meetingId: other.meetingId })).rejects.toThrow(
			/not found/i,
		);
		expect(await rsvpsOf(other)).toHaveLength(0);
	});

	it("an RSVP alone never makes a visit", async () => {
		const c = await club();
		await rsvp(c);
		const rows = await testDb
			.select()
			.from(meetingAttendance)
			.where(eq(meetingAttendance.meetingId, c.meetingId));
		expect(rows.filter((r) => r.guestId !== null)).toHaveLength(0);
	});

	it("returns the confirmation: location falls back to the club's, joinUrl and the Toastmaster's first name ride along", async () => {
		const c = await club();
		const [clubHall] = await testDb
			.insert(venues)
			.values({ clubId: c.clubId, name: "Club Hall" })
			.returning({ id: venues.id });
		await testDb
			.update(clubs)
			.set({ defaultLocation: "Club Hall", defaultVenueId: clubHall!.id })
			.where(eq(clubs.id, c.clubId));
		const first = await rsvp(c);
		expect(first.confirmation).toMatchObject({
			clubName: "Test Club",
			location: "Club Hall",
			joinUrl: null,
			toastmasterFirstName: null,
		});

		const [room4] = await testDb
			.insert(venues)
			.values({ clubId: c.clubId, name: "Room 4" })
			.returning({ id: venues.id });
		await testDb
			.update(meetings)
			.set({
				location: "Room 4",
				venueId: room4!.id,
				joinUrl: "https://meet.example/abc",
			})
			.where(eq(meetings.id, c.meetingId));
		const [tmod] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId: c.clubId,
				name: "Toastmaster of the Day",
				key: TMOD_ROLE_KEY,
				category: "leadership",
				isSpeakerRole: false,
			})
			.returning({ id: roleDefinitions.id });
		await testDb.insert(roleSlots).values({
			meetingId: c.meetingId,
			roleDefinitionId: tmod?.id ?? "",
			status: "confirmed",
			assignedMemberId: c.memberId,
		});
		const second = await rsvp(c);
		expect(second.confirmation).toMatchObject({
			location: "Room 4",
			// Hybrid (location AND link): the link IS handed over (#1444, the
			// maintainer's decision): any meeting with a join link.
			joinUrl: "https://meet.example/abc",
			toastmasterFirstName: "Member",
		});
		await testDb
			.update(meetings)
			.set({ location: null, venueId: null })
			.where(eq(meetings.id, c.meetingId));
		await testDb
			.update(clubs)
			.set({ defaultLocation: null, defaultVenueId: null })
			.where(eq(clubs.id, c.clubId));
		const online = await rsvp(c);
		expect(online.confirmation).toMatchObject({
			location: null,
			joinUrl: "https://meet.example/abc",
		});
	});

	// protects=#1704: the confirmation carries the venue's address and bare name,
	// the room stays out of both, and an address-only venue has no name;
	// fails_when=the address is not read, the room leaks into the name, or the
	// club default's venue is not used for the address when the meeting has none.
	it("returns the venue's address and bare name on the confirmation", async () => {
		const c = await club();
		const [hall] = await testDb
			.insert(venues)
			.values({ clubId: c.clubId, name: "Hall", address: "9 Elm St" })
			.returning({ id: venues.id });
		await testDb
			.update(clubs)
			.set({ defaultVenueId: hall!.id, defaultRoom: "Room 100" })
			.where(eq(clubs.id, c.clubId));
		const fromDefault = await rsvp(c);
		expect(fromDefault.confirmation).toMatchObject({
			location: "Hall · Room 100",
			address: "9 Elm St",
			venueName: "Hall",
		});

		const [bare] = await testDb
			.insert(venues)
			.values({ clubId: c.clubId, name: null, address: "5 Oak Ave" })
			.returning({ id: venues.id });
		await testDb
			.update(meetings)
			.set({ venueId: bare!.id, room: null })
			.where(eq(meetings.id, c.meetingId));
		const addressOnly = await rsvp(c);
		expect(addressOnly.confirmation).toMatchObject({
			location: "5 Oak Ave",
			address: "5 Oak Ave",
			venueName: null,
		});
	});

	it("refuses an archived club and writes nothing", async () => {
		const c = await club();
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, c.clubId));
		await expect(rsvp(c)).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
		expect(await guestsOf(c)).toHaveLength(0);
	});

	it("an RSVP row cascades away with its guest", async () => {
		const c = await club();
		await rsvp(c);
		const [g] = await guestsOf(c);
		await testDb.delete(guests).where(eq(guests.id, g?.id ?? ""));
		expect(await rsvpsOf(c)).toHaveLength(0);
	});

	it("the retry key is per meeting: the same clientKey on a second meeting is its own RSVP", async () => {
		const c = await club();
		const [second] = await testDb
			.insert(meetings)
			.values({
				clubId: c.clubId,
				scheduledAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
				status: "scheduled",
			})
			.returning({ id: meetings.id });
		const clientKey = randomUUID();
		const a = await rsvp(c, { clientKey });
		const b = await rsvp(c, { clientKey, meetingId: second?.id ?? "" });
		expect(b.confirmation?.rsvpId).toBeDefined();
		expect(b.confirmation?.rsvpId).not.toBe(a.confirmation?.rsvpId);
		const rows = await rsvpsOf(c);
		expect(rows).toHaveLength(2);
		expect(new Set(rows.map((r) => r.meetingId)).size).toBe(2);
	});

	it("a clientKey that is another guest's id attaches nothing to that guest", async () => {
		const c = await club();
		await captureGuestVisit({ clubId: c.clubId, name: "Existing Guest" });
		const [existing] = await guestsOf(c);
		// The request also carries the guest's id as an extra `guestId` field;
		// the schema strips it, and the logic never takes a guest id.
		const data = guestRsvpSchema.parse({
			clubId: c.clubId,
			meetingId: c.meetingId,
			clientKey: existing?.id,
			firstName: "Someone Else",
			fillMs: 10_000,
			guestId: existing?.id,
		});
		const result = await rsvp(c, {
			clientKey: data.clientKey,
			firstName: data.firstName,
			fillMs: data.fillMs,
		});
		expect(result.confirmation?.rsvpId).toBeDefined();
		const rows = await rsvpsOf(c);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.guestId).not.toBe(existing?.id);
	});

	it("a retry with the same clientKey is refused once the club is archived", async () => {
		const c = await club();
		const clientKey = randomUUID();
		await rsvp(c, { clientKey });
		await testDb
			.update(clubs)
			.set({ archivedAt: new Date() })
			.where(eq(clubs.id, c.clubId));
		await expect(rsvp(c, { clientKey })).rejects.toThrow(CLUB_ARCHIVED_MESSAGE);
	});
});

describe.skipIf(!hasTestDb)("the officer's RSVP'd guest list (#1444)", () => {
	// protects=AC5: a first-time guest reads visit 1, a guest with one earlier
	// present record reads visit 2, and the public count is a number only.
	// fails_when=the visit number ignores past attendance, counts an absent row,
	// or the count is taken from the names list.
	it("derives each guest's visit number from past present records", async () => {
		const c = await club();
		const email = unique();
		const first = await rsvp(c, { firstName: "Dana", email });
		await rsvp(c, { firstName: "Newcomer" });
		const [dana] = await guestsOf(c).then((gs) =>
			gs.filter((g) => g.name === "Dana"),
		);
		const [past] = await testDb
			.insert(meetings)
			.values({
				clubId: c.clubId,
				scheduledAt: new Date(Date.now() - 7 * 86_400_000),
			})
			.returning({ id: meetings.id });
		const [missed] = await testDb
			.insert(meetings)
			.values({
				clubId: c.clubId,
				scheduledAt: new Date(Date.now() - 14 * 86_400_000),
			})
			.returning({ id: meetings.id });
		await testDb.insert(meetingAttendance).values([
			{
				meetingId: past?.id ?? "",
				guestId: dana?.id ?? "",
				status: "present",
			},
			// A guest who was expected and did not come is not a visit.
			{
				meetingId: missed?.id ?? "",
				guestId: dana?.id ?? "",
				status: "absent",
			},
		]);

		const list = await loadMeetingGuestRsvps(c.meetingId, c.clubId, "UTC");
		expect(list.map((g) => [g.name, g.visitNumber])).toEqual([
			["Dana", 2],
			["Newcomer", 1],
		]);
		expect(first.confirmation?.rsvpId).toBeDefined();
		expect(await countMeetingGuestRsvps(c.meetingId)).toBe(2);
	});
	async function seedRole(c: SeededClub, meetingId: string, guestId: string) {
		const [def] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId: c.clubId,
				name: "Timer",
				key: `timer-${randomUUID()}`,
				category: "functionary",
				isSpeakerRole: false,
			})
			.returning({ id: roleDefinitions.id });
		await testDb.insert(roleSlots).values({
			meetingId,
			roleDefinitionId: def?.id ?? "",
			status: "confirmed",
			assignedGuestId: guestId,
		});
	}

	// protects=the visit label counts visits BEFORE this meeting: a first-timer
	// booked for a role at this very meeting, which has begun, reads "first visit".
	// fails_when=the count includes this meeting (the pipeline's "up to today"
	// count), which reads the guest as already on their 2nd visit.
	it("does not count this meeting's own role as an earlier visit", async () => {
		const c = await club();
		await rsvp(c, { firstName: "Robin" });
		const [robin] = await guestsOf(c);
		await testDb
			.update(meetings)
			.set({ scheduledAt: new Date(Date.now() - 3_600_000) })
			.where(eq(meetings.id, c.meetingId));
		await seedRole(c, c.meetingId, robin?.id ?? "");

		const list = await loadMeetingGuestRsvps(c.meetingId, c.clubId, "UTC");
		expect(list.map((g) => [g.name, g.visitNumber])).toEqual([["Robin", 1]]);
	});

	// protects=a visit made AFTER this meeting does not raise this meeting's label.
	// fails_when=the count has no upper bound at this meeting's start.
	it("does not let a later visit raise an older meeting's label", async () => {
		const c = await club();
		await rsvp(c, { firstName: "Robin" });
		const [robin] = await guestsOf(c);
		// This meeting is last week's; Robin also came yesterday.
		await testDb
			.update(meetings)
			.set({ scheduledAt: new Date(Date.now() - 7 * 86_400_000) })
			.where(eq(meetings.id, c.meetingId));
		const [later] = await testDb
			.insert(meetings)
			.values({
				clubId: c.clubId,
				scheduledAt: new Date(Date.now() - 86_400_000),
			})
			.returning({ id: meetings.id });
		await testDb.insert(meetingAttendance).values({
			meetingId: later?.id ?? "",
			guestId: robin?.id ?? "",
			status: "present",
		});

		const list = await loadMeetingGuestRsvps(c.meetingId, c.clubId, "UTC");
		expect(list.map((g) => g.visitNumber)).toEqual([1]);
	});

	it("is empty for a meeting nobody RSVP'd to", async () => {
		const c = await club();
		expect(await loadMeetingGuestRsvps(c.meetingId, c.clubId, "UTC")).toEqual(
			[],
		);
	});
});
