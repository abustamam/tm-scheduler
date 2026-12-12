/**
 * DB-backed tests for the meeting recap (#1759): what the draft is built from
 * (guests cut to first names, nothing contact-shaped), which meeting is "next",
 * and who may draft one.
 *
 * The `createServerFn` handler in `meeting-recap.ts` cannot run under vitest, so
 * the refusals are proven against `requirePublicMeetingRecapAccess`, the one call it
 * makes before it reads anything (the wiring is pinned by
 * `public-readers-archive-gate.guard.test.ts`).
 *
 * Card for every test: protects / fails_when / no_claim.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clubs,
	guests,
	meetingAwards,
	meetings,
	members,
	officerTerms,
	roleDefinitions,
	roleSlots,
	speeches,
	tableTopicsSpeakers,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { loadPublicMeetingRecapData, requirePublicMeetingRecapAccess } =
	await import("./meeting-recap-logic");
const { MEETING_NOT_COMPLETED_MESSAGE, MEETING_RECAP_REFUSED_MESSAGE } =
	await import("#/lib/meeting-recap");
const { MEETING_CANCELLED_MESSAGE } = await import(
	"#/lib/meeting-cancellation-notice"
);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Noon in the club's timezone (America/Chicago, UTC-6 in December). */
const D = new Date("2026-12-10T18:00:00Z");
const day = (offset: number, hours = 0) =>
	new Date(D.getTime() + offset * DAY + hours * HOUR);

