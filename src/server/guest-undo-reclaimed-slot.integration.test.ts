/**
 * Undo of a guest conversion gives back only the recorded slots that stayed
 * with the membership, as convert left them (#1754). A slot the member released
 * and claimed again, one an admin reassigned away and back, and one the member
 * attached a speech to since all stay with the member, and the result names
 * them. A record written before the snapshot existed behaves as it always did.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	guests,
	members,
	people,
	roleSlots,
	speeches,
} from "#/db/schema";
import { UNDO_MEMBER_HAS_HISTORY_MESSAGE } from "#/lib/guest-convert";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { applyConvertGuestToMember, applyUndoGuestConversion } = await import(
	"#/server/guest-pipeline-logic"
);
const { claimSlotCore, reassignSlotCore, releaseSlotCore } = await import(
	"#/server/slots-logic"
);

type Ctx = {
	seed: SeededClub;
	personId: string | null;
	membershipId: string;
	guestId: string;
	/** A second slot the guest held, when `setup` was asked for one. */
	otherSlotId: string | null;
};

/**
 * A guest holding the seeded slot, converted. `existingMember` true: an active
 * member with the guest's email exists, so convert REUSES it; false: convert
 * creates the membership.
 */
async function setup(
	existingMember: boolean,
	withSecondSlot = false,
): Promise<Ctx> {
	const seed = await seedClub();
	const email = `reclaim-${randomUUID()}@test.example`;
	let personId: string | null = null;
	let existingId: string | null = null;
	if (existingMember) {
		const [p] = await testDb
			.insert(people)
			.values({ name: "Reclaim Member", email })
			.returning({ id: people.id });
		if (!p) throw new Error("person");
		personId = p.id;
		const [m] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId: p.id,
				name: "Reclaim Member",
				status: "active",
			})
			.returning({ id: members.id });
		if (!m) throw new Error("member");
		existingId = m.id;
	}
	const [g] = await testDb
		.insert(guests)
		.values(
			await withGuestPerson(
				{
					clubId: seed.clubId,
					name: "Reclaim Member",
					email,
					stage: "prospect",
				},
				testDb,
			),
		)
		.returning({ id: guests.id });
	if (!g) throw new Error("guest");
	await testDb
		.update(roleSlots)
		.set({ assignedGuestId: g.id, assignedMemberId: null, status: "claimed" })
		.where(eq(roleSlots.id, seed.slotId));
	let otherSlotId: string | null = null;
	if (withSecondSlot) {
		const [extra] = await testDb
			.insert(roleSlots)
			.values({
				meetingId: seed.meetingId,
				roleDefinitionId: seed.roleDefinitionId,
				slotIndex: 7,
				assignedGuestId: g.id,
				status: "claimed",
			})
			.returning({ id: roleSlots.id });
		if (!extra) throw new Error("second slot");
		otherSlotId = extra.id;
	}
	const res = await applyConvertGuestToMember({
		clubId: seed.clubId,
		guestId: g.id,
		actorMemberId: seed.adminMemberId,
	});
	if (existingId) expect(res.membershipId).toBe(existingId);
	return {
		seed,
		personId,
		membershipId: res.membershipId,
		guestId: g.id,
		otherSlotId,
	};
}

async function teardown(c: Ctx) {
	await cleanup(c.seed.clubId, [c.seed.adminUserId, c.seed.memberUserId]);
	if (c.personId) await testDb.delete(people).where(eq(people.id, c.personId));
}

function runUndo(c: Ctx) {
	return applyUndoGuestConversion({
		clubId: c.seed.clubId,
		guestId: c.guestId,
		actorMemberId: c.seed.adminMemberId,
	});
}

async function slotRow(c: Ctx) {
	const [row] = await testDb
		.select()
		.from(roleSlots)
		.where(eq(roleSlots.id, c.seed.slotId));
	if (!row) throw new Error("slot");
	return row;
}

/** The member releases the recorded slot, then claims it again. */
async function releaseAndReclaim(c: Ctx) {
	await releaseSlotCore(testDb, {
		slotId: c.seed.slotId,
		actorMemberId: c.seed.adminMemberId,
	});
	await testDb.transaction((tx) =>
		claimSlotCore(tx, {
			slotId: c.seed.slotId,
			memberId: c.membershipId,
			actorMemberId: c.seed.adminMemberId,
		}),
	);
}

