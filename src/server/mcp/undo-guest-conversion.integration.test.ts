/**
 * DB-backed tests for `undo_guest_conversion` (#1736).
 *
 * protects=the preview writes nothing and names the outcome the app's own undo
 * then has, for each of its three outcomes (membership removed, membership kept
 * because an admin changed it, membership reused); the apply needs the hash the
 * preview returned and goes through `applyUndoGuestConversion`; a refusal is a
 * blocking item carrying the writer's own message; an outcome that changed since
 * the preview is PLAN_STALE;
 * fails_when=the preview and the writer decide differently, a stale hash applies,
 * a refusal writes, another club's guest is reachable, or a plain member can
 * call the tool;
 * no_claim=the undo's locks and every one of its refusals, which
 * `guest-pipeline.integration.test.ts` and the `guest-undo-*` suites own.
 */
import { randomUUID } from "node:crypto";
import { count, eq, inArray } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	apiTokens,
	duesPeriods,
	guests,
	memberDues,
	members,
	people,
	roleSlots,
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
		applyUndoGuestConversion: async (
			input: Parameters<typeof real.applyUndoGuestConversion>[0],
		) => {
			const hook = seam.beforeApply;
			seam.beforeApply = null;
			await hook?.();
			return real.applyUndoGuestConversion(input);
		},
	};
});

