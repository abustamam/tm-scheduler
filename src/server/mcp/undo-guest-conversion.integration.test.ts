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
	clubs,
	duesPeriods,
	guests,
	meetingAttendancePlan,
	meetingAwards,
	meetingCandidateDisqualifications,
	meetings,
	meetingTimings,
	meetingVoteSessions,
	meetingVotes,
	memberDues,
	members,
	people,
	roleDefinitions,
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
	// Replaces the writer: what it throws when it loses a race this file cannot
	// stage for real (the guest's pointer moving between its peek and its lock).
	failWith: null as null | (() => Error),
	// Runs right after the tool's `beforeWrite` re-check passed, inside the
	// writer's transaction: the window only the report-time comparison covers.
	afterBeforeWrite: null as null | (() => Promise<void>),
}));
vi.mock("#/server/guest-pipeline-logic", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("#/server/guest-pipeline-logic")>();
	return {
		...real,
		applyUndoGuestConversion: async (
			input: Parameters<typeof real.applyUndoGuestConversion>[0],
			opts?: Parameters<typeof real.applyUndoGuestConversion>[1],
		) => {
			const hook = seam.beforeApply;
			seam.beforeApply = null;
			await hook?.();
			const fail = seam.failWith;
			seam.failWith = null;
			if (fail) throw fail();
			const after = seam.afterBeforeWrite;
			seam.afterBeforeWrite = null;
			const wrapped =
				after && input.beforeWrite
					? {
							...input,
							beforeWrite: async (
								tx: Parameters<typeof input.beforeWrite>[0],
							) => {
								await input.beforeWrite?.(tx);
								await after();
							},
						}
					: input;
			return real.applyUndoGuestConversion(wrapped, opts);
		},
	};
});

const { undoGuestConversionTool } = await import(
	"#/server/mcp/tools/undo-guest-conversion"
);
const { hashApiToken } = await import("#/server/api-tokens-logic");
const { NOT_OFFICER_MESSAGE } = await import("#/server/mcp/authz-logic");
const {
	applyConvertGuestToMember,
	applyUndoGuestConversion,
	previewUndoGuestConversion,
	UNDO_GUEST_NOT_FOUND_MESSAGE,
	UndoRefusal,
	undoRefusalCode,
} = await import("#/server/guest-pipeline-logic");
const { RECORD_CHANGED_MESSAGE } = await import("#/server/guests-logic");
const { applyMemberMerge, applySetMemberStatus } = await import(
	"#/server/members-logic"
);

