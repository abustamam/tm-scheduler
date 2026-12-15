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
import {
	apiTokens,
	guests,
	meetings,
	members,
	roleSlots,
	speeches,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

// A seam for the race the tool's own hash check cannot see: `beforeApply` runs
// after that check and before the writer takes its locks.
const seam = vi.hoisted(() => ({
	beforeApply: null as null | (() => Promise<void>),
}));
vi.mock("#/server/guest-pipeline-logic", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("#/server/guest-pipeline-logic")>();
	return {
		...real,
		applyUnlinkGuestFromMember: async (
			input: Parameters<typeof real.applyUnlinkGuestFromMember>[0],
		) => {
			const hook = seam.beforeApply;
			seam.beforeApply = null;
			await hook?.();
			return real.applyUnlinkGuestFromMember(input);
		},
	};
});

const { unlinkGuestTool } = await import("#/server/mcp/tools/unlink-guest");
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");
const {
	applyConvertGuestToMember,
	applyLinkGuestToMember,
	applyUnlinkGuestFromMember,
} = await import("#/server/guest-pipeline-logic");

const seeded: SeededClub[] = [];
afterEach(async () => {
	seam.beforeApply = null;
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

	it("a slot the member made their own since the link is left alone in the plan, and the apply leaves it (#1850)", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Owned Slot");
		const kept = await mkSlot(s, guestId, 20);
		const own = await mkSlot(s, guestId, 10);
		await link(s, guestId);
		const [m] = await testDb
			.select({ personId: members.personId })
			.from(members)
			.where(eq(members.id, s.memberId));
		const [sp] = await testDb
			.insert(speeches)
			.values({ personId: m!.personId, title: "Mine" })
			.returning({ id: speeches.id });
		await testDb
			.update(roleSlots)
			.set({ speechId: sp!.id })
			.where(eq(roleSlots.id, own));
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(
			p.plan.slotsReturned.map((x: { slotId: string }) => x.slotId),
		).toEqual([kept]);
		expect(
			p.plan.slotsLeftAlone.map((x: { slotId: string }) => x.slotId),
		).toEqual([own]);
		const r = (await unlink(token, { ...input, planHash: p.planHash })) as {
			movedSlotCount: number;
		};
		expect(r.movedSlotCount).toBe(1);
		expect(await holder(kept)).toEqual({ m: null, g: guestId });
		expect(await holder(own)).toEqual({ m: s.memberId, g: null });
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
		// Never linked: the guest is exactly as it was.
		expect((await guestRow(guestId))?.convertedMembershipId).toBeNull();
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

	it("an unlink and re-link to another member between the hash check and the lock is PLAN_STALE; the new link is untouched", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Relinked Rae");
		const a = await mkSlot(s, guestId, 10);
		await link(s, guestId);
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		seam.beforeApply = async () => {
			await applyUnlinkGuestFromMember({
				clubId: s.clubId,
				guestId,
				actorMemberId: s.adminMemberId,
			});
			await applyLinkGuestToMember({
				clubId: s.clubId,
				guestId,
				memberId: s.adminMemberId,
				actorMemberId: s.adminMemberId,
			});
		};
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (o.ok) return;
		expect(o.code).toBe("PLAN_STALE");
		const detail = (
			o.err as {
				detail: { plan: { member: { id: string } }; planHash: string };
			}
		).detail;
		expect(detail.plan.member.id).toBe(s.adminMemberId);
		expect(detail.planHash).not.toBe(p.planHash);
		// Member B's link was not reversed.
		const g = await guestRow(guestId);
		expect(g?.convertedMembershipId).toBe(s.adminMemberId);
		expect(g?.stage).toBe("joined");
		expect(await holder(a)).toEqual({ m: s.adminMemberId, g: null });
	});

	it("the writer's beforeWrite throw aborts the unlink with nothing written", async () => {
		const { s } = await setup();
		const guestId = await mkGuest(s.clubId, "Abort Abe");
		const a = await mkSlot(s, guestId, 10);
		await link(s, guestId);
		await expect(
			applyUnlinkGuestFromMember({
				clubId: s.clubId,
				guestId,
				actorMemberId: s.adminMemberId,
				beforeWrite: async () => {
					throw new Error("stop");
				},
			}),
		).rejects.toThrow("stop");
		expect((await guestRow(guestId))?.stage).toBe("joined");
		expect(await holder(a)).toEqual({ m: s.memberId, g: null });
	});

	// The preview and the apply decide through ONE set of predicates; this is the
	// guard that they stay a complement (CODING_STANDARDS "EXACT COMPLEMENT").
	type Shape = "held" | "reassigned" | "unassigned";
	type SpeechAt = "none" | "returned" | "leftAlone";
	const matrix: {
		name: string;
		slots: Shape[];
		speech: SpeechAt;
		email: boolean;
		note: boolean;
	}[] = [
		{
			name: "all held",
			slots: ["held", "held"],
			speech: "none",
			email: false,
			note: false,
		},
		{
			name: "one reassigned",
			slots: ["held", "reassigned"],
			speech: "none",
			email: false,
			note: false,
		},
		{
			name: "one unassigned",
			slots: ["held", "unassigned"],
			speech: "none",
			email: false,
			note: false,
		},
		{
			name: "all gone",
			slots: ["reassigned", "unassigned"],
			speech: "none",
			email: false,
			note: false,
		},
		{
			name: "speech on a returned slot",
			slots: ["held", "reassigned"],
			speech: "returned",
			email: false,
			note: false,
		},
		{
			name: "speech on a slot left alone",
			slots: ["held", "reassigned"],
			speech: "leftAlone",
			email: false,
			note: false,
		},
		{
			name: "speech on a slot left unassigned",
			slots: ["held", "unassigned"],
			speech: "leftAlone",
			email: false,
			note: false,
		},
		{
			name: "pre-link email, no note",
			slots: ["held"],
			speech: "none",
			email: true,
			note: false,
		},
		{
			name: "pre-link email, existing note",
			slots: ["held"],
			speech: "none",
			email: true,
			note: true,
		},
		{
			name: "no email, existing note",
			slots: ["held"],
			speech: "none",
			email: false,
			note: true,
		},
	];
	it.each(matrix)("preview then apply move exactly the same: $name", async ({
		slots,
		speech,
		email,
		note,
	}) => {
		const { s, token } = await setup();
		const addr = `pre-${randomUUID()}@example.com`;
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: s.clubId,
						name: "Matrix Mia",
						...(email ? { email: addr } : {}),
					},
					testDb,
				),
			)
			.returning({ id: guests.id });
		const guestId = g!.id;
		const slotIds: string[] = [];
		for (const [i] of slots.entries()) {
			slotIds.push(await mkSlot(s, guestId, 20 - i));
		}
		const [sp] = await testDb
			.insert(speeches)
			.values({ guestId, title: "Matrix speech" })
			.returning({ id: speeches.id });
		await link(s, guestId);
		for (const [i, shape] of slots.entries()) {
			if (shape === "reassigned") {
				await testDb
					.update(roleSlots)
					.set({ assignedMemberId: s.adminMemberId })
					.where(eq(roleSlots.id, slotIds[i]!));
			} else if (shape === "unassigned") {
				await testDb
					.update(roleSlots)
					.set({ assignedMemberId: null, status: "open" })
					.where(eq(roleSlots.id, slotIds[i]!));
			}
		}
		if (speech !== "none") {
			const idx = slots.findIndex((x) =>
				speech === "returned" ? x === "held" : x !== "held",
			);
			await testDb
				.update(roleSlots)
				.set({ speechId: sp!.id })
				.where(eq(roleSlots.id, slotIds[idx]!));
		}
		if (note) {
			await testDb
				.update(guests)
				.set({ bookEmail: "note@example.com" })
				.where(eq(guests.id, guestId));
		}
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		const listed: string[] = p.plan.slotsReturned.map(
			(x: { slotId: string }) => x.slotId,
		);
		const left: string[] = p.plan.slotsLeftAlone.map(
			(x: { slotId: string }) => x.slotId,
		);
		const heldIds = slotIds.filter((_, i) => slots[i] === "held");
		expect([...listed].sort()).toEqual([...heldIds].sort());
		expect([...left].sort()).toEqual(
			slotIds.filter((_, i) => slots[i] !== "held").sort(),
		);
		const speechBefore = await testDb
			.select({ g: speeches.guestId, p: speeches.personId })
			.from(speeches)
			.where(eq(speeches.id, sp!.id));

		const r = (await unlink(token, { ...input, planHash: p.planHash })) as {
			movedSlotCount: number;
		};

		// Slots: the apply moved exactly the listed ones.
		const movedNow: string[] = [];
		for (const id of slotIds) {
			if ((await holder(id))?.g === guestId) movedNow.push(id);
		}
		expect([...movedNow].sort()).toEqual([...listed].sort());
		expect(r.movedSlotCount).toBe(listed.length);
		// Speeches: back with the guest iff the plan counted it.
		const [after] = await testDb
			.select({ g: speeches.guestId, p: speeches.personId })
			.from(speeches)
			.where(eq(speeches.id, sp!.id));
		const movedSpeech = speechBefore[0]?.g === null && after?.g === guestId;
		expect(movedSpeech).toBe(p.plan.speechesReturned === 1);
		expect(p.plan.speechesReturned).toBe(speech === "leftAlone" ? 0 : 1);
		// The note: filled only when the preview said so.
		const row = await guestRow(guestId);
		expect(p.plan.willSay.join(" ").includes("unconfirmed note")).toBe(
			email && !note,
		);
		expect(row?.bookEmail).toBe(
			note ? "note@example.com" : email ? addr : null,
		);
	});

	it("the plan names the speeches, and a swapped speech with the same count is PLAN_STALE", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Speech Swap");
		const [one] = await testDb
			.insert(speeches)
			.values({ guestId, title: "One" })
			.returning({ id: speeches.id });
		const [two] = await testDb
			.insert(speeches)
			.values({ guestId, title: "Two" })
			.returning({ id: speeches.id });
		await link(s, guestId);
		const [m] = await testDb
			.insert(meetings)
			.values({
				clubId: s.clubId,
				scheduledAt: new Date(),
				status: "scheduled",
			})
			.returning({ id: meetings.id });
		const [held] = await testDb
			.insert(roleSlots)
			.values({
				meetingId: m!.id,
				roleDefinitionId: s.roleDefinitionId,
				assignedMemberId: s.memberId,
				speechId: one!.id,
				status: "claimed",
			})
			.returning({ id: roleSlots.id });
		// "One" sits on a slot the member holds, so only "two" goes back.
		const input = { clubId: s.clubId, guestId };
		const p = (await unlink(token, input)) as Preview;
		expect(p.plan.speechIds).toEqual([two!.id]);
		expect(p.plan.speechesReturned).toBe(1);
		// Swap: "one" is freed, "two" is attached. Still one speech goes back.
		await testDb
			.update(roleSlots)
			.set({ speechId: two!.id })
			.where(eq(roleSlots.id, held!.id));
		const o = await outcome(unlink(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (o.ok) return;
		expect(o.code).toBe("PLAN_STALE");
		expect(
			(o.err as { detail: { plan: { speechIds: string[] } } }).detail.plan
				.speechIds,
		).toEqual([one!.id]);
	});
});