describe.skipIf(!hasTestDb)("meeting recap (#1759)", () => {
	let seed: SeededClub;

	beforeEach(async () => {
		seed = await seedClub();
		// The seeded meeting becomes the recapped one: D-7, completed.
		await testDb
			.update(meetings)
			.set({ scheduledAt: day(-7), status: "completed", theme: "Gratitude" })
			.where(eq(meetings.id, seed.meetingId));
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	async function addMeeting(
		scheduledAt: Date,
		status: "scheduled" | "cancelled" | "completed" = "scheduled",
	) {
		const [m] = await testDb
			.insert(meetings)
			.values({ clubId: seed.clubId, scheduledAt, status })
			.returning({ id: meetings.id });
		return m?.id ?? "";
	}

	const nextAt = async () =>
		(await loadPublicMeetingRecapData(seed.meetingId, D))?.next?.scheduledAt;

	describe("what the recap is built from", () => {
		// protects=a guest's surname, email and phone never leave the server, on
		// the recapped meeting AND the next one; a member keeps their full name;
		// fails_when=firstNameOf is dropped anywhere (slot, Table Topics, award,
		// next-meeting slot), or any contact field is serialised;
		// no_claim=the guest rows are fixtures; guests.count's own rule is tested
		// with minutes-logic
		it("cuts guests to first names everywhere and leaks no surname or contact", async () => {
			const guestRows = await Promise.all(
				[
					["Fay Gomez", "fay.gomez@secret.example", "+15551110001"],
					["Ivy Zedwick", "ivy.zedwick@secret.example", "+15551110002"],
					["Hal Quincy", "hal.quincy@secret.example", "+15551110003"],
				].map(async ([name, email, phone]) => {
					const row = await withGuestPerson({
						clubId: seed.clubId,
						name: name ?? "",
						email,
						phone,
					});
					const [g] = await testDb
						.insert(guests)
						.values(row)
						.returning({ id: guests.id });
					return g?.id ?? "";
				}),
			);
			const [fay, ivy, hal] = guestRows;
			const anaPerson = await seedPerson({ name: "Ana Diaz" });
			const [ana] = await testDb
				.insert(members)
				.values({
					clubId: seed.clubId,
					personId: anaPerson,
					name: "Ana Diaz",
					clubRole: "member",
					status: "active",
				})
				.returning({ id: members.id });

			const [tmDef, spDef] = await testDb
				.insert(roleDefinitions)
				.values([
					{
						clubId: seed.clubId,
						name: "Toastmaster",
						category: "leadership",
						sortOrder: 1,
					},
					{
						clubId: seed.clubId,
						name: "Speaker",
						category: "speaker",
						isSpeakerRole: true,
						sortOrder: 2,
					},
				])
				.returning({ id: roleDefinitions.id });
			const [speech] = await testDb
				.insert(speeches)
				.values({
					guestId: ivy,
					title: "Finding My Voice",
					pathwayPath: "Presentation Mastery",
					projectName: "Ice Breaker",
					projectLevel: "Level 1",
				})
				.returning({ id: speeches.id });
			await testDb.insert(roleSlots).values([
				{
					meetingId: seed.meetingId,
					roleDefinitionId: tmDef?.id ?? "",
					status: "confirmed",
					assignedMemberId: ana?.id,
				},
				{
					meetingId: seed.meetingId,
					roleDefinitionId: spDef?.id ?? "",
					status: "confirmed",
					assignedGuestId: ivy,
					speechId: speech?.id,
				},
			]);
			await testDb.insert(tableTopicsSpeakers).values([
				{ meetingId: seed.meetingId, guestId: fay, sortOrder: 1 },
				{ meetingId: seed.meetingId, memberId: ana?.id, sortOrder: 0 },
			]);
			await testDb.insert(meetingAwards).values({
				meetingId: seed.meetingId,
				category: "best_table_topics",
				guestId: fay,
			});
			const nextId = await addMeeting(day(7));
			await testDb.insert(roleSlots).values({
				meetingId: nextId,
				roleDefinitionId: tmDef?.id ?? "",
				status: "claimed",
				assignedGuestId: hal,
			});

			const data = await loadPublicMeetingRecapData(seed.meetingId, D);

			expect(data?.tableTopics).toEqual(["Ana Diaz", "Fay"]);
			expect(data?.awards).toEqual([
				{ label: "Best Table Topics", name: "Fay" },
			]);
			expect(data?.roles).toEqual([{ label: "Toastmaster", name: "Ana Diaz" }]);
			expect(data?.speeches).toEqual([
				{
					label: "Speaker",
					name: "Ivy",
					title: "Finding My Voice",
					project: "Presentation Mastery · Ice Breaker · Level 1",
				},
			]);
			expect(
				data?.next?.slots.find((s) => s.roleName === "Toastmaster")
					?.assigneeName,
			).toBe("Hal");
			const json = JSON.stringify(data);
			for (const leaked of [
				"Gomez",
				"Zedwick",
				"Quincy",
				"secret.example",
				"+1555111",
			]) {
				expect(json).not.toContain(leaked);
			}
		});

		// protects=a cancelled meeting says so (LOCKED, the shared sentence) and an
		// unfinished one says to complete it (VALIDATION);
		// fails_when=either returns data, or throws a different code or message;
		// no_claim=none beyond protects
		it("throws LOCKED for a cancelled meeting and VALIDATION for a scheduled one", async () => {
			await testDb
				.update(meetings)
				.set({ status: "cancelled" })
				.where(eq(meetings.id, seed.meetingId));
			await expect(
				loadPublicMeetingRecapData(seed.meetingId, D),
			).rejects.toMatchObject({
				code: "LOCKED",
				message: MEETING_CANCELLED_MESSAGE,
			});
			await testDb
				.update(meetings)
				.set({ status: "scheduled" })
				.where(eq(meetings.id, seed.meetingId));
			await expect(
				loadPublicMeetingRecapData(seed.meetingId, D),
			).rejects.toMatchObject({
				code: "VALIDATION",
				message: MEETING_NOT_COMPLETED_MESSAGE,
			});
		});

		// protects=a taken-down club and an unknown meeting answer alike (null);
		// fails_when=an archived club's recap is served;
		// no_claim=none beyond protects
		it("returns null for an archived club and an unknown meeting", async () => {
			await testDb
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, seed.clubId));
			expect(await loadPublicMeetingRecapData(seed.meetingId, D)).toBeNull();
			expect(
				await loadPublicMeetingRecapData(
					"00000000-0000-4000-8000-000000000000",
					D,
				),
			).toBeNull();
		});
	});

	describe("next meeting", () => {
		// protects=next is the first non-cancelled meeting dated today or later,
		// skipping a past scheduled one and a cancelled one;
		// fails_when=the past D-1 or the cancelled D+3 is chosen;
		// no_claim=none beyond protects
		it("(a) picks D+7 over a past scheduled D-1 and a cancelled D+3", async () => {
			await addMeeting(day(-1));
			await addMeeting(day(3), "cancelled");
			await addMeeting(day(7));
			expect(await nextAt()).toEqual(day(7));
		});

		// protects=today counts, by the CLUB-local day;
		// fails_when=a same-day meeting is skipped (the meetingDatePassed filter
		// replaced by an instant comparison or dropped in favour of D+7);
		// no_claim=timezone edge cases beyond one Chicago day
		it("(b) a later meeting on day D itself is next", async () => {
			await addMeeting(day(-1));
			await addMeeting(day(7));
			await addMeeting(day(0, 5));
			expect(await nextAt()).toEqual(day(0, 5));
		});

		// protects=a meeting earlier on day D (club-local) still counts as today;
		// fails_when=the club-local day is not what decides;
		// no_claim=none beyond protects
		it("(b') an earlier-today meeting counts as today", async () => {
			await addMeeting(day(0, -5));
			expect(await nextAt()).toEqual(day(0, -5));
		});

		// protects=no next meeting is null, not a stale one;
		// fails_when=a past or cancelled meeting is offered;
		// no_claim=none beyond protects
		it("(c) is null when nothing non-cancelled is dated D or later", async () => {
			await addMeeting(day(-1));
			await addMeeting(day(3), "cancelled");
			expect(await nextAt()).toBeUndefined();
			expect(
				(await loadPublicMeetingRecapData(seed.meetingId, D))?.next,
			).toBeNull();
		});
	});

	describe("who may draft (the lineup's rule)", () => {
		async function tmodHolder() {
			const personId = await seedPerson({ name: "Tom Master" });
			const [m] = await testDb
				.insert(members)
				.values({
					clubId: seed.clubId,
					personId,
					name: "Tom Master",
					clubRole: "member",
					status: "active",
				})
				.returning({ id: members.id });
			const [def] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: seed.clubId,
					name: "Toastmaster",
					key: "toastmaster_of_the_day",
					category: "leadership",
				})
				.returning({ id: roleDefinitions.id });
			await testDb.insert(roleSlots).values({
				meetingId: seed.meetingId,
				roleDefinitionId: def?.id ?? "",
				status: "confirmed",
				assignedMemberId: m?.id,
			});
			return m?.id ?? null;
		}

		const req = (sessionUserId: string | null, selfMemberId: string | null) =>
			requirePublicMeetingRecapAccess({
				meetingId: seed.meetingId,
				sessionUserId,
				selfMemberId,
			});

		// protects=a plain member cannot read the recap, and hears the RECAP's
		// sentence, not the lineup's; fails_when=they are admitted, or the lineup
		// message leaks through; no_claim=none beyond protects
		it("refuses a plain member with the recap's own message", async () => {
			await expect(req(seed.memberUserId, seed.memberId)).rejects.toThrow(
				MEETING_RECAP_REFUSED_MESSAGE,
			);
		});

		// protects=the three admitted arms; fails_when=any is refused;
		// no_claim=the full truth table lives in lineup-blast-logic's tests
		it("admits an admin, an officer, and the Toastmaster on the self-assert arm", async () => {
			await expect(req(seed.adminUserId, null)).resolves.toBeUndefined();
			await testDb
				.insert(officerTerms)
				.values({ membershipId: seed.memberId, position: "secretary" });
			await expect(req(seed.memberUserId, null)).resolves.toBeUndefined();
			const tmod = await tmodHolder();
			await expect(req(null, tmod)).resolves.toBeUndefined();
		});
	});
});