const seeded: SeededClub[] = [];
const strayPeople: string[] = [];
afterEach(async () => {
	seam.beforeApply = null;
	seam.failWith = null;
	seam.afterBeforeWrite = null;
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
		expect(p.plan.willSay.join(" ")).toContain("membership stays");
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

// -----------------------------------------------------------------------
// Fix round 1: every plan branch runs the real convert, mutate, preview,
// apply path. (A) released roles, (B) roles that do not go back, (C) every
// willSay sentence and refusal code, (D) lost races, (E) the club's day.
// -----------------------------------------------------------------------

const sayOf = (p: Preview) => (p.plan.willSay as string[]).join("\n");
const slotIdsOf = (list: { slotId: string }[]) => list.map((x) => x.slotId);

/** A lapsed member the conversion WOKE (matched on email), holding one
 *  recorded role the guest held. */
async function convertedWoken(
	s: SeededClub,
	name: string,
	fields: {
		status: "inactive" | "former";
		endedAt?: string;
		clubRole?: "admin" | "member";
	},
) {
	const email = `woken-${randomUUID()}@test.example`;
	const [p] = await testDb
		.insert(people)
		.values({ name, email })
		.returning({ id: people.id });
	strayPeople.push(p!.id);
	const [m] = await testDb
		.insert(members)
		.values({
			clubId: s.clubId,
			personId: p!.id,
			name,
			status: fields.status,
			endedAt: fields.endedAt ?? null,
			clubRole: fields.clubRole ?? "member",
		})
		.returning({ id: members.id });
	const guestId = await mkGuest(s.clubId, name, { email });
	const slotId = await giveSlot(s, guestId);
	await applyConvertGuestToMember({
		clubId: s.clubId,
		guestId,
		actorMemberId: s.adminMemberId,
		confirmedEmail: email,
	});
	return { guestId, slotId, membershipId: m!.id };
}

/** An upcoming role the member holds now, which the conversion never moved. */
async function holdNewSlot(s: SeededClub, membershipId: string, index = 5) {
	const [row] = await testDb
		.insert(roleSlots)
		.values({
			meetingId: s.meetingId,
			roleDefinitionId: s.roleDefinitionId,
			slotIndex: index,
			assignedMemberId: membershipId,
			status: "claimed",
		})
		.returning({ id: roleSlots.id });
	return row!.id;
}

async function slotRow(id: string) {
	return (await testDb.select().from(roleSlots).where(eq(roleSlots.id, id)))[0];
}

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: roles the undo empties (fix round 1, A)",
	() => {
		it("a woken member's upcoming roles are listed, hashed and emptied; the wording no longer says they stay a member", async () => {
			const { s, token } = await setup();
			const c = await convertedWoken(s, "Wake Wanda", {
				status: "inactive",
			});
			const extra = await holdNewSlot(s, c.membershipId);
			const input = { clubId: s.clubId, guestId: c.guestId };

			const p = (await undo(token, input)) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(p.plan.outcome).toBe("membership_reused");
			expect(slotIdsOf(p.plan.slotsReleased)).toEqual([extra]);
			expect(slotIdsOf(p.plan.slotsReturned)).toEqual([c.slotId]);
			const say = sayOf(p);
			expect(say).toContain("goes back to inactive");
			expect(say).toContain("EMPTIES the 1 upcoming role");
			expect(say).not.toContain("stays a member");
			// A preview writes nothing: the slot is still the member's.
			expect((await slotRow(extra))?.assignedMemberId).toBe(c.membershipId);

			const r = (await undo(token, { ...input, planHash: p.planHash })) as {
				applied: boolean;
			};
			expect(r.applied).toBe(true);
			const after = await slotRow(extra);
			expect(after?.assignedMemberId).toBeNull();
			expect(after?.status).toBe("open");
			expect((await memberRow(c.membershipId))?.status).toBe("inactive");
		});

		it("a role the member takes AFTER the preview changes the plan: PLAN_STALE, and the role is not emptied", async () => {
			const { s, token } = await setup();
			const c = await convertedWoken(s, "Wake Walt", { status: "inactive" });
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.slotsReleased).toEqual([]);

			const late = await holdNewSlot(s, c.membershipId);
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("PLAN_STALE");
			const fresh = (
				o.err as { detail: { plan: { slotsReleased: { slotId: string }[] } } }
			).detail.plan;
			expect(slotIdsOf(fresh.slotsReleased)).toEqual([late]);
			// Nothing was written: the role is still held, the guest still joined.
			expect((await slotRow(late))?.assignedMemberId).toBe(c.membershipId);
			expect((await guestRow(c.guestId))?.stage).toBe("joined");
			expect((await memberRow(c.membershipId))?.status).toBe("active");
		});

		it("a restore to former also names the attendance-plan answers it deletes, and they are hashed", async () => {
			const { s, token } = await setup();
			const c = await convertedWoken(s, "Wake Fay", {
				status: "former",
				endedAt: "2020-01-15",
			});
			await testDb.insert(meetingAttendancePlan).values({
				memberId: c.membershipId,
				meetingId: s.meetingId,
				status: "not_coming",
			});
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.planRowsDeleted).toBe(1);
			expect(sayOf(p)).toContain("goes back to former");
			expect(sayOf(p)).toContain("deletes 1 of Wake Fay's attendance-plan");

			await undo(token, { ...input, planHash: p.planHash });
			const rows = await testDb
				.select({ id: meetingAttendancePlan.id })
				.from(meetingAttendancePlan)
				.where(eq(meetingAttendancePlan.memberId, c.membershipId));
			expect(rows).toEqual([]);
		});

		it("a restored club role is named", async () => {
			const { s, token } = await setup();
			const c = await convertedWoken(s, "Wake Ada", {
				status: "inactive",
				clubRole: "admin",
			});
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
			})) as Preview;
			expect(sayOf(p)).toContain("club role (back to admin)");
			expect(sayOf(p)).toContain("status (back to inactive)");
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: roles that do not go back (fix round 1, B)",
	() => {
		it("a role that changes after the tool's re-check but before the write is caught at report time: PLAN_STALE, nothing written", async () => {
			const { s, token } = await setup();
			const c = await convertedReuse(s, "Window Wes");
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(slotIdsOf(p.plan.slotsReturned)).toEqual([c.slotId]);
			// After `beforeWrite` agreed with the plan, the recorded role is opened,
			// so the real move-back would hand the guest nothing.
			seam.afterBeforeWrite = async () => {
				await testDb
					.update(roleSlots)
					.set({ assignedMemberId: null, status: "open" })
					.where(eq(roleSlots.id, c.slotId));
			};
			const before = await logCount(s.clubId);
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("PLAN_STALE");
			const fresh = (
				o.err as { detail: { plan: { slotsReturned: unknown[] } } }
			).detail.plan;
			expect(fresh.slotsReturned).toEqual([]);
			// The transaction rolled back: still joined, the role not handed over,
			// and no activity row written.
			expect((await guestRow(c.guestId))?.stage).toBe("joined");
			expect((await holder(c.slotId))?.g).toBeNull();
			expect(await logCount(s.clubId)).toBe(before);
		});

		it("a recorded role someone else holds now is not listed and not counted; reassigning it after the preview is PLAN_STALE", async () => {
			const { s, token } = await setup();
			const c = await convertedReuse(s, "Moved Mo");
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(slotIdsOf(p.plan.slotsReturned)).toEqual([c.slotId]);

			// Between preview and apply the role is given to somebody else.
			await testDb
				.update(roleSlots)
				.set({ assignedMemberId: s.memberId })
				.where(eq(roleSlots.id, c.slotId));
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("PLAN_STALE");
			const fresh = (
				o.err as { detail: { plan: { slotsReturned: unknown[] } } }
			).detail.plan;
			expect(fresh.slotsReturned).toEqual([]);
			expect((await guestRow(c.guestId))?.stage).toBe("joined");
			expect((await holder(c.slotId))?.m).toBe(s.memberId);
		});

		it("a preview taken after the reassignment says no role goes back, and the apply counts none", async () => {
			const { s, token } = await setup();
			const c = await convertedReuse(s, "Moved Mia");
			await testDb
				.update(roleSlots)
				.set({ assignedMemberId: s.memberId })
				.where(eq(roleSlots.id, c.slotId));
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.slotsReturned).toEqual([]);
			expect(sayOf(p)).toContain("No role goes back to the guest.");
			const r = (await undo(token, { ...input, planHash: p.planHash })) as {
				movedSlotCount: number;
			};
			expect(r.movedSlotCount).toBe(0);
			expect((await holder(c.slotId))?.m).toBe(s.memberId);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: every plan branch (fix round 1, C, G, H)",
	() => {
		it("a recorded role changed since the conversion stays with the member and is listed", async () => {
			const { s, token } = await setup();
			const c = await convertedReuse(s, "Stay Sue");
			await testDb
				.update(roleSlots)
				.set({ claimedAt: new Date(Date.now() + 60_000) })
				.where(eq(roleSlots.id, c.slotId));
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
			})) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(slotIdsOf(p.plan.slotsLeftWithMember)).toEqual([c.slotId]);
			expect(p.plan.slotsReturned).toEqual([]);
			expect(sayOf(p)).toContain("stays with Stay Sue");
		});

		it.each([
			["not_active", "no longer active", "former"],
			["changed_since", "merged into theirs", "active"],
			["other_guest", "another guest has since been attached", "active"],
		] as const)("leftBecause %s names the reason and the status they stay at", async (because, phrase, leftAs) => {
			const { s, token } = await setup();
			const c = await convertedWoken(s, `Left ${because}`, {
				status: "inactive",
			});
			if (because === "not_active") {
				await applySetMemberStatus({
					clubId: s.clubId,
					memberId: c.membershipId,
					status: "former",
					actorMemberId: s.adminMemberId,
				});
			} else if (because === "changed_since") {
				await applySetMemberStatus({
					clubId: s.clubId,
					memberId: c.membershipId,
					status: "former",
					actorMemberId: s.adminMemberId,
				});
				await applySetMemberStatus({
					clubId: s.clubId,
					memberId: c.membershipId,
					status: "active",
					actorMemberId: s.adminMemberId,
				});
			} else {
				await testDb.insert(guests).values(
					await withGuestPerson(
						{
							clubId: s.clubId,
							name: "Other Guest",
							email: `other-${randomUUID()}@test.example`,
							stage: "joined",
							convertedMembershipId: c.membershipId,
						},
						testDb,
					),
				);
			}
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
			})) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(p.plan.outcome).toBe("membership_reused");
			expect(sayOf(p)).toContain(phrase);
			// (G) the status they are left at is named, not "unchanged".
			expect(p.plan.statusLeftAs).toBe(leftAs);
			expect(sayOf(p)).toContain(`(${leftAs})`);
			expect(sayOf(p)).not.toContain("unchanged");
			// Nothing is emptied where the undo leaves the member alone.
			expect(p.plan.slotsReleased).toEqual([]);
		});

		it("a merge into a created membership is a blocking MEMBERSHIP_MERGED item", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Merged Meg");
			const [older] = await testDb
				.insert(people)
				.values({ name: "Older Meg" })
				.returning({ id: people.id });
			strayPeople.push(older!.id);
			const [old] = await testDb
				.insert(members)
				.values({
					clubId: s.clubId,
					personId: older!.id,
					name: "Older Meg",
					joinedAt: new Date("2019-03-01T00:00:00Z"),
				})
				.returning({ id: members.id });
			await applyMemberMerge({
				clubId: s.clubId,
				keeperId: c.membershipId,
				absorbedId: old!.id,
				actorMemberId: s.adminMemberId,
			});
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
			})) as Preview;
			expect(p.plan.blocking.map((b: { code: string }) => b.code)).toEqual([
				"MEMBERSHIP_MERGED",
			]);
		});

		it("carried votes and disqualifications are named, decided ballots included", async () => {
			const { s, token } = await setup();
			const email = `carry-${randomUUID()}@test.example`;
			const [pp] = await testDb
				.insert(people)
				.values({ name: "Carry Cy", email })
				.returning({ id: people.id });
			strayPeople.push(pp!.id);
			const [m] = await testDb
				.insert(members)
				.values({ clubId: s.clubId, personId: pp!.id, name: "Carry Cy" })
				.returning({ id: members.id });
			const guestId = await mkGuest(s.clubId, "Carry Cy", { email });
			const [speaker] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: s.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
				})
				.returning({ id: roleDefinitions.id });
			await testDb.insert(roleSlots).values({
				meetingId: s.meetingId,
				roleDefinitionId: speaker!.id,
				slotIndex: 0,
				assignedGuestId: guestId,
				status: "claimed",
			});
			await applyConvertGuestToMember({
				clubId: s.clubId,
				guestId,
				actorMemberId: s.adminMemberId,
			});
			const [session] = await testDb
				.insert(meetingVoteSessions)
				.values({ meetingId: s.meetingId, category: "best_speaker" })
				.returning({ id: meetingVoteSessions.id });
			await testDb.insert(meetingVotes).values({
				sessionId: session!.id,
				voterMemberId: s.memberId,
				candidateMemberId: m!.id,
			});
			// The ballot is DECIDED: its award is recorded.
			await testDb.insert(meetingAwards).values({
				meetingId: s.meetingId,
				category: "best_speaker",
				memberId: s.memberId,
			});
			await testDb.insert(meetingCandidateDisqualifications).values({
				meetingId: s.meetingId,
				category: "best_speaker",
				candidateMemberId: m!.id,
				reason: "ruled out",
			});
			const input = { clubId: s.clubId, guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.blocking).toEqual([]);
			const say = sayOf(p);
			expect(say).toContain("open or already decided");
			expect(say).toContain("1 vote and 1 candidate disqualification");
			expect(say).not.toContain("Open ballot rows");
			await undo(token, { ...input, planHash: p.planHash });
			const [v] = await testDb
				.select({ g: meetingVotes.candidateGuestId })
				.from(meetingVotes)
				.where(eq(meetingVotes.sessionId, session!.id));
			expect(v?.g).toBe(guestId);
		});

		it("speeches the conversion re-owned are listed (and hashed), as unlink_guest does", async () => {
			const { s, token } = await setup();
			const guestId = await mkGuest(s.clubId, "Speech Sal");
			const [sp] = await testDb
				.insert(speeches)
				.values({
					guestId,
					title: "Imported",
					// Backdated: the writer compares this (microseconds) with the
					// conversion entry's createdAt cut to milliseconds, so a speech
					// inserted in the same millisecond as the convert reads as later.
					createdAt: new Date(Date.now() - 3_600_000),
				})
				.returning({ id: speeches.id });
			const res = await applyConvertGuestToMember({
				clubId: s.clubId,
				guestId,
				actorMemberId: s.adminMemberId,
			});
			strayPeople.push(res.personId);
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId,
			})) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(p.plan.speechIds).toEqual([sp!.id]);
			expect(sayOf(p)).toContain("1 speech the conversion re-owned");
		});

		it("a RECORD_CHANGED refusal keeps its own code", () => {
			expect(undoRefusalCode(RECORD_CHANGED_MESSAGE)).toBe("RECORD_CHANGED");
			expect(undoRefusalCode(UNDO_GUEST_NOT_FOUND_MESSAGE)).toBe(
				"GUEST_NOT_IN_CLUB",
			);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: lost races and honest errors (fix round 1, D, F)",
	() => {
		it("a guest un-converted between the hash check and the writer is BLOCKED, not INTERNAL", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Race Ned");
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			seam.beforeApply = async () => {
				await applyUndoGuestConversion({
					clubId: s.clubId,
					guestId: c.guestId,
					actorMemberId: s.adminMemberId,
				});
			};
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("BLOCKED");
			expect(
				(o.err as { detail: { blocking: { code: string }[] } }).detail
					.blocking[0]?.code,
			).toBe("NOT_CONVERTED");
		});

		it("a guest deleted between the hash check and the writer is BLOCKED with GUEST_NOT_IN_CLUB", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Race Gus");
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			seam.beforeApply = async () => {
				await testDb.delete(guests).where(eq(guests.id, c.guestId));
			};
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("BLOCKED");
			expect(
				(o.err as { detail: { blocking: { code: string }[] } }).detail
					.blocking[0]?.code,
			).toBe("GUEST_NOT_IN_CLUB");
		});

		it("a RECORD_CHANGED refusal from the writer is PLAN_STALE with a fresh plan", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Race Rhea");
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			seam.failWith = () => new UndoRefusal(RECORD_CHANGED_MESSAGE);
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("PLAN_STALE");
			expect(
				(o.err as { detail: { plan: { outcome: string } } }).detail.plan
					.outcome,
			).toBe("membership_removed");
		});

		it("an Error that is not one of the undo's refusals is not a blocking item: the preview rethrows it", async () => {
			const boom = new TypeError("developer bug");
			const fakeTx = {
				transaction: async () => {
					throw boom;
				},
			} as unknown as Parameters<typeof previewUndoGuestConversion>[1];
			await expect(
				previewUndoGuestConversion(
					{ clubId: randomUUID(), guestId: randomUUID() },
					fakeTx,
				),
			).rejects.toBe(boom);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: the club's day (fix round 1, E)",
	() => {
		it("a 7 pm Los Angeles meeting is dated on its own day, not the next UTC day", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Evening Eve");
			await testDb
				.update(clubs)
				.set({ timezone: "America/Los_Angeles" })
				.where(eq(clubs.id, s.clubId));
			// 03:00 UTC on D+1 is 7 pm (PST) or 8 pm (PDT) on D in Los Angeles.
			const d = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);
			const day = d.toISOString().slice(0, 10);
			const next = new Date(
				Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 3),
			);
			await testDb
				.update(meetings)
				.set({ scheduledAt: next })
				.where(eq(meetings.id, s.meetingId));
			const p = (await undo(token, {
				clubId: s.clubId,
				guestId: c.guestId,
			})) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(sayOf(p)).toContain(`on ${day}`);
			expect(sayOf(p)).not.toContain(`on ${next.toISOString().slice(0, 10)}`);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo_guest_conversion: blanked rows and carried votes in the plan (fix round 3)",
	() => {
		it("the plan gives the blanked total as a number, names no table or column, and the apply blanks the row", async () => {
			const { s, token } = await setup();
			const c = await convertedNew(s, "Blank Bea");
			const [row] = await testDb
				.insert(meetingTimings)
				.values({
					meetingId: s.meetingId,
					slotId: c.slotId,
					elapsedSeconds: 61,
					grantedVia: "officer",
					recordedByMemberId: c.membershipId,
				})
				.returning({ id: meetingTimings.id });
			const input = { clubId: s.clubId, guestId: c.guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.blocking).toEqual([]);
			expect(p.plan.blanked).toBeGreaterThanOrEqual(1);
			expect(typeof p.plan.blanked).toBe("number");
			const columnName = /[a-z]+_[a-z_]+\.|\.[a-z]+_[a-z_]+/;
			expect(sayOf(p)).toContain("will no longer name them");
			expect(sayOf(p)).not.toMatch(columnName);
			expect(JSON.stringify(p.plan)).not.toMatch(columnName);
			const r = (await undo(token, { ...input, planHash: p.planHash })) as {
				applied: boolean;
			};
			expect(r.applied).toBe(true);
			const [after] = await testDb
				.select({ a: meetingTimings.recordedByMemberId })
				.from(meetingTimings)
				.where(eq(meetingTimings.id, row!.id));
			expect(after).toBeDefined();
			expect(after?.a).toBeNull();
		});

		it("a carried vote deleted after the re-check but before the write is PLAN_STALE", async () => {
			const { s, token } = await setup();
			const email = `carry-${randomUUID()}@test.example`;
			const [pp] = await testDb
				.insert(people)
				.values({ name: "Carry Cora", email })
				.returning({ id: people.id });
			strayPeople.push(pp!.id);
			const [m] = await testDb
				.insert(members)
				.values({ clubId: s.clubId, personId: pp!.id, name: "Carry Cora" })
				.returning({ id: members.id });
			const guestId = await mkGuest(s.clubId, "Carry Cora", { email });
			const [speaker] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: s.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
				})
				.returning({ id: roleDefinitions.id });
			await testDb.insert(roleSlots).values({
				meetingId: s.meetingId,
				roleDefinitionId: speaker!.id,
				slotIndex: 0,
				assignedGuestId: guestId,
				status: "claimed",
			});
			await applyConvertGuestToMember({
				clubId: s.clubId,
				guestId,
				actorMemberId: s.adminMemberId,
			});
			const [session] = await testDb
				.insert(meetingVoteSessions)
				.values({ meetingId: s.meetingId, category: "best_speaker" })
				.returning({ id: meetingVoteSessions.id });
			await testDb.insert(meetingVotes).values({
				sessionId: session!.id,
				voterMemberId: s.memberId,
				candidateMemberId: m!.id,
			});
			const input = { clubId: s.clubId, guestId };
			const p = (await undo(token, input)) as Preview;
			expect(p.plan.carriedVotes).toBe(1);
			seam.afterBeforeWrite = async () => {
				await testDb
					.delete(meetingVotes)
					.where(eq(meetingVotes.sessionId, session!.id));
			};
			const o = await outcome(undo(token, { ...input, planHash: p.planHash }));
			expect(o.ok).toBe(false);
			if (o.ok) return;
			expect(o.code).toBe("PLAN_STALE");
			expect((await guestRow(guestId))?.stage).toBe("joined");
		});
	},
);
