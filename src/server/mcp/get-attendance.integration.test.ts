/**
 * DB-backed tests for `get_attendance` (#1745): a meeting's planned attendance
 * and RSVP'd guests for an officer's agent. Rows and counts must equal what
 * `buildPlanPanel` gives the officer's panel for the same data.
 */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	apiTokens,
	guests,
	meetingAttendancePlan,
	meetingGuestRsvps,
	members,
	roleSlots,
} from "#/db/schema";
import { buildPanelRoleMap, buildPlanPanel } from "#/lib/attendance-panel";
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

const { getAttendanceTool } = await import("#/server/mcp/tools/get-attendance");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");

interface Out {
	counts: Record<string, number>;
	members: {
		memberId: string;
		name: string;
		preferredName: string | null;
		status: string | null;
		assumed: boolean;
		storedStatus: string | null;
		role: string | null;
	}[];
	guests: { guestId: string; name: string; visitNumber: number }[];
}

describe.skipIf(!hasTestDb)("get_attendance (#1745)", () => {
	let seed: SeededClub;
	let token: string;
	let tokens: string[] = [];
	const ids: Record<string, string> = {};
	const PHONE = "+15555550142";
	const EMAIL = "secret-contact@example.test";

	async function tokenFor(userId: string) {
		const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
		await testDb
			.insert(apiTokens)
			.values({ userId, tokenHash: hashApiToken(raw) });
		tokens.push(userId);
		return raw;
	}

	const call = async (t = token, meetingId = seed.meetingId) =>
		(await getAttendanceTool.handler({ meetingId }, { rawToken: t })) as Out;

	async function addMember(name: string, active = true) {
		const [m] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId: await seedPerson({ name, email: EMAIL, phone: PHONE }),
				name,
				status: active ? "active" : "inactive",
			})
			.returning({ id: members.id });
		if (!m) throw new Error("member insert failed");
		ids[name] = m.id;
		return m.id;
	}

	const plan = (
		name: string,
		status: "coming" | "not_coming" | "reached_out",
	) =>
		testDb.insert(meetingAttendancePlan).values({
			memberId: ids[name] as string,
			meetingId: seed.meetingId,
			status,
		});

	const hold = (
		name: string,
		slotIndex: number,
		status: "claimed" | "confirmed",
	) =>
		testDb.insert(roleSlots).values({
			meetingId: seed.meetingId,
			roleDefinitionId: seed.roleDefinitionId,
			slotIndex,
			assignedMemberId: ids[name] as string,
			status,
		});

	beforeEach(async () => {
		tokens = [];
		seed = await seedClub();
		token = await tokenFor(seed.adminUserId);
		for (const n of ["Ann", "Bo", "Cy", "Di", "Ed", "Flo"]) await addMember(n);
		await addMember("Gone", false);
		await plan("Ann", "coming");
		await plan("Bo", "not_coming");
		await plan("Cy", "reached_out");
		await plan("Flo", "reached_out");
		await plan("Gone", "coming");
		// Ed: confirmed role, no answer. Flo: confirmed role, reached out.
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: ids.Ed as string, status: "confirmed" })
			.where(eq(roleSlots.id, seed.slotId));
		await hold("Flo", 1, "confirmed");
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson({
					clubId: seed.clubId,
					name: "Gia Guest",
					email: "gia-secret@example.test",
					phone: "+15555550177",
				}),
			)
			.returning({ id: guests.id });
		if (!g) throw new Error("guest insert failed");
		await testDb.insert(meetingGuestRsvps).values({
			clubId: seed.clubId,
			meetingId: seed.meetingId,
			guestId: g.id,
			clientKey: randomUUID(),
		});
	});

	afterEach(async () => {
		await testDb.delete(apiTokens).where(inArray(apiTokens.userId, tokens));
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	it("rows and counts equal buildPlanPanel's for the same data", async () => {
		// protects=AC1: the tool is the panel's derivation, not a re-derivation
		// fails_when=precedence or counts are recomputed and drift, or a roster/plan read differs
		// no_claim=the panel's own correctness (attendance-panel.test.ts)
		const out = await call();
		const roster = await testDb
			.select({ id: members.id, name: members.name })
			.from(members)
			.where(eq(members.clubId, seed.clubId));
		const active = roster.filter((m) => m.id !== ids.Gone);
		const slots = await testDb
			.select()
			.from(roleSlots)
			.where(eq(roleSlots.meetingId, seed.meetingId));
		const expected = buildPlanPanel({
			roster: active.map((m) => ({ ...m, phone: null, email: null })),
			plan: [
				{ memberId: ids.Ann as string, status: "coming" },
				{ memberId: ids.Bo as string, status: "not_coming" },
				{ memberId: ids.Cy as string, status: "reached_out" },
				{ memberId: ids.Flo as string, status: "reached_out" },
			],
			roleByMemberId: buildPanelRoleMap(
				slots.map((s) => ({
					roleDefinitionId: s.roleDefinitionId,
					slotIndex: s.slotIndex,
					roleName: "Timer",
					status: s.status,
					assigneeId: s.assignedMemberId,
				})),
			),
		});
		expect(
			out.members.map((m) => [
				m.memberId,
				m.name,
				m.status,
				m.assumed,
				m.storedStatus,
				m.role,
			]),
		).toEqual(
			expected.rows.map((r) => [
				r.id,
				r.name,
				r.status,
				r.assumed,
				r.storedStatus !== r.status ? r.storedStatus : null,
				r.role ? r.role.roleName : null,
			]),
		);
		expect(out.counts).toEqual({ ...expected.counts, guests: 1 });
		// Pinned values, so a shared mistake in both sides cannot pass.
		expect(out.counts).toEqual({
			coming: 3, // Ann, Ed (assumed), Flo (assumed)
			notComing: 1,
			reachedOut: 1, // Cy
			noAnswer: 3, // Di, seeded admin, seeded member
			guests: 1,
		});
	});

	it("reads a confirmed role holder as assumed coming, with the stored rung when it differs", async () => {
		// protects=AC2
		// fails_when=a confirmed holder with no answer reads as no answer, or the stored reached_out is hidden
		// no_claim=none beyond protects
		const out = await call();
		const by = (n: string) => out.members.find((m) => m.memberId === ids[n]);
		expect(by("Ed")).toMatchObject({
			status: "coming",
			assumed: true,
			storedStatus: null,
			role: "Timer",
		});
		expect(by("Flo")).toMatchObject({
			status: "coming",
			assumed: true,
			storedStatus: "reached_out",
		});
		expect(by("Ann")).toMatchObject({
			status: "coming",
			assumed: false,
			storedStatus: null,
			role: null,
		});
		expect(by("Di")).toMatchObject({ status: null, assumed: false });
	});

	it("omits a member who left the roster, even with a plan row", async () => {
		// protects=AC3
		// fails_when=the roster read drops its active filter
		// no_claim=none beyond protects
		const out = await call();
		expect(out.members.map((m) => m.memberId)).not.toContain(ids.Gone);
		expect(JSON.stringify(out)).not.toContain("Gone");
	});

	it("lists the RSVP'd guest with a visit number", async () => {
		// protects=guest half of AC1
		// fails_when=guests are dropped or counted without names
		// no_claim=the visit-number rule (guest-rsvp tests)
		const out = await call();
		expect(out.guests).toEqual([
			expect.objectContaining({ name: "Gia Guest", visitNumber: 1 }),
		]);
	});

	it("carries no phone or email for members or guests", async () => {
		// protects=AC4
		// fails_when=a panel row's phone/email passes through, or a guest contact is added
		// no_claim=other PII-shaped fields; the fixtures give phone and email only
		const raw = JSON.stringify(await call());
		for (const secret of [PHONE, EMAIL, "gia-secret", "5555550177"])
			expect(raw).not.toContain(secret);
		expect(raw).not.toMatch(/phone|email|preferredContact/i);
	});

	it("refuses a member and an officer of another club", async () => {
		// protects=AC5
		// fails_when=the audience or the meeting-derived club check is dropped
		// no_claim=the route-level sweep (mcp-member-audience.integration.test.ts)
		const memberTok = await tokenFor(seed.memberUserId);
		await expect(call(memberTok)).rejects.toThrow(NOT_OFFICER_MESSAGE);
		const other = await seedClub();
		try {
			const otherTok = await tokenFor(other.adminUserId);
			await expect(call(otherTok)).rejects.toThrow(NOT_OFFICER_MESSAGE);
		} finally {
			await testDb
				.delete(apiTokens)
				.where(eq(apiTokens.userId, other.adminUserId));
			await cleanup(other.clubId, [other.adminUserId, other.memberUserId]);
		}
	});

	it("writes nothing", async () => {
		// protects=read-only contract
		// fails_when=the read touches the plan table
		// no_claim=tables the tool does not read
		const snapshot = async () => ({
			plan: (
				await testDb
					.select()
					.from(meetingAttendancePlan)
					.where(eq(meetingAttendancePlan.meetingId, seed.meetingId))
					.orderBy(meetingAttendancePlan.memberId)
			).map((r) => JSON.stringify(r)),
			slots: (
				await testDb
					.select()
					.from(roleSlots)
					.where(eq(roleSlots.meetingId, seed.meetingId))
					.orderBy(roleSlots.id)
			).map((r) => JSON.stringify(r)),
			rsvps: (
				await testDb
					.select()
					.from(meetingGuestRsvps)
					.where(eq(meetingGuestRsvps.meetingId, seed.meetingId))
					.orderBy(meetingGuestRsvps.id)
			).map((r) => JSON.stringify(r)),
			roster: (
				await testDb
					.select()
					.from(members)
					.where(eq(members.clubId, seed.clubId))
					.orderBy(members.id)
			).map((r) => JSON.stringify(r)),
		});
		const before = await snapshot();
		expect(before.plan.length).toBeGreaterThan(0);
		await call();
		expect(await snapshot()).toEqual(before);
	});

	it("reads a claimed but unconfirmed role as held, not assumed coming", async () => {
		// protects=AC2 (role field without assumption)
		// fails_when=an unconfirmed claim is treated as confirmed, or its role is hidden
		// no_claim=none beyond protects
		await addMember("Gus");
		await hold("Gus", 2, "claimed");
		const out = await call();
		const g = out.members.find((m) => m.memberId === ids.Gus);
		expect(g).toMatchObject({ role: "Timer", assumed: false, status: null });
	});

	it("carries the goes-by name beside the name", async () => {
		// protects=item 2: the panel's name
		// fails_when=preferredName is dropped from the rows
		// no_claim=the coalesce rule (meeting-contacts tests)
		await testDb
			.update(members)
			.set({ preferredName: "Annie" })
			.where(eq(members.id, ids.Ann as string));
		const out = await call();
		const by = (n: string) => out.members.find((m) => m.memberId === ids[n]);
		expect(by("Ann")).toMatchObject({ name: "Ann", preferredName: "Annie" });
		expect(by("Bo")?.preferredName).toBeNull();
	});
});