const { undoGuestConversionTool } = await import(
	"#/server/mcp/tools/undo-guest-conversion"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");
const { applyConvertGuestToMember, applyUndoGuestConversion } = await import(
	"#/server/guest-pipeline-logic"
);
const { applySetMemberStatus } = await import("#/server/members-logic");

const seeded: SeededClub[] = [];
const strayPeople: string[] = [];
afterEach(async () => {
	seam.beforeApply = null;
	for (const s of seeded.splice(0).reverse()) {
		await cleanup(s.clubId, [s.adminUserId, s.memberUserId]);
	}
	const ids = strayPeople.splice(0);
	if (ids.length > 0)
		await testDb.delete(people).where(inArray(people.id, ids));
});

async function tokenFor(userId: string): Promise<string> {
	const raw = `tmk_${randomUUID().replaceAll("-", "")}`;
	await testDb
		.insert(apiTokens)
		.values({ userId, tokenHash: hashApiToken(raw), name: "test" });
	return raw;
}

const undo = (token: string, input: Record<string, unknown>) =>
	undoGuestConversionTool.handler(input, {
		rawToken: token,
		audience: undoGuestConversionTool.audience,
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

async function mkGuest(
	clubId: string,
	name: string,
	extra: { email?: string } = {},
) {
	const [g] = await testDb
		.insert(guests)
		.values(
			await withGuestPerson(
				{ clubId, name, email: extra.email ?? null, stage: "prospect" },
				testDb,
			),
		)
		.returning({ id: guests.id });
	if (!g) throw new Error("seed guest failed");
	return g.id;
}

async function giveSlot(s: SeededClub, guestId: string) {
	await testDb
		.update(roleSlots)
		.set({
			assignedGuestId: guestId,
			assignedMemberId: null,
			status: "claimed",
		})
		.where(eq(roleSlots.id, s.slotId));
	return s.slotId;
}

/** Convert CREATES the membership (no existing member matches). */
async function convertedNew(s: SeededClub, name: string) {
	const guestId = await mkGuest(s.clubId, name);
	const slotId = await giveSlot(s, guestId);
	const res = await applyConvertGuestToMember({
		clubId: s.clubId,
		guestId,
		actorMemberId: s.adminMemberId,
	});
	strayPeople.push(res.personId);
	return { guestId, slotId, membershipId: res.membershipId };
}

/** Convert REUSES a member that already exists (matched on email). */
async function convertedReuse(s: SeededClub, name: string) {
	const email = `reuse-${randomUUID()}@test.example`;
	const [p] = await testDb
		.insert(people)
		.values({ name, email })
		.returning({ id: people.id });
	strayPeople.push(p!.id);
	const [m] = await testDb
		.insert(members)
		.values({ clubId: s.clubId, personId: p!.id, name })
		.returning({ id: members.id });
	const guestId = await mkGuest(s.clubId, name, { email });
	const slotId = await giveSlot(s, guestId);
	const res = await applyConvertGuestToMember({
		clubId: s.clubId,
		guestId,
		actorMemberId: s.adminMemberId,
	});
	expect(res.membershipId).toBe(m!.id);
	return { guestId, slotId, membershipId: m!.id };
}

const guestRow = async (id: string) =>
	(await testDb.select().from(guests).where(eq(guests.id, id)))[0];
const memberRow = async (id: string) =>
	(await testDb.select().from(members).where(eq(members.id, id)))[0];
const holder = async (id: string) =>
	(
		await testDb
			.select({ m: roleSlots.assignedMemberId, g: roleSlots.assignedGuestId })
			.from(roleSlots)
			.where(eq(roleSlots.id, id))
	)[0];
const logCount = async (clubId: string) =>
	Number(
		(
			await testDb
				.select({ n: count() })
				.from(activityLog)
				.where(eq(activityLog.clubId, clubId))
		)[0]?.n ?? 0,
	);

describe.skipIf(!hasTestDb)("undo_guest_conversion (#1736)", () => {
	it("outcome 1: a created, untouched membership is removed and its roles go back, listed; the preview writes nothing", async () => {
		const { s, token } = await setup();
		const c = await convertedNew(s, "Fresh Fran");
		const input = { clubId: s.clubId, guestId: c.guestId };
		const logsBefore = await logCount(s.clubId);

		const p = (await undo(token, input)) as Preview;
		expect(p.applied).toBe(false);
		expect(p.plan.blocking).toEqual([]);
		expect(p.plan.outcome).toBe("membership_removed");
		expect(p.plan.member.id).toBe(c.membershipId);
		expect(
			p.plan.slotsReturned.map((x: { slotId: string }) => x.slotId),
		).toEqual([c.slotId]);
		expect(p.plan.slotsReturned[0].roleName).toEqual(expect.any(String));
		expect(p.plan.willSay.join(" ")).toContain("is removed");
		// The preview wrote nothing, not even its dry run's activity rows.
		expect(await logCount(s.clubId)).toBe(logsBefore);
		expect(await memberRow(c.membershipId)).toBeDefined();
		expect(await holder(c.slotId)).toEqual({ m: c.membershipId, g: null });
		expect((await guestRow(c.guestId))?.stage).toBe("joined");

		const r = (await undo(token, { ...input, planHash: p.planHash })) as {
			applied: boolean;
			membershipDeleted: boolean;
			movedSlotCount: number;
		};
		expect(r.applied).toBe(true);
		// The apply did what the preview said.
		expect(r.membershipDeleted).toBe(true);
		expect(r.movedSlotCount).toBe(p.plan.slotsReturned.length);
		expect(await memberRow(c.membershipId)).toBeUndefined();
		expect(await holder(c.slotId)).toEqual({ m: null, g: c.guestId });
		expect((await guestRow(c.guestId))?.stage).toBe("following_up");
	});

	it("outcome 2: a created membership an admin has since changed stays; only the guest card returns", async () => {
		const { s, token } = await setup();
		const c = await convertedNew(s, "Edited Ed");
		await applySetMemberStatus({
			clubId: s.clubId,
			memberId: c.membershipId,
			status: "inactive",
			actorMemberId: s.adminMemberId,
		});
		const input = { clubId: s.clubId, guestId: c.guestId };
		const p = (await undo(token, input)) as Preview;
		expect(p.plan.blocking).toEqual([]);
		expect(p.plan.outcome).toBe("membership_kept_edited");
		expect(p.plan.statusLeftAs).toBe("inactive");
		expect(p.plan.slotsReturned).toEqual([]);
		expect(p.plan.willSay.join(" ")).toContain("NOT removed");
		expect(p.plan.willSay.join(" ")).toContain("inactive");

		const r = (await undo(token, { ...input, planHash: p.planHash })) as {
			membershipDeleted: boolean;
		};
		expect(r.membershipDeleted).toBe(false);
		expect((await memberRow(c.membershipId))?.status).toBe("inactive");
		const g = await guestRow(c.guestId);
		expect(g?.stage).toBe("following_up");
		expect(g?.convertedMembershipId).toBeNull();
	});

	it("outcome 3: a reused membership stays and the guest is detached; its roles go back", async () => {
		const { s, token } = await setup();
		const c = await convertedReuse(s, "Existing Eve");
		const input = { clubId: s.clubId, guestId: c.guestId };
		const p = (await undo(token, input)) as Preview;
		expect(p.plan.blocking).toEqual([]);
		expect(p.plan.outcome).toBe("membership_reused");
		expect(p.plan.willSay.join(" ")).toContain("stays a member");
		expect(
			p.plan.slotsReturned.map((x: { slotId: string }) => x.slotId),
		).toEqual([c.slotId]);

		const r = (await undo(token, { ...input, planHash: p.planHash })) as {
			membershipDeleted: boolean;
		};
		expect(r.membershipDeleted).toBe(false);
		expect(await memberRow(c.membershipId)).toBeDefined();
		expect(await holder(c.slotId)).toEqual({ m: null, g: c.guestId });
		expect((await guestRow(c.guestId))?.stage).toBe("following_up");
	});

	it("the plan text differs for each of the three outcomes", async () => {
		const { s, token } = await setup();
		const a = await convertedNew(s, "Text Tess");
		const b = await convertedNew(s, "Text Tom");
		await applySetMemberStatus({
			clubId: s.clubId,
			memberId: b.membershipId,
			status: "inactive",
			actorMemberId: s.adminMemberId,
		});
		const c = await convertedReuse(s, "Text Tia");
		const say = async (guestId: string) =>
			(
				(await undo(token, { clubId: s.clubId, guestId })) as Preview
			).plan.willSay.join("\n");
		const texts = [
			await say(a.guestId),
			await say(b.guestId),
			await say(c.guestId),
		];
		expect(new Set(texts).size).toBe(3);
	});

	it("an outcome that changed between preview and apply (the member edited) is PLAN_STALE with a fresh plan, and nothing is written", async () => {
		const { s, token } = await setup();
		const c = await convertedNew(s, "Stale Stan");
		const input = { clubId: s.clubId, guestId: c.guestId };
		const p = (await undo(token, input)) as Preview;
		expect(p.plan.outcome).toBe("membership_removed");
		await applySetMemberStatus({
			clubId: s.clubId,
			memberId: c.membershipId,
			status: "inactive",
			actorMemberId: s.adminMemberId,
		});
		const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (o.ok) return;
		expect(o.code).toBe("PLAN_STALE");
		expect(
			(o.err as { detail: { plan: { outcome: string } } }).detail.plan.outcome,
		).toBe("membership_kept_edited");
		expect(await memberRow(c.membershipId)).toBeDefined();
		expect((await guestRow(c.guestId))?.stage).toBe("joined");
	});

	it("an edit that lands after the tool's hash check but before the writer's locks is caught under the lock and is PLAN_STALE", async () => {
		const { s, token } = await setup();
		const c = await convertedNew(s, "Race Rae");
		const input = { clubId: s.clubId, guestId: c.guestId };
		const p = (await undo(token, input)) as Preview;
		seam.beforeApply = async () => {
			await applySetMemberStatus({
				clubId: s.clubId,
				memberId: c.membershipId,
				status: "inactive",
				actorMemberId: s.adminMemberId,
			});
		};
		const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (o.ok) return;
		expect(o.code).toBe("PLAN_STALE");
		expect(
			(o.err as { detail: { plan: { outcome: string } } }).detail.plan.outcome,
		).toBe("membership_kept_edited");
		// Nothing was undone (the admin's own status edit released the slot).
		expect((await guestRow(c.guestId))?.stage).toBe("joined");
		expect(await memberRow(c.membershipId)).toBeDefined();
		expect((await holder(c.slotId))?.g).toBeNull();
	});

	it("a guest that was never converted is a blocking item, and an apply with its hash writes nothing", async () => {
		const { s, token } = await setup();
		const guestId = await mkGuest(s.clubId, "Never Converted");
		const input = { clubId: s.clubId, guestId };
		const p = (await undo(token, input)) as Preview;
		expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
			"NOT_CONVERTED",
		]);
		const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
	});

	it("a refusal the undo makes (dues on a created membership) comes back as a blocking item with the writer's own message, and the apply writes nothing", async () => {
		const { s, token } = await setup();
		const c = await convertedNew(s, "Dues Dan");
		const [period] = await testDb
			.insert(duesPeriods)
			.values({
				clubId: s.clubId,
				label: `Period ${randomUUID()}`,
				dueDate: new Date(),
			})
			.returning({ id: duesPeriods.id });
		await testDb.insert(memberDues).values({
			membershipId: c.membershipId,
			duesPeriodId: period!.id,
			status: "paid",
		});
		const input = { clubId: s.clubId, guestId: c.guestId };
		const p = (await undo(token, input)) as Preview;
		expect(p.plan.blocking).toHaveLength(1);
		const writerMessage = await applyUndoGuestConversion({
			clubId: s.clubId,
			guestId: c.guestId,
			actorMemberId: s.adminMemberId,
		}).then(
			() => null,
			(e: Error) => e.message,
		);
		expect(writerMessage).toBe(p.plan.blocking[0].message);
		const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
		expect(await memberRow(c.membershipId)).toBeDefined();
	});

	it("another club's guest is refused, and nothing of it is named", async () => {
		const { s, token } = await setup();
		const other = await seedClub();
		seeded.push(other);
		const c = await convertedNew(other, "Other Club Olga");
		const p = (await undo(token, {
			clubId: s.clubId,
			guestId: c.guestId,
		})) as Preview;
		expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
			"GUEST_NOT_IN_CLUB",
		]);
		expect(p.plan.guest).toBeNull();
		expect(p.plan.member).toBeNull();
		const o = await outcome(
			undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
				planHash: p.planHash,
			}),
		);
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.code).toBe("BLOCKED");
		expect((await guestRow(c.guestId))?.stage).toBe("joined");
	});

	it("a plain member's token cannot call it", async () => {
		const { s } = await setup();
		const c = await convertedNew(s, "Member Mel");
		const memberToken = await tokenFor(s.memberUserId);
		const o = await outcome(
			undo(memberToken, { clubId: s.clubId, guestId: c.guestId }),
		);
		expect(o.ok).toBe(false);
		if (!o.ok) expect(o.message).toBe(NOT_OFFICER_MESSAGE);
		expect((await guestRow(c.guestId))?.stage).toBe("joined");
	});
});
