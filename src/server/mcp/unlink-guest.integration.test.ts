/**
 * DB-backed tests for `unlink_guest` (#1741).
 *
 * protects=the preview writes nothing and lists exactly the slots and speeches
 * the app's own unlink then moves; the apply needs the hash the preview
 * returned; a refusal is a blocking item and an apply against it writes nothing;
 * fails_when=the preview and the unlink read different records, a stale hash
 * applies, a refusal writes, or a plain member can call the tool;
 * no_claim=the unlink writer's locks and internals, which
 * `guest-pipeline.integration.test.ts` owns.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiTokens, guests, meetings, roleSlots, speeches } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { unlinkGuestTool } = await import("#/server/mcp/tools/unlink-guest");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");
const { applyConvertGuestToMember, applyLinkGuestToMember } = await import(
	"#/server/guest-pipeline-logic"
);

const seeded: SeededClub[] = [];
afterEach(async () => {
	for (const s of seeded.splice(0).reverse()) {
		await cleanup(s.clubId, [s.adminUserId, s.memberUserId]);
	}
});

async function tokenFor(userId: string): Promise<string> {
	const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
	await testDb
		.insert(apiTokens)
		.values({ userId, tokenHash: hashApiToken(raw), name: "test" });
	return raw;
}

const unlink = (token: string, input: Record<string, unknown>) =>
	unlinkGuestTool.handler(input, {
		rawToken: token,
		audience: unlinkGuestTool.audience,
	});

async function outcome(p: Promise<unknown>) {
	try {
		return { ok: true as const, value: await p };
	} catch (e) {
		const err = e as { code?: string; message: string; detail?: unknown };
		return { ok: false as const, code: err.code, message: err.message, err };
	}
}

interface Preview {
	applied: boolean;
	planHash: string;
	// biome-ignore lint/suspicious/noExplicitAny: the plan is asserted field by field
	plan: any;
}

async function setup() {
	const s = await seedClub();
	seeded.push(s);
	return { s, token: await tokenFor(s.adminUserId) };
}

async function mkGuest(clubId: string, name: string) {
	const [g] = await testDb
		.insert(guests)
		.values(await withGuestPerson({ clubId, name }, testDb))
		.returning({ id: guests.id });
	if (!g) throw new Error("seed guest failed");
	return g.id;
}

async function mkSlot(s: SeededClub, guestId: string, daysAgo: number) {
	const [m] = await testDb
		.insert(meetings)
		.values({
			clubId: s.clubId,
			scheduledAt: new Date(Date.now() - daysAgo * 86_400_000),
			status: "scheduled",
		})
		.returning({ id: meetings.id });
	const [slot] = await testDb
		.insert(roleSlots)
		.values({
			meetingId: m!.id,
			roleDefinitionId: s.roleDefinitionId,
			assignedGuestId: guestId,
			status: "claimed",
		})
		.returning({ id: roleSlots.id });
	return slot!.id;
}

const link = (s: SeededClub, guestId: string) =>
	applyLinkGuestToMember({
		clubId: s.clubId,
		guestId,
		memberId: s.memberId,
		actorMemberId: s.adminMemberId,
	});

const guestRow = async (id: string) =>
	(await testDb.select().from(guests).where(eq(guests.id, id)))[0];
const holder = async (id: string) =>
	(
		await testDb
			.select({
				m: roleSlots.assignedMemberId,
				g: roleSlots.assignedGuestId,
			})
			.from(roleSlots)
			.where(eq(roleSlots.id, id))
	)[0];

describe.skipIf(!hasTestDb)("unlink_guest (#1741)", () => {
	it("previews without writing, lists the slots and speeches, and the apply moves exactly them", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Linked Lena");
		const a = await mkSlot(s, guestId, 20);
		const b = await mkSlot(s, guestId, 10);
		await testDb.insert(speeches).values({ guestId, title: "Ice Breaker" });
		await link(s, guestId);
		const input = { clubId: s.clubId, guestId };

		const p = (await unlink(token, input)) as Preview;
		expect(p.applied).toBe(false);
		expect(p.plan.blocking).toEqual([]);
		expect(p.plan.member.id).toBe(s.memberId);
		expect(
			p.plan.slotsReturned.map((x: { slotId: string }) => x.slotId),
		).toEqual([a, b]);
		expect(p.plan.slotsReturned[0].roleName).toEqual(expect.any(String));
		expect(p.plan.slotsReturned[0].meetingDate).toEqual(expect.any(String));
		expect(p.plan.slotsLeftAlone).toEqual([]);
		expect(p.plan.speechesReturned).toBe(1);
		// The preview wrote nothing.
		expect((await guestRow(guestId))?.stage).toBe("joined");
		expect(await holder(a)).toEqual({ m: s.memberId, g: null });

		const r = (await unlink(token, { ...input, planHash: p.planHash })) as {
			applied: boolean;
			movedSlotCount: number;
		};
		expect(r.applied).toBe(true);
		expect(r.movedSlotCount).toBe(2);
		expect(await holder(a)).toEqual({ m: null, g: guestId });
		expect(await holder(b)).toEqual({ m: null, g: guestId });
		const g = await guestRow(guestId);
		expect(g?.stage).toBe("following_up");
		expect(g?.convertedMembershipId).toBeNull();
		const [sp] = await testDb
			.select({ guestId: speeches.guestId })
			.from(speeches)
			.where(eq(speeches.guestId, guestId));
		expect(sp?.guestId).toBe(guestId);
	});

	it("a guest linked while holding nothing previews and applies cleanly, and the plan says nothing moves", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Empty Hands");
		await link(s, guestId);
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(p.plan.slotsReturned).toEqual([]);
		expect(p.plan.speechesReturned).toBe(0);
		expect(p.plan.willSay.join(" ")).toContain("Nothing moves");
		const r = (await unlink(token, { ...input, planHash: p.planHash })) as {
			applied: boolean;
			movedSlotCount: number;
		};
		expect(r.applied).toBe(true);
		expect(r.movedSlotCount).toBe(0);
		expect((await guestRow(guestId))?.stage).toBe("following_up");
	});

	it("a recorded slot the member no longer holds is listed as left alone, and the apply leaves it", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Partly Moved");
		const kept = await mkSlot(s, guestId, 20);
		const gone = await mkSlot(s, guestId, 10);
		await link(s, guestId);
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: s.adminMemberId })
			.where(eq(roleSlots.id, gone));
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(
			p.plan.slotsReturned.map((x: { slotId: string }) => x.slotId),
		).toEqual([kept]);
		expect(
			p.plan.slotsLeftAlone.map((x: { slotId: string }) => x.slotId),
		).toEqual([gone]);
		await unlink(token, { ...input, planHash: p.planHash });
		expect(await holder(kept)).toEqual({ m: null, g: guestId });
		expect(await holder(gone)).toEqual({ m: s.adminMemberId, g: null });
	});

	it("a listed slot that changed hands since the preview is PLAN_STALE with a fresh plan, and nothing is written", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Stale Sam");
		const a = await mkSlot(s, guestId, 20);
		await link(s, guestId);
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: s.adminMemberId })
			.where(eq(roleSlots.id, a));
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (o.ok) return;
		expect(o.code).toBe("PLAN_STALE");
		expect(
			(o.err as { detail: { plan: { slotsLeftAlone: unknown[] } } }).detail.plan
				.slotsLeftAlone,
		).toHaveLength(1);
		expect((await guestRow(guestId))?.stage).toBe("joined");
		expect(await holder(a)).toEqual({ m: s.adminMemberId, g: null });
	});

	it("a guest that is not linked is a blocking item, and an apply with its hash writes nothing", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Never Linked");
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
			"NOT_LINKED",
		]);
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
		expect((await guestRow(guestId))?.stage).not.toBe("following_up");
	});

	it("a guest converted for real is a blocking item that says to undo the conversion", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Real Convert");
		const slot = await mkSlot(s, guestId, 5);
		await applyConvertGuestToMember({
			clubId: s.clubId,
			guestId,
			actorMemberId: s.adminMemberId,
		});
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
			"CONVERTED_FOR_REAL",
		]);
		expect(p.plan.blocking[0].message).toContain("Undo the conversion");
		const before = await holder(slot);
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
		expect(await holder(slot)).toEqual(before);
		expect((await guestRow(guestId))?.stage).toBe("joined");
	});

	it("another club's guest is a blocking item and is not touched", async () => {
		const { s, token } = await setup();
		const other = await seedClub();
		seeded.push(other);
		const guestId = await mkGuest(other.clubId, "Other Club Olive");
		await link(other, guestId);
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
			"GUEST_NOT_IN_CLUB",
		]);
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
		expect((await guestRow(guestId))?.stage).toBe("joined");
	});

	it("a member-audience token cannot call it", async () => {
		const { s } = await setup();
		const guestId = await mkGuest(s.clubId, "Member Caller");
		await link(s, guestId);
		const memberToken = await tokenFor(s.memberUserId);
		const o = await outcome(unlink(memberToken, { clubId: s.clubId, guestId }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.message).toBe(NOT_OFFICER_MESSAGE);
		expect((await guestRow(guestId))?.stage).toBe("joined");
	});
});
