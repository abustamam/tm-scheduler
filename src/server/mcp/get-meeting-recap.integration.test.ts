/**
 * DB-backed tests for `get_meeting_recap` (#1761): parity with the builder the
 * Meeting recap sheet uses, the refusals, and the guest boundary at the tool.
 *
 * Card for every test: protects / fails_when / no_claim.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	apiTokens,
	guests,
	meetingAttendance,
	meetingAwards,
	meetings,
	members,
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

const { hashApiToken } = await import("#/server/api-tokens-logic");
const { McpError } = await import("#/server/mcp/errors");
const { getMeetingRecapTool } = await import(
	"#/server/mcp/tools/get-meeting-recap"
);
const { buildMeetingRecap, MEETING_NOT_COMPLETED_MESSAGE } = await import(
	"#/lib/meeting-recap"
);
const { loadPublicMeetingRecapData } = await import(
	"#/server/meeting-recap-logic"
);
const { MEETING_CANCELLED_MESSAGE } = await import(
	"#/lib/meeting-cancellation-notice"
);

async function mintToken(userId: string): Promise<string> {
	const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
	await testDb
		.insert(apiTokens)
		.values({ userId, tokenHash: hashApiToken(raw) });
	return raw;
}

async function expectMcpError(
	p: Promise<unknown>,
	code: string,
	message?: string,
) {
	const err = await p.catch((e: unknown) => e);
	expect(err).toBeInstanceOf(McpError);
	expect((err as InstanceType<typeof McpError>).code).toBe(code);
	if (message !== undefined) {
		expect((err as InstanceType<typeof McpError>).message).toBe(message);
	}
}

const DAY = 24 * 3_600_000;

describe.skipIf(!hasTestDb)("get_meeting_recap (#1761)", () => {
	let seed: SeededClub;
	let other: SeededClub;
	let adminToken: string;
	let memberToken: string;
	let otherAdminToken: string;

	const call = (token: string, meetingId = seed.meetingId) =>
		getMeetingRecapTool.handler({ meetingId }, { rawToken: token }) as Promise<{
			meetingId: string;
			clubId: string;
			subject: string;
			text: string;
			html: string;
		}>;

	beforeEach(async () => {
		seed = await seedClub();
		other = await seedClub();
		adminToken = await mintToken(seed.adminUserId);
		memberToken = await mintToken(seed.memberUserId);
		otherAdminToken = await mintToken(other.adminUserId);
		await testDb
			.update(meetings)
			.set({
				scheduledAt: new Date(Date.now() - 7 * DAY),
				status: "completed",
				theme: "Gratitude",
			})
			.where(eq(meetings.id, seed.meetingId));
	});

	afterEach(async () => {
		await testDb
			.delete(apiTokens)
			.where(
				inArray(apiTokens.userId, [
					seed.adminUserId,
					seed.memberUserId,
					other.adminUserId,
				]),
			);
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
	});

	/** One member and two guests across every recap section. */
	async function seedEverySection() {
		const guestIds = await Promise.all(
			[
				["Fay Gomez", "fay.gomez@secret.example", "+15551110001"],
				["Ivy Zedwick", "ivy.zedwick@secret.example", "+15551110002"],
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
		const [fay, ivy] = guestIds;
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
		const benPerson = await seedPerson({ name: "Ben Lee" });
		const calPerson = await seedPerson({ name: "Cal Ross" });
		const [ben, cal] = await testDb
			.insert(members)
			.values(
				[
					[benPerson, "Ben Lee"],
					[calPerson, "Cal Ross"],
				].map(([personId, name]) => ({
					clubId: seed.clubId,
					personId: personId ?? "",
					name: name ?? "",
					clubRole: "member" as const,
					status: "active" as const,
				})),
			)
			.returning({ id: members.id });
		const [tmDef, spDef, evDef] = await testDb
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
				{
					clubId: seed.clubId,
					name: "Evaluator",
					category: "evaluator",
					sortOrder: 3,
				},
			])
			.returning({ id: roleDefinitions.id });
		const [calSpeech] = await testDb
			.insert(speeches)
			.values({ personId: calPerson, title: "Second Wind" })
			.returning({ id: speeches.id });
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
			{
				meetingId: seed.meetingId,
				roleDefinitionId: spDef?.id ?? "",
				status: "confirmed",
				assignedMemberId: cal?.id,
				speechId: calSpeech?.id,
			},
			{
				meetingId: seed.meetingId,
				roleDefinitionId: evDef?.id ?? "",
				status: "confirmed",
				assignedMemberId: ben?.id,
			},
		]);
		// Roll: three members and two guests present, so the attendance line and
		// its guest welcome render at non-zero counts.
		await testDb.insert(meetingAttendance).values([
			...[ana, ben, cal].map((m) => ({
				meetingId: seed.meetingId,
				memberId: m?.id,
				status: "present" as const,
			})),
			...[fay, ivy].map((g) => ({
				meetingId: seed.meetingId,
				guestId: g,
				status: "present" as const,
			})),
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
		// A next meeting with an open role, so the "next" section renders.
		const [next] = await testDb
			.insert(meetings)
			.values({
				clubId: seed.clubId,
				scheduledAt: new Date(Date.now() + 7 * DAY),
				status: "scheduled",
			})
			.returning({ id: meetings.id });
		await testDb.insert(roleSlots).values({
			meetingId: next?.id ?? "",
			roleDefinitionId: tmDef?.id ?? "",
			status: "open",
		});
	}

	// protects=the tool returns exactly the draft the sheet copies (the same
	// builder over the same loader), for a meeting with every section;
	// fails_when=the tool returns any other subject, text or html;
	// no_claim=the sheet itself is not rendered here; the next-meeting section
	// depends on "now", so the expected value is built in the same instant
	it("returns the builder's subject, text and html for a completed meeting", async () => {
		await seedEverySection();
		const r = await call(adminToken);
		const expected = buildMeetingRecap(
			(await loadPublicMeetingRecapData(seed.meetingId)) ??
				(() => {
					throw new Error("no recap data");
				})(),
		);
		expect(r.meetingId).toBe(seed.meetingId);
		expect(r.clubId).toBe(seed.clubId);
		expect(r.subject).toBe(expected.subject);
		expect(r.text).toBe(expected.text);
		expect(r.html).toBe(expected.html);
		expect(r.text).toContain("Ana Diaz");
		expect(r.text).toContain("Finding My Voice");
		expect(r.text).toContain("Second Wind");
		expect(r.text).toContain("Ben Lee");
		// Seeded: 3 members and 2 guests present.
		expect(r.text).toContain(
			"3 members and 2 guests attended — welcome to our guests!",
		);
	});

	// protects=an unfinished meeting says to complete it and a cancelled one is
	// LOCKED, with the shared sentences;
	// fails_when=either returns a draft or another code or message;
	// no_claim=none beyond protects
	it("refuses a scheduled meeting as VALIDATION and a cancelled one as LOCKED", async () => {
		await testDb
			.update(meetings)
			.set({ status: "scheduled" })
			.where(eq(meetings.id, seed.meetingId));
		await expectMcpError(
			call(adminToken),
			"VALIDATION",
			MEETING_NOT_COMPLETED_MESSAGE,
		);
		await testDb
			.update(meetings)
			.set({ status: "cancelled" })
			.where(eq(meetings.id, seed.meetingId));
		await expectMcpError(call(adminToken), "LOCKED", MEETING_CANCELLED_MESSAGE);
	});

	// protects=an admin of another club cannot read this club's recap, and a
	// plain member is refused;
	// fails_when=either gets a draft;
	// no_claim=the refusal text is authorizeToken's, tested with the other tools
	it("refuses another club's admin and a plain member", async () => {
		await expectMcpError(call(otherAdminToken), "FORBIDDEN");
		await expectMcpError(call(memberToken), "FORBIDDEN");
	});

	// protects=no guest surname, email or phone appears in the tool's text or
	// html (re-asserts the loader's boundary at the tool);
	// fails_when=a guest's full name or contact reaches the result;
	// no_claim=guest rows are fixtures; first names do appear
	it("leaks no guest surname, email or phone", async () => {
		await seedEverySection();
		const r = await call(adminToken);
		expect(r.text).toContain("Fay");
		// Ivy is the guest speaker: proves the surname check is about a rendered guest.
		expect(r.text).toContain("Ivy");
		for (const leaked of ["Gomez", "Zedwick", "secret.example", "+1555111"]) {
			expect(r.text).not.toContain(leaked);
			expect(r.html).not.toContain(leaked);
		}
	});

	// protects=an unknown meeting is refused, not drafted;
	// fails_when=a random id returns data;
	// no_claim=none beyond protects
	it("refuses an unknown meeting", async () => {
		await expectMcpError(call(adminToken, randomUUID()), "NOT_FOUND");
	});
});
