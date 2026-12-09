/**
 * Venue management and the pickers (#1703, part 2 of #1700): who may write a
 * venue, the archive guard, the rename that keeps the legacy text current, and
 * the `{ venueId, room }` pair every location form sends. Against the test
 * database.
 *
 * Error assertions use this repo's own messages (NO_PERMISSION_MESSAGE,
 * NOT_A_MEMBER_MESSAGE, `VenueValidationError`), not literal FORBIDDEN or
 * VALIDATION codes: the logic layer throws plain Errors and the wire turns them
 * into messages.
 *
 * Run with (in a worktree, nothing exported):
 *   bunx vitest run src/server/venues.integration.test.ts
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { PgUpdateBuilder } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	clubMeetingRecurrence,
	clubs,
	meetings,
	members,
	officerTerms,
	people,
	roleDefinitions,
	roleSlots,
	user,
	venues,
} from "#/db/schema";
import { TMOD_ROLE_KEY } from "#/lib/meeting-roles";
import { parseVenueFieldError } from "#/lib/venue-limits";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// The list server fns run their own guards, which read the session off the
// current request. Only the cookie -> session lookup is faked (the library
// boundary); getSessionUser, requireMembership and requireClubRole run for real.
// `createServerFn` cannot be invoked outside a request, so use the minimal
// adapter availability.integration.test.ts uses: the real validator and body.
vi.mock("@tanstack/react-start", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start")>()),
	createServerFn: () => ({
		validator: (parse: (input: unknown) => unknown) => ({
			handler:
				(handle: (input: { data: unknown }) => unknown) =>
				({ data }: { data: unknown }) =>
					handle({ data: parse(data) }),
		}),
	}),
}));
let sessionUserId: string | null = null;
const request = { headers: new Headers() };
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
	getRequest: () => request,
}));
vi.mock("#/lib/auth", () => ({
	auth: {
		api: {
			getSession: async () =>
				sessionUserId ? { user: { id: sessionUserId } } : null,
		},
	},
}));

const { NO_PERMISSION_MESSAGE, NOT_A_MEMBER_MESSAGE } = await import(
	"./guards"
);
const {
	applyArchiveVenue,
	applyCreateVenue,
	applyUnarchiveVenue,
	applyUpdateVenue,
} = await import("./venue-admin-logic");
const { createVenue, listClubVenues, listMeetingVenues } = await import(
	"./venues"
);
const { VenueFieldError, VenueValidationError, loadVenueNames } = await import(
	"./venue-logic"
);
const { applyCreateMeeting, applyMeetingMetaPatch } = await import(
	"./meetings-logic"
);
const { applyBatchCreateMeetings } = await import("./batch-meetings-logic");
const { applyClubProfileUpdate, clubProfileSchema } = await import(
	"./clubs-logic"
);
const { saveRecurrenceRule } = await import("./recurrence-rule-logic");
const { loadNextMeetingSummary } = await import("./meetings-logic");

// What `requireClubAdminView` (the includeArchived arm's read guard) throws.
const ADMIN_VIEW_REFUSED = "You don't have permission to view this club.";

type Actor = { userId: string; memberId: string | null };

const clubs_: SeededClub[] = [];
const extraUsers: string[] = [];

/** A signed-in user with an active membership of the club (plain member, or an
 *  officer through an open VP Education term). */
async function addActor(
	clubId: string,
	opts: { officer?: boolean; member?: boolean } = {},
): Promise<Actor> {
	const userId = randomUUID();
	extraUsers.push(userId);
	await testDb.insert(user).values({
		id: userId,
		name: "Venue Actor",
		email: `venue-${userId}@test.example`,
		emailVerified: true,
	});
	if (opts.member === false) return { userId, memberId: null };
	const [person] = await testDb
		.insert(people)
		.values({ name: "Venue Actor", userId })
		.returning({ id: people.id });
	const [m] = await testDb
		.insert(members)
		.values({ clubId, personId: person.id, name: "Venue Actor" })
		.returning({ id: members.id });
	if (opts.officer) {
		await testDb
			.insert(officerTerms)
			.values({ membershipId: m.id, position: "vp_education" });
	}
	return { userId, memberId: m.id };
}

/** Makes `memberId` the meeting's Toastmaster of the Day. */
async function makeTmod(club: SeededClub, memberId: string) {
	const [def] = await testDb
		.insert(roleDefinitions)
		.values({
			clubId: club.clubId,
			name: "Toastmaster of the Day",
			key: TMOD_ROLE_KEY,
			category: "leadership",
			isSpeakerRole: false,
			sortOrder: 1,
		})
		.returning({ id: roleDefinitions.id });
	await testDb.insert(roleSlots).values({
		meetingId: club.meetingId,
		roleDefinitionId: def.id,
		status: "claimed",
		assignedMemberId: memberId,
	});
}

/** The session arm, signed in as `userId`. */
async function listAs(
	userId: string,
	data: { clubId: string; includeArchived?: boolean },
) {
	sessionUserId = userId;
	return listClubVenues({ data });
}

