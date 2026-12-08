/**
 * #1704: the venue's address on the guest-facing payloads, against the real
 * schema. `address` and `venueName` ride the public meeting detail (a signed-out
 * reader), the public flyer, and (in guest-rsvp.integration.test.ts) the RSVP
 * confirmation; they are NOT in the in-room allowlist.
 *
 * `#/db` is mocked to the TEST_DATABASE_URL client; the suite skips without it.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { meetings, venues } from "#/db/schema";
import { IN_ROOM_MEETING_FIELDS } from "#/lib/in-room-meeting-payload";
import { NON_MEMBER_DERIVED_MEETING_FIELDS } from "#/lib/public-meeting-payload";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

vi.mock("@tanstack/react-start", () => ({
	createServerFn: () => ({
		validator: (parse: (input: unknown) => unknown) => ({
			handler:
				(handle: (input: { data: unknown }) => unknown) =>
				({ data }: { data: unknown }) =>
					handle({ data: parse(data) }),
		}),
		handler:
			(handle: (input: { data: unknown }) => unknown) =>
			({ data }: { data: unknown }) =>
				handle({ data }),
	}),
}));
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
	getRequest: () => ({ headers: new Headers() }),
}));
vi.mock("#/lib/auth", () => ({
	auth: { api: { getSession: async () => null } },
}));

const { getPublicMeetingByKey } = await import("#/server/meetings");
const { loadPublicFlyer } = await import("#/server/promo-logic");

let seed: SeededClub | null = null;
afterEach(async () => {
	if (!seed) return;
	await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	seed = null;
});

async function pointAt(
	s: SeededClub,
	venue: { name: string | null; address: string | null },
	room: string | null,
) {
	const [v] = await testDb
		.insert(venues)
		.values({ clubId: s.clubId, ...venue })
		.returning({ id: venues.id });
	await testDb
		.update(meetings)
		.set({ venueId: v!.id, room })
		.where(eq(meetings.id, s.meetingId));
}

describe.skipIf(!hasTestDb)(
	"the venue address on guest payloads (#1704)",
	() => {
		// protects=AC1/#1704 payloads: a signed-out reader's detail carries the short
		// label, the address and the bare venue name;
		// fails_when=the address or the name is dropped from the public detail;
		// no_claim=the page drawing (component tests).
		it("the public detail carries address and venueName beside location", async () => {
			seed = await seedClub();
			await pointAt(seed, { name: "Hall", address: "9 Elm St" }, "Room 100");
			const detail = await getPublicMeetingByKey({
				data: { clubId: seed.clubId, key: seed.meetingId },
			});
			expect(detail.meeting).toMatchObject({
				location: "Hall · Room 100",
				address: "9 Elm St",
				venueName: "Hall",
			});
		});

		// protects=an address-only venue: the label is the address and there is no name;
		// fails_when=a name is invented for it (the Directions fallback would use it).
		it("an address-only venue has no venueName", async () => {
			seed = await seedClub();
			await pointAt(seed, { name: null, address: "9 Elm St" }, null);
			const detail = await getPublicMeetingByKey({
				data: { clubId: seed.clubId, key: seed.meetingId },
			});
			expect(detail.meeting).toMatchObject({
				location: "9 Elm St",
				address: "9 Elm St",
				venueName: null,
			});
		});

		// protects=a meeting with no venue carries nulls, not undefined or a stale value;
		// fails_when=address is left off the payload.
		it("a meeting with no venue has null address and venueName", async () => {
			seed = await seedClub();
			const detail = await getPublicMeetingByKey({
				data: { clubId: seed.clubId, key: seed.meetingId },
			});
			expect(detail.meeting).toMatchObject({
				location: null,
				address: null,
				venueName: null,
			});
		});

		// protects=the public flyer carries the address;
		// fails_when=the flyer reader never selects it, or the projection drops it.
		it("the public flyer carries the address", async () => {
			seed = await seedClub();
			await pointAt(seed, { name: "Hall", address: "9 Elm St" }, "Room 100");
			const flyer = await loadPublicFlyer(seed.clubId, seed.meetingId);
			expect(flyer?.meeting).toMatchObject({
				location: "Hall · Room 100",
				address: "9 Elm St",
			});
		});

		// protects=AC4: print, present and word stay short; fails_when=address or
		// venueName joins the in-room allowlist; no_claim=the loaders that apply it.
		it("the in-room allowlist carries neither, the non-member one carries both", () => {
			for (const key of ["address", "venueName"]) {
				expect(IN_ROOM_MEETING_FIELDS as readonly string[]).not.toContain(key);
				expect(
					NON_MEMBER_DERIVED_MEETING_FIELDS as readonly string[],
				).toContain(key);
			}
		});
	},
);