describe.skipIf(!hasTestDb)(
	"undo gives back only unchanged slots (#1754)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup(true);
		});
		afterEach(async () => {
			await teardown(c);
		});

		it("leaves a slot the member released and claimed again, and names it", async () => {
			await releaseAndReclaim(c);
			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);

			const res = await runUndo(c);

			const slot = await slotRow(c);
			expect(slot.assignedMemberId).toBe(c.membershipId);
			expect(slot.assignedGuestId).toBeNull();
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
			expect(res.leftWithMember?.[0]?.meetingId).toBe(c.seed.meetingId);
			const [log] = await testDb
				.select({ detail: activityLog.detail })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, c.seed.clubId),
						eq(activityLog.action, "member_remove"),
					),
				);
			expect(
				(log?.detail as { leftWithMemberSlotIds?: string[] })
					.leftWithMemberSlotIds,
			).toEqual([c.seed.slotId]);
		});

		it("leaves a slot an admin reassigned away and back", async () => {
			const before = await slotRow(c);
			await testDb.transaction((tx) =>
				reassignSlotCore(tx, {
					slotId: c.seed.slotId,
					memberId: c.seed.memberId,
					actorMemberId: c.seed.adminMemberId,
				}),
			);
			await testDb.transaction((tx) =>
				reassignSlotCore(tx, {
					slotId: c.seed.slotId,
					memberId: c.membershipId,
					actorMemberId: c.seed.adminMemberId,
				}),
			);
			// The premise: reassign keeps `claimed_at`, so the snapshot alone is blind.
			const after = await slotRow(c);
			expect(after.assignedMemberId).toBe(c.membershipId);
			expect(after.claimedAt?.getTime() ?? null).toBe(
				before.claimedAt?.getTime() ?? null,
			);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.slotIds).toEqual([]);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("leaves a slot, and the speech on it, when the member attached one since", async () => {
			const [speech] = await testDb
				.insert(speeches)
				.values({ personId: c.personId, title: "Added after convert" })
				.returning({ id: speeches.id });
			if (!speech) throw new Error("speech");
			await testDb
				.update(roleSlots)
				.set({ speechId: speech.id })
				.where(eq(roleSlots.id, c.seed.slotId));

			const res = await runUndo(c);

			const slot = await slotRow(c);
			expect(slot.assignedMemberId).toBe(c.membershipId);
			expect(slot.speechId).toBe(speech.id);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
			const [after] = await testDb
				.select({ personId: speeches.personId, guestId: speeches.guestId })
				.from(speeches)
				.where(eq(speeches.id, speech.id));
			expect(after).toEqual({ personId: c.personId, guestId: null });
		});

		it("leaves a slot whose claimed_at moved without a log row", async () => {
			await testDb
				.update(roleSlots)
				.set({ claimedAt: new Date(Date.now() + 60_000) })
				.where(eq(roleSlots.id, c.seed.slotId));

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
			expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([c.seed.slotId]);
		});

		it("returns the untouched slot and leaves the re-claimed one", async () => {
			const other = await setup(true, true);
			try {
				await releaseAndReclaim(other);
				const res = await runUndo(other);
				expect(res.slotIds).toEqual([other.otherSlotId]);
				expect(res.leftWithMember?.map((s) => s.slotId)).toEqual([
					other.seed.slotId,
				]);
				const [back] = await testDb
					.select({ g: roleSlots.assignedGuestId })
					.from(roleSlots)
					.where(eq(roleSlots.id, other.otherSlotId ?? ""));
				expect(back?.g).toBe(other.guestId);
				expect((await slotRow(other)).assignedMemberId).toBe(
					other.membershipId,
				);
			} finally {
				await teardown(other);
			}
		});

		it("returns every slot to the guest when nothing was touched", async () => {
			const res = await runUndo(c);

			const slot = await slotRow(c);
			expect(slot.assignedGuestId).toBe(c.guestId);
			expect(slot.assignedMemberId).toBeNull();
			expect(res.slotIds).toEqual([c.seed.slotId]);
			expect(res.leftWithMember).toEqual([]);
		});

		it("treats a record without the snapshot as before: the slot goes back", async () => {
			const [row] = await testDb
				.select({ id: activityLog.id, detail: activityLog.detail })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, c.seed.clubId),
						eq(activityLog.action, "member_add"),
					),
				);
			if (!row) throw new Error("conversion record");
			const { slotStates, ...legacy } = row.detail as Record<string, unknown>;
			expect(Array.isArray(slotStates)).toBe(true);
			await testDb
				.update(activityLog)
				.set({ detail: legacy })
				.where(eq(activityLog.id, row.id));
			await releaseAndReclaim(c);

			const res = await runUndo(c);

			expect((await slotRow(c)).assignedGuestId).toBe(c.guestId);
			expect(res.slotIds).toEqual([c.seed.slotId]);
			expect(res.leftWithMember).toEqual([]);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"undo that would delete the membership (#1754)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup(false);
		});
		afterEach(async () => {
			await teardown(c);
		});

		it("refuses rather than blank a re-claimed slot to open", async () => {
			await releaseAndReclaim(c);

			await expect(runUndo(c)).rejects.toThrow(
				UNDO_MEMBER_HAS_HISTORY_MESSAGE("roles"),
			);

			expect((await slotRow(c)).assignedMemberId).toBe(c.membershipId);
		});
	},
);
