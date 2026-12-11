/**
 * Undo of a conversion that REUSED an active, signed-in member's membership
 * (#1748). Nothing is removed on that path, so the "signed-in account can't be
 * removed" refusal must not apply; the moved slots go back to the guest and the
 * membership and its account are untouched.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guests, members, people, roleSlots, user } from "#/db/schema";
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

describe.skipIf(!hasTestDb)("undo of a reuse conversion (#1748)", () => {
	let seed: SeededClub;
	let userId: string;
	let personId: string;
	let email: string;

	beforeEach(async () => {
		seed = await seedClub();
		userId = randomUUID();
		email = `reuse-${userId}@test.example`;
		await testDb
			.insert(user)
			.values({ id: userId, name: "Reuse Member", email, emailVerified: true });
		const [p] = await testDb
			.insert(people)
			.values({ name: "Reuse Member", email, userId })
			.returning({ id: people.id });
		if (!p) throw new Error("person");
		personId = p.id;
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId, userId]);
		await testDb.delete(people).where(eq(people.id, personId));
	});

	it("returns the slot to the guest and leaves the signed-in member standing", async () => {
		const [m] = await testDb
			.insert(members)
			.values({
				clubId: seed.clubId,
				personId,
				name: "Reuse Member",
				status: "active",
			})
			.returning({ id: members.id });
		if (!m) throw new Error("member");
		const [g] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Reuse Member",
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

		const res = await applyConvertGuestToMember({
			clubId: seed.clubId,
			guestId: g.id,
			actorMemberId: seed.adminMemberId,
		});
		expect(res.membershipId).toBe(m.id);
		const [moved] = await testDb
			.select({ m: roleSlots.assignedMemberId })
			.from(roleSlots)
			.where(eq(roleSlots.id, seed.slotId));
		expect(moved?.m).toBe(m.id);

		const undone = await applyUndoGuestConversion({
			clubId: seed.clubId,
			guestId: g.id,
			actorMemberId: seed.adminMemberId,
		}).catch((e: Error) => e);
		expect(undone).not.toBeInstanceOf(Error);

		const [after] = await testDb
			.select({ status: members.status, personId: members.personId })
			.from(members)
			.where(eq(members.id, m.id));
		expect(after).toEqual({ status: "active", personId });
		const [gu] = await testDb
			.select({ stage: guests.stage, m: guests.convertedMembershipId })
			.from(guests)
			.where(eq(guests.id, g.id));
		expect(gu?.m).toBeNull();
		expect(gu?.stage).toBe("following_up");
		const held = await testDb
			.select({ id: roleSlots.id })
			.from(roleSlots)
			.where(eq(roleSlots.assignedMemberId, m.id));
		expect(held).toEqual([]);
		const [slot] = await testDb
			.select({ g: roleSlots.assignedGuestId })
			.from(roleSlots)
			.where(eq(roleSlots.id, seed.slotId));
		expect(slot?.g).toBe(g.id);
	});
});