async function mkVenue(
	clubId: string,
	name: string | null,
	over: Partial<typeof venues.$inferInsert> = {},
) {
	const [v] = await testDb
		.insert(venues)
		.values({ clubId, name, ...over })
		.returning({ id: venues.id });
	return v.id;
}

async function rowOf(meetingId: string) {
	const [m] = await testDb
		.select({
			location: meetings.location,
			venueId: meetings.venueId,
			room: meetings.room,
		})
		.from(meetings)
		.where(eq(meetings.id, meetingId));
	return m;
}

describe.skipIf(!hasTestDb)("venues (#1703)", () => {
	let club: SeededClub;
	let other: SeededClub;
	let vpe: Actor;
	let tmod: Actor;
	let member: Actor;
	let outsider: Actor;

	beforeEach(async () => {
		club = await seedClub();
		other = await seedClub();
		clubs_.push(club, other);
		vpe = await addActor(club.clubId, { officer: true });
		tmod = await addActor(club.clubId);
		await makeTmod(club, tmod.memberId as string);
		member = await addActor(club.clubId);
		outsider = await addActor(club.clubId, { member: false });
	});
	afterEach(async () => {
		for (const c of clubs_.splice(0)) {
			await cleanup(c.clubId, [c.adminUserId, c.memberUserId]);
		}
		if (extraUsers.length > 0) {
			await testDb.delete(user).where(inArray(user.id, extraUsers.splice(0)));
		}
	});

	// ---- who may write a venue ------------------------------------------------

	// protects=an admin can add a venue, stored trimmed and club-scoped;
	// fails_when=the row is missing, untrimmed, or lands in another club;
	// no_claim=says nothing about who else may write.
	it("an admin creates a venue", async () => {
		const { id } = await applyCreateVenue(club.adminUserId, {
			clubId: club.clubId,
			name: "  Community Hall  ",
			address: " 124 Main St ",
		});
		const [v] = await testDb.select().from(venues).where(eq(venues.id, id));
		expect(v).toMatchObject({
			clubId: club.clubId,
			name: "Community Hall",
			address: "124 Main St",
			archivedAt: null,
		});
	});

	// protects=a VP Education (an open officer term, no admin club_role) is an officer for venues;
	// fails_when=the gate checks the stored club_role only;
	// no_claim=other officer positions are not enumerated.
	it("a VP Education creates a venue", async () => {
		const { id } = await applyCreateVenue(vpe.userId, {
			clubId: club.clubId,
			name: "Library",
		});
		const [v] = await testDb.select().from(venues).where(eq(venues.id, id));
		expect(v.clubId).toBe(club.clubId);
	});

	// protects=a plain member, a TMOD and a non-member can write NO venue fn, and nothing is written;
	// fails_when=any of the four fns lets the actor through, or the row changes anyway;
	// no_claim=the signed-out caller, whom the server fn's requireUser stops before this logic.
	it.each([
		["a plain member", () => member, NO_PERMISSION_MESSAGE],
		["the TMOD", () => tmod, NO_PERMISSION_MESSAGE],
		["a non-member", () => outsider, NOT_A_MEMBER_MESSAGE],
	] as const)("%s is refused on every venue write", async (_n, who, message) => {
		const v = await mkVenue(club.clubId, "Hall");
		const actor = who();
		await expect(
			applyCreateVenue(actor.userId, { clubId: club.clubId, name: "New" }),
		).rejects.toThrow(message);
		await expect(
			applyUpdateVenue(actor.userId, { venueId: v, name: "Renamed" }),
		).rejects.toThrow(message);
		await expect(
			applyArchiveVenue(actor.userId, { venueId: v }),
		).rejects.toThrow(message);
		await expect(
			applyUnarchiveVenue(actor.userId, { venueId: v }),
		).rejects.toThrow(message);
		const rows = await testDb
			.select({ name: venues.name, archivedAt: venues.archivedAt })
			.from(venues)
			.where(eq(venues.clubId, club.clubId));
		expect(rows).toEqual([{ name: "Hall", archivedAt: null }]);
	});

	// protects=an officer of club A cannot change club B's venue (club read off the venue row, never the caller);
	// fails_when=updateVenue trusts a caller-supplied club;
	// no_claim=does not cover a superadmin impersonating club B.
	it("an admin of another club cannot touch this club's venue", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		await expect(
			applyUpdateVenue(other.adminUserId, { venueId: v, name: "Mine now" }),
		).rejects.toThrow(NOT_A_MEMBER_MESSAGE);
		await expect(
			applyArchiveVenue(other.adminUserId, { venueId: v }),
		).rejects.toThrow(NOT_A_MEMBER_MESSAGE);
		const [row] = await testDb.select().from(venues).where(eq(venues.id, v));
		expect(row.name).toBe("Hall");
		expect(row.archivedAt).toBeNull();
	});

	// ---- who may list ---------------------------------------------------------

	// protects=a plain member and the TMOD (session) read the active venues, archived ones left out;
	// fails_when=an archived venue leaks, or a member is refused;
	// no_claim=the TMOD's meeting-scoped arm, covered below.
	it.each([
		["a plain member", () => member],
		["the TMOD", () => tmod],
	] as const)("%s lists the active venues only", async (_n, who) => {
		await mkVenue(club.clubId, "Hall");
		await mkVenue(club.clubId, "Old Hall", { archivedAt: new Date() });
		const list = await listAs(who().userId, { clubId: club.clubId });
		expect(list.map((v) => v.label)).toEqual(["Hall"]);
	});

	// protects=includeArchived is officer-only: a member and the TMOD are refused, an officer gets both sets;
	// fails_when=includeArchived is honoured for a non-officer;
	// no_claim=addresses of archived venues are not otherwise hidden from officers.
	it("includeArchived is officer-only", async () => {
		await mkVenue(club.clubId, "Hall");
		await mkVenue(club.clubId, "Old Hall", { archivedAt: new Date() });
		for (const who of [member, tmod]) {
			await expect(
				listAs(who.userId, { clubId: club.clubId, includeArchived: true }),
			).rejects.toThrow(ADMIN_VIEW_REFUSED);
		}
		const all = await listAs(vpe.userId, {
			clubId: club.clubId,
			includeArchived: true,
		});
		expect(all.map((v) => [v.label, v.archived])).toEqual([
			["Hall", false],
			["Old Hall", true],
		]);
	});

	// protects=a non-member reads no venue list, with or without includeArchived;
	// fails_when=the list is readable by anyone signed in;
	// no_claim=the signed-out caller.
	it("a non-member lists nothing", async () => {
		await mkVenue(club.clubId, "Hall");
		await expect(
			listAs(outsider.userId, { clubId: club.clubId }),
		).rejects.toThrow(NOT_A_MEMBER_MESSAGE);
		await expect(
			listAs(outsider.userId, { clubId: club.clubId, includeArchived: true }),
		).rejects.toThrow(ADMIN_VIEW_REFUSED);
	});

	// protects=the signed-out self-asserted TMOD of a meeting gets THAT club's active venues through the meeting;
	// fails_when=the meeting arm returns archived venues or another club's;
	// no_claim=says nothing about a session-bound TMOD (covered above).
	it("the TMOD lists their own club's active venues through the meeting", async () => {
		await mkVenue(club.clubId, "Hall");
		await mkVenue(club.clubId, "Old Hall", { archivedAt: new Date() });
		await mkVenue(other.clubId, "Elsewhere");
		sessionUserId = null;
		const list = await listMeetingVenues({
			data: { meetingId: club.meetingId, selfMemberId: tmod.memberId },
		});
		expect(list.map((v) => v.label)).toEqual(["Hall"]);
	});

	// protects=the meeting arm takes no clubId, so a TMOD of club A's meeting can only ever read club A's venues;
	// fails_when=the arm reads a club other than the meeting's;
	// no_claim=an admin of B asking for B directly is a legitimate read (the session arm).
	it("the meeting arm never returns another club's venues", async () => {
		await mkVenue(other.clubId, "Elsewhere");
		sessionUserId = null;
		const list = await listMeetingVenues({
			data: { meetingId: club.meetingId, selfMemberId: tmod.memberId },
		});
		expect(list.map((v) => v.label)).not.toContain("Elsewhere");
	});

	// protects=a self-assert by someone who does not hold the TMOD slot is refused;
	// fails_when=any roster id passes the meeting arm;
	// no_claim=the session-bound binding rule itself (meeting-authz.integration.test.ts).
	it("a non-TMOD self-assert is refused", async () => {
		await mkVenue(club.clubId, "Hall");
		sessionUserId = null;
		await expect(
			listMeetingVenues({
				data: { meetingId: club.meetingId, selfMemberId: club.memberId },
			}),
		).rejects.toThrow("You don't have permission to edit this meeting.");
	});

	// ---- uniqueness and the archive guard -------------------------------------

	// protects=an archived venue cannot be renamed or re-addressed until it is unarchived, and the row is left as it was;
	// fails_when=the archived-edit guard in applyUpdateVenue is gone;
	// no_claim=an active venue's edit (covered by the rename tests).
	it("refuses to edit an archived venue", async () => {
		const v = await mkVenue(club.clubId, "Old Hall", {
			archivedAt: new Date(),
		});
		await expect(
			applyUpdateVenue(club.adminUserId, { venueId: v, name: "New Hall" }),
		).rejects.toThrow(VenueValidationError);
		const [row] = await testDb
			.select({ name: venues.name })
			.from(venues)
			.where(eq(venues.id, v));
		expect(row.name).toBe("Old Hall");
	});

	// protects=two active venues cannot share a label, ignoring case, and the refusal is a field error on name;
	// fails_when=the pre-check or the index is gone, or the error is not a VenueFieldError;
	// no_claim=an archived venue's label is free (covered by the unarchive test).
	it("refuses a second active venue with the same label, ignoring case", async () => {
		await applyCreateVenue(club.adminUserId, {
			clubId: club.clubId,
			name: "Hall",
		});
		const err = await applyCreateVenue(club.adminUserId, {
			clubId: club.clubId,
			name: " hall ",
		}).catch((e) => e);
		expect(err).toBeInstanceOf(VenueFieldError);
		expect(err.field).toBe("name");
		const count = await testDb
			.select({ id: venues.id })
			.from(venues)
			.where(eq(venues.clubId, club.clubId));
		expect(count).toHaveLength(1);
		// Another club may use the same label.
		await expect(
			applyCreateVenue(other.adminUserId, {
				clubId: other.clubId,
				name: "Hall",
			}),
		).resolves.toBeDefined();
	});

	// protects=a venue needs a name or an address, and a rename onto another venue's label is refused;
	// fails_when=a blank venue is stored, or an update can collide with a sibling;
	// no_claim=the database CHECK, which tests in venue-logic.integration.test.ts cover.
	it("needs a name or an address, and a rename cannot clash", async () => {
		await expect(
			applyCreateVenue(club.adminUserId, { clubId: club.clubId, name: "  " }),
		).rejects.toBeInstanceOf(VenueFieldError);
		const a = await mkVenue(club.clubId, "Hall");
		await mkVenue(club.clubId, "Library");
		await expect(
			applyUpdateVenue(club.adminUserId, { venueId: a, name: "LIBRARY" }),
		).rejects.toBeInstanceOf(VenueFieldError);
		const [row] = await testDb.select().from(venues).where(eq(venues.id, a));
		expect(row.name).toBe("Hall");
	});

	// protects=the club default's venue and the schedule's venue cannot be archived, the reason names which, and the row is unchanged;
	// fails_when=the guard is removed, names the wrong one, or archives anyway;
	// no_claim=a meeting pointing at the venue does not block (meetings may use archived venues).
	it("refuses to archive the club default's venue or the schedule's, naming it", async () => {
		const forDefault = await mkVenue(club.clubId, "Default Hall");
		const forSchedule = await mkVenue(club.clubId, "Schedule Hall");
		await testDb
			.update(clubs)
			.set({ defaultVenueId: forDefault })
			.where(eq(clubs.id, club.clubId));
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: club.clubId,
			mode: "interval",
			weekday: 2,
			intervalWeeks: 1,
			anchorDate: "2026-01-06",
			timeOfDay: "19:00",
			venueId: forSchedule,
		});
		const d = await applyArchiveVenue(club.adminUserId, {
			venueId: forDefault,
		}).catch((e) => e);
		expect(d).toBeInstanceOf(VenueValidationError);
		expect(d.message).toMatch(/default meeting location/);
		const s = await applyArchiveVenue(club.adminUserId, {
			venueId: forSchedule,
		}).catch((e) => e);
		expect(s).toBeInstanceOf(VenueValidationError);
		expect(s.message).toMatch(/recurring schedule/);
		const rows = await testDb
			.select({ archivedAt: venues.archivedAt })
			.from(venues)
			.where(eq(venues.clubId, club.clubId));
		expect(rows.every((r) => r.archivedAt === null)).toBe(true);
	});

	// protects=archiving an already-archived venue is a no-op: the first archive time is kept;
	// fails_when=the early return is dropped and archivedAt moves to now;
	// no_claim=the default/schedule refusals (tests above).
	it("archiving an archived venue keeps its first archive time", async () => {
		const first = new Date("2026-01-01T00:00:00Z");
		const v = await mkVenue(club.clubId, "Old Hall", { archivedAt: first });
		await applyArchiveVenue(club.adminUserId, { venueId: v });
		const [row] = await testDb
			.select({ archivedAt: venues.archivedAt })
			.from(venues)
			.where(eq(venues.id, v));
		expect(row.archivedAt?.getTime()).toBe(first.getTime());
	});

	// protects=a label clash crosses the server fn boundary with its field in front of the message, which the form reads back;
	// fails_when=the server fn throws the bare VenueFieldError (the field is lost on the wire);
	// no_claim=that the form renders it (venues-section.test.tsx).
	it("a clash through the server fn names its field in the message", async () => {
		await mkVenue(club.clubId, "Hall");
		sessionUserId = club.adminUserId;
		const err = await createVenue({
			data: { clubId: club.clubId, name: "hall" },
		}).catch((e: unknown) => e);
		expect(parseVenueFieldError(err)).toEqual({
			field: "name",
			message: 'The club already has an active venue called "hall".',
		});
	});

	// protects=an unused venue archives and a meeting that points at it keeps it;
	// fails_when=archiving clears the meeting's pointer or refuses a venue only meetings use;
	// no_claim=says nothing about picking an archived venue (resolveVenuePick tests).
	it("archives a venue only meetings use, and they keep it", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		await testDb
			.update(meetings)
			.set({ venueId: v, room: "A", location: "Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		await applyArchiveVenue(vpe.userId, { venueId: v });
		const [row] = await testDb.select().from(venues).where(eq(venues.id, v));
		expect(row.archivedAt).not.toBeNull();
		expect(await rowOf(club.meetingId)).toMatchObject({
			venueId: v,
			room: "A",
		});
	});

	// protects=unarchiving is refused while an active venue has the same label, and allowed once it is free;
	// fails_when=the clash check is missing (the unique index would 500 instead) or blocks a free label;
	// no_claim=does not prove the clash message wording.
	it("refuses to unarchive onto a clashing label", async () => {
		const old = await mkVenue(club.clubId, "Hall", { archivedAt: new Date() });
		const clash = await mkVenue(club.clubId, "hall");
		await expect(
			applyUnarchiveVenue(club.adminUserId, { venueId: old }),
		).rejects.toBeInstanceOf(VenueFieldError);
		await testDb
			.update(venues)
			.set({ archivedAt: new Date() })
			.where(eq(venues.id, clash));
		await applyUnarchiveVenue(club.adminUserId, { venueId: old });
		const [row] = await testDb.select().from(venues).where(eq(venues.id, old));
		expect(row.archivedAt).toBeNull();
	});

	// ---- rename keeps the legacy text; address is live -------------------------

	// protects=a rename rewrites the legacy text on the club default, the schedule and the meetings that point at the venue (each with its own room), and on no other row;
	// fails_when=a pointing table is skipped, a room is dropped, or another venue's rows are touched;
	// no_claim=the rendered payloads, which read the pair.
	it("a rename rewrites the legacy text on every pointing row and no other", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		const bystander = await mkVenue(club.clubId, "Library");
		await testDb
			.update(clubs)
			.set({ defaultVenueId: v, defaultRoom: "A", defaultLocation: "Hall · A" })
			.where(eq(clubs.id, club.clubId));
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: club.clubId,
			mode: "interval",
			weekday: 2,
			intervalWeeks: 1,
			anchorDate: "2026-01-06",
			timeOfDay: "19:00",
			venueId: v,
			location: "Hall",
		});
		await testDb
			.update(meetings)
			.set({ venueId: v, room: "B", location: "Hall · B" })
			.where(eq(meetings.id, club.meetingId));
		const [far] = await testDb
			.insert(meetings)
			.values({
				clubId: club.clubId,
				scheduledAt: new Date(Date.now() + 14 * 864e5),
				venueId: bystander,
				location: "Library",
			})
			.returning({ id: meetings.id });
		// A club default and a schedule rule on ANOTHER venue (another club's) must
		// stay as they are.
		const elsewhere = await mkVenue(other.clubId, "Library");
		await testDb
			.update(clubs)
			.set({
				defaultVenueId: elsewhere,
				defaultRoom: "A",
				defaultLocation: "Library · A",
			})
			.where(eq(clubs.id, other.clubId));
		await testDb.insert(clubMeetingRecurrence).values({
			clubId: other.clubId,
			mode: "interval",
			weekday: 3,
			intervalWeeks: 1,
			anchorDate: "2026-01-07",
			timeOfDay: "19:00",
			venueId: elsewhere,
			location: "Library",
		});
		await applyUpdateVenue(club.adminUserId, {
			venueId: v,
			name: "Civic Hall",
			address: "1 Main St",
		});
		const [bc] = await testDb
			.select({ t: clubs.defaultLocation })
			.from(clubs)
			.where(eq(clubs.id, other.clubId));
		const [br] = await testDb
			.select({ t: clubMeetingRecurrence.location })
			.from(clubMeetingRecurrence)
			.where(eq(clubMeetingRecurrence.clubId, other.clubId));
		expect(bc.t).toBe("Library · A");
		expect(br.t).toBe("Library");
		const [c] = await testDb
			.select({ t: clubs.defaultLocation })
			.from(clubs)
			.where(eq(clubs.id, club.clubId));
		const [r] = await testDb
			.select({ t: clubMeetingRecurrence.location })
			.from(clubMeetingRecurrence)
			.where(eq(clubMeetingRecurrence.clubId, club.clubId));
		expect(c.t).toBe("Civic Hall · A");
		expect(r.t).toBe("Civic Hall");
		expect((await rowOf(club.meetingId)).location).toBe("Civic Hall · B");
		expect((await rowOf(far.id)).location).toBe("Library");
		// A venue of another club is untouched.
		const foreign = await mkVenue(other.clubId, "Hall");
		await applyUpdateVenue(club.adminUserId, {
			venueId: v,
			name: "Civic Hall 2",
		});
		const [f] = await testDb
			.select()
			.from(venues)
			.where(eq(venues.id, foreign));
		expect(f.name).toBe("Hall");
	});

	// protects=editing an address changes what every meeting on the venue renders, past ones included (one live row, no per-meeting copy);
	// fails_when=updateVenue copies the address onto meetings, or past meetings keep the old one;
	// no_claim=the guest-facing renderings of #1704, which have their own tests.
	it("an address edit is live on future and past meetings", async () => {
		const v = await mkVenue(club.clubId, "Hall", { address: "Old St" });
		const [past] = await testDb
			.insert(meetings)
			.values({
				clubId: club.clubId,
				scheduledAt: new Date(Date.now() - 30 * 864e5),
				status: "completed",
				venueId: v,
				location: "Hall",
			})
			.returning({ id: meetings.id });
		await testDb
			.update(meetings)
			.set({ venueId: v, location: "Hall" })
			.where(eq(meetings.id, club.meetingId));
		await applyUpdateVenue(club.adminUserId, {
			venueId: v,
			name: "Hall",
			address: "New Ave",
		});
		const summary = await loadNextMeetingSummary(club.clubId, new Date());
		expect(summary.nextMeeting?.address).toBe("New Ave");
		expect((await rowOf(past.id)).venueId).toBe(v);
		const names = await loadVenueNames(testDb, [v]);
		expect(names.get(v)?.address).toBe("New Ave");
	});

	// ---- the { venueId, room } pair on the forms' writers ---------------------

	// protects=create stores the picked pair, the legacy text beside it, and venueId wins over typed text;
	// fails_when=the pair is ignored in favour of `location`, or the room is lost;
	// no_claim=the form's own prefill.
	it("manual create stores the picked venue and room; venueId beats text", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		const { meetingId } = await applyCreateMeeting({
			clubId: club.clubId,
			scheduledAt: "2031-03-04T19:00",
			location: "Somewhere else",
			venueId: v,
			room: "  Room B ",
		});
		expect(await rowOf(meetingId)).toEqual({
			location: "Hall · Room B",
			venueId: v,
			room: "Room B",
		});
		const bare = await applyCreateMeeting({
			clubId: club.clubId,
			scheduledAt: "2031-03-11T19:00",
			venueId: null,
			room: "ignored",
		});
		expect(await rowOf(bare.meetingId)).toEqual({
			location: null,
			venueId: null,
			room: null,
		});
	});

	// protects=a venue of ANOTHER club is refused on create, batch, schedule, club default and meta patch;
	// fails_when=any writer accepts a foreign id (the composite FK would then 500 instead of a clean refusal);
	// no_claim=the FK itself, covered by venue-logic.integration.test.ts.
	it("a foreign club's venueId is refused on every writer", async () => {
		const foreign = await mkVenue(other.clubId, "Elsewhere");
		await expect(
			applyCreateMeeting({
				clubId: club.clubId,
				scheduledAt: "2031-03-04T19:00",
				venueId: foreign,
			}),
		).rejects.toBeInstanceOf(VenueValidationError);
		await expect(
			applyBatchCreateMeetings({
				clubId: club.clubId,
				wallTimes: ["2031-04-01T19:00"],
				venueId: foreign,
			}),
		).rejects.toBeInstanceOf(VenueValidationError);
		await expect(
			saveRecurrenceRule(club.clubId, {
				mode: "interval",
				weekday: 2,
				intervalWeeks: 1,
				anchorDate: "2031-01-07",
				ordinals: null,
				timeOfDay: "19:00",
				location: null,
				venueId: foreign,
				keepAhead: 1,
				enabled: false,
			}),
		).rejects.toBeInstanceOf(VenueValidationError);
		await expect(
			applyClubProfileUpdate({ clubId: club.clubId, defaultVenueId: foreign }),
		).rejects.toBeInstanceOf(VenueValidationError);
		await expect(
			applyMeetingMetaPatch({
				meetingId: club.meetingId,
				actorMemberId: null,
				venueId: foreign,
			}),
		).rejects.toBeInstanceOf(VenueValidationError);
		expect((await rowOf(club.meetingId)).venueId).toBeNull();
	});

	// protects=batch, schedule and club-default forms store the pair and the legacy text, and "No venue" clears venue and room;
	// fails_when=any writer drops the room, ignores venueId, or leaves a room with no venue;
	// no_claim=the top-up that copies the schedule's pair (venue-logic.integration.test.ts).
	it("batch, schedule and club default take the pair, and No venue clears both", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		const batch = await applyBatchCreateMeetings({
			clubId: club.clubId,
			wallTimes: ["2031-04-01T19:00"],
			venueId: v,
			room: "C",
		});
		expect(await rowOf(batch.created[0].meetingId)).toEqual({
			location: "Hall · C",
			venueId: v,
			room: "C",
		});
		const rule = (venueId: string | null, room: string | null) => ({
			mode: "interval" as const,
			weekday: 2,
			intervalWeeks: 1,
			anchorDate: "2031-01-07",
			ordinals: null,
			timeOfDay: "19:00",
			location: null,
			venueId,
			room,
			keepAhead: 1,
			enabled: false,
		});
		const saved = await saveRecurrenceRule(club.clubId, rule(v, "D"));
		expect(saved.rule).toMatchObject({
			venueId: v,
			room: "D",
			location: "Hall · D",
		});
		await applyClubProfileUpdate({
			clubId: club.clubId,
			defaultVenueId: v,
			defaultRoom: "E",
		});
		const [c] = await testDb
			.select()
			.from(clubs)
			.where(eq(clubs.id, club.clubId));
		expect(c).toMatchObject({
			defaultVenueId: v,
			defaultRoom: "E",
			defaultLocation: "Hall · E",
		});
		const cleared = await saveRecurrenceRule(club.clubId, rule(null, "orphan"));
		expect(cleared.rule).toMatchObject({
			venueId: null,
			room: null,
			location: null,
		});
		await applyClubProfileUpdate({
			clubId: club.clubId,
			defaultVenueId: null,
			defaultRoom: "orphan",
		});
		const [c2] = await testDb
			.select()
			.from(clubs)
			.where(eq(clubs.id, club.clubId));
		expect(c2).toMatchObject({
			defaultVenueId: null,
			defaultRoom: null,
			defaultLocation: null,
		});
		expect(
			clubProfileSchema.safeParse({
				clubId: club.clubId,
				defaultVenueId: "nope",
			}).success,
		).toBe(false);
	});

	// protects=opening the meta dialog and saving unchanged writes nothing: no UPDATE-visible change and no meeting_edit entry;
	// fails_when=the unchanged pair is written or logged;
	// no_claim=other fields' round trip (meeting-meta-patch.integration.test.ts).
	it("resubmitting the same pair writes nothing", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		await testDb
			.update(meetings)
			.set({ venueId: v, room: "A", location: "Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: null,
			venueId: v,
			room: "A",
		});
		const logs = await testDb
			.select({ id: activityLog.id })
			.from(activityLog)
			.where(
				and(
					eq(activityLog.targetId, club.meetingId),
					eq(activityLog.action, "meeting_edit"),
				),
			);
		expect(logs).toHaveLength(0);
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Hall · A",
			venueId: v,
			room: "A",
		});
	});

	// protects=an unchanged resubmit of the pair writes nothing even when the stored legacy text differs from the derived short label (the #1702 backfill set venue_id and left the text as typed);
	// fails_when=change detection compares the derived text instead of the (venueId, room) pair, so " hall " vs "hall" UPDATEs and logs a meeting_edit;
	// no_claim=a real change of the pair (the tests around it).
	it("an unchanged pair writes nothing when the legacy text merely differs", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		await testDb
			.update(meetings)
			.set({ venueId: v, room: null, location: " hall " })
			.where(eq(meetings.id, club.meetingId));
		const sets: Record<string, unknown>[] = [];
		const real = PgUpdateBuilder.prototype.set;
		const spy = vi
			.spyOn(PgUpdateBuilder.prototype, "set")
			.mockImplementation(function (this: unknown, values: never) {
				sets.push(values as Record<string, unknown>);
				return real.call(this as never, values);
			} as never);
		try {
			await applyMeetingMetaPatch({
				meetingId: club.meetingId,
				actorMemberId: null,
				venueId: v,
				room: null,
			});
		} finally {
			spy.mockRestore();
		}
		expect(sets.filter((x) => "venueId" in x || "location" in x)).toEqual([]);
		const logs = await testDb
			.select({ id: activityLog.id })
			.from(activityLog)
			.where(
				and(
					eq(activityLog.targetId, club.meetingId),
					eq(activityLog.action, "meeting_edit"),
				),
			);
		expect(logs).toHaveLength(0);
		expect((await rowOf(club.meetingId)).location).toBe(" hall ");
	});

	// protects=the venue columns are written TOGETHER: a room-only edit's UPDATE carries venueId, room and location, never a subset;
	// fails_when=per-column pruning drops venueId (equal to stored) while room and location are written;
	// no_claim=the activity entry's content (it names the text only).
	it("a room edit writes venueId, room and location together", async () => {
		const v = await mkVenue(club.clubId, "Hall");
		await testDb
			.update(meetings)
			.set({ venueId: v, room: "A", location: "Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		const sets: Record<string, unknown>[] = [];
		const real = PgUpdateBuilder.prototype.set;
		const spy = vi
			.spyOn(PgUpdateBuilder.prototype, "set")
			.mockImplementation(function (this: unknown, values: never) {
				sets.push(values as Record<string, unknown>);
				return real.call(this as never, values);
			} as never);
		try {
			await applyMeetingMetaPatch({
				meetingId: club.meetingId,
				actorMemberId: null,
				venueId: v,
				room: "B",
			});
		} finally {
			spy.mockRestore();
		}
		const write = sets.find((x) => "room" in x);
		expect(write).toMatchObject({
			venueId: v,
			room: "B",
			location: "Hall · B",
		});
	});

	// protects=a bare room (no venueId) applies to the meeting's CURRENT venue, and an omitted room is kept when the venue is unchanged and cleared when it changes;
	// fails_when=a bare room clears the venue, an omitted room is dropped on a venue-unchanged save, or survives onto a different venue;
	// no_claim=the picker UI that sends these.
	it("a bare room edits the current venue; an omitted room follows the venue", async () => {
		const a = await mkVenue(club.clubId, "Hall");
		const b = await mkVenue(club.clubId, "Library");
		await testDb
			.update(meetings)
			.set({ venueId: a, room: "A", location: "Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: null,
			room: "B",
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Hall · B",
			venueId: a,
			room: "B",
		});
		// Same venue, room omitted: the room stays.
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: null,
			venueId: a,
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Hall · B",
			venueId: a,
			room: "B",
		});
		// A different venue, room omitted: the room is cleared.
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: null,
			venueId: b,
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Library",
			venueId: b,
			room: null,
		});
	});

	// protects=an archived venue that is NOT the row's current one is refused by every writer that takes a pick;
	// fails_when=any of the four writers skips the archived check;
	// no_claim=an archived CURRENT venue (kept, tested separately).
	it.each([
		"create",
		"batch",
		"schedule rule",
		"club default",
	])("refuses an archived, non-current venue on %s", async (writer) => {
		const gone = await mkVenue(club.clubId, "Old Hall", {
			archivedAt: new Date(),
		});
		const run = {
			create: () =>
				applyCreateMeeting({
					clubId: club.clubId,
					scheduledAt: "2031-03-04T19:00",
					venueId: gone,
				}),
			batch: () =>
				applyBatchCreateMeetings({
					clubId: club.clubId,
					wallTimes: ["2031-04-01T19:00"],
					venueId: gone,
				}),
			"schedule rule": () =>
				saveRecurrenceRule(club.clubId, {
					mode: "interval",
					weekday: 2,
					intervalWeeks: 1,
					anchorDate: "2031-01-07",
					ordinals: null,
					timeOfDay: "19:00",
					location: null,
					venueId: gone,
					keepAhead: 1,
					enabled: false,
				}),
			"club default": () =>
				applyClubProfileUpdate({ clubId: club.clubId, defaultVenueId: gone }),
		}[writer as "create"] as () => Promise<unknown>;
		const err = await run().catch((e: unknown) => e);
		expect(err).toBeInstanceOf(VenueValidationError);
		expect((err as Error).message).toMatch(/archived/);
	});

	// protects=a TMOD (canReschedule false) can move their meeting to another active venue and change the room, with the legacy text following;
	// fails_when=the TMOD arm refuses a pick, or the text column is left stale;
	// no_claim=that the TMOD can mint, edit or archive a venue (they cannot: no such fn accepts them).
	it("a TMOD sets another active venue and the room", async () => {
		const a = await mkVenue(club.clubId, "Hall");
		const b = await mkVenue(club.clubId, "Library");
		await testDb
			.update(meetings)
			.set({ venueId: a, room: "A", location: "Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: tmod.memberId,
			canReschedule: false,
			venueId: b,
			room: "Back room",
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Library · Back room",
			venueId: b,
			room: "Back room",
		});
	});

	// protects=a TMOD's pick of an archived venue that is not the meeting's current one is refused, the stored place unchanged;
	// fails_when=the archived check is missing or compares against the wrong row;
	// no_claim=an admin's pick of an archived venue (refused by the same rule, not separately asserted).
	it("refuses a TMOD's archived, non-current venue", async () => {
		const a = await mkVenue(club.clubId, "Hall");
		const gone = await mkVenue(club.clubId, "Old Hall", {
			archivedAt: new Date(),
		});
		await testDb
			.update(meetings)
			.set({ venueId: a, location: "Hall" })
			.where(eq(meetings.id, club.meetingId));
		const err = await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: tmod.memberId,
			canReschedule: false,
			venueId: gone,
		}).catch((e) => e);
		expect(err).toBeInstanceOf(VenueValidationError);
		expect(err.message).toMatch(/archived/);
		expect((await rowOf(club.meetingId)).venueId).toBe(a);
	});

	// protects=a meeting whose venue is archived keeps it on save (a room edit, the same venue), and "No venue" stores null/null;
	// fails_when=saving an archived current venue is refused, or No venue leaves a room behind;
	// no_claim=that a different archived venue is accepted (it is not).
	it("keeps an archived current venue, and No venue stores null", async () => {
		const gone = await mkVenue(club.clubId, "Old Hall", {
			archivedAt: new Date(),
		});
		await testDb
			.update(meetings)
			.set({ venueId: gone, room: "A", location: "Old Hall · A" })
			.where(eq(meetings.id, club.meetingId));
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: tmod.memberId,
			canReschedule: false,
			venueId: gone,
			room: "B",
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: "Old Hall · B",
			venueId: gone,
			room: "B",
		});
		await applyMeetingMetaPatch({
			meetingId: club.meetingId,
			actorMemberId: tmod.memberId,
			canReschedule: false,
			venueId: null,
			room: "left over",
		});
		expect(await rowOf(club.meetingId)).toEqual({
			location: null,
			venueId: null,
			room: null,
		});
	});
});
