/**
 * Undo of a PURE-reuse conversion (an active member the convert only moved slots
 * onto) is not refused by the dues, officer-term or speech-request checks
 * (#1753): the undo deletes and writes nothing on the membership, so those rows
 * must come through unchanged. The same rows still refuse where the undo touches
 * the membership (created: #1202; woken: #805), pinned here too. Plus the one
 * speech-request row a pure reuse still refuses on: a request scheduled into a
 * slot the conversion moved.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	duesPeriods,
	guests,
	memberDues,
	members,
	officerTerms,
	people,
	roleSlots,
	speechRequests,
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

type Ctx = {
	seed: SeededClub;
	personId: string;
	membershipId: string;
	guestId: string;
};

/** A guest whose email matches an existing member of the given status, converted. */
async function setup(status: "active" | "inactive"): Promise<Ctx> {
	const seed = await seedClub();
	const email = `reuse-${randomUUID()}@test.example`;
	const [p] = await testDb
		.insert(people)
		.values({ name: "Reuse Member", email })
		.returning({ id: people.id });
	if (!p) throw new Error("person");
	const [m] = await testDb
		.insert(members)
		.values({
			clubId: seed.clubId,
			personId: p.id,
			name: "Reuse Member",
			status,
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
	return { seed, personId: p.id, membershipId: m.id, guestId: g.id };
}

async function teardown(c: Ctx) {
	await cleanup(c.seed.clubId, [c.seed.adminUserId, c.seed.memberUserId]);
	await testDb.delete(people).where(eq(people.id, c.personId));
}

function runUndo(c: Ctx) {
	return applyUndoGuestConversion({
		clubId: c.seed.clubId,
		guestId: c.guestId,
		actorMemberId: c.seed.adminMemberId,
	});
}

async function addDues(c: Ctx) {
	const [period] = await testDb
		.insert(duesPeriods)
		.values({
			clubId: c.seed.clubId,
			label: `Period ${randomUUID()}`,
			dueDate: new Date(),
		})
		.returning({ id: duesPeriods.id });
	if (!period) throw new Error("period");
	return testDb
		.insert(memberDues)
		.values({
			membershipId: c.membershipId,
			duesPeriodId: period.id,
			status: "paid",
		})
		.returning();
}

describe.skipIf(!hasTestDb)(
	"pure-reuse undo skips touches-checks (#1753)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup("active");
		});
		afterEach(async () => {
			await teardown(c);
		});

		async function undo() {
			// Awaited bare: a regression throws the refusal message into the report.
			await runUndo(c);
			const [gu] = await testDb
				.select({ m: guests.convertedMembershipId })
				.from(guests)
				.where(eq(guests.id, c.guestId));
			expect(gu?.m).toBeNull();
			const [slot] = await testDb
				.select({ g: roleSlots.assignedGuestId })
				.from(roleSlots)
				.where(eq(roleSlots.id, c.seed.slotId));
			expect(slot?.g).toBe(c.guestId);
			const [after] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, c.membershipId));
			expect(after?.status).toBe("active");
		}

		it("proceeds with a dues row and leaves it unchanged", async () => {
			const row = await addDues(c);
			await undo();
			const rows = await testDb
				.select()
				.from(memberDues)
				.where(eq(memberDues.membershipId, c.membershipId));
			expect(rows).toEqual(row);
		});

		it("proceeds with an open officer term and leaves it unchanged", async () => {
			const [row] = await testDb
				.insert(officerTerms)
				.values({ membershipId: c.membershipId, position: "secretary" })
				.returning();
			await undo();
			const rows = await testDb
				.select()
				.from(officerTerms)
				.where(eq(officerTerms.membershipId, c.membershipId));
			expect(rows).toEqual([row]);
			expect(rows[0]?.termEnd ?? null).toBeNull();
		});

		it.each([
			"withdrawn",
			"open",
		] as const)("proceeds with a %s speech request that has no slot and leaves it unchanged", async (status) => {
			const [row] = await testDb
				.insert(speechRequests)
				.values({
					clubId: c.seed.clubId,
					membershipId: c.membershipId,
					title: "Ice Breaker",
					status,
				})
				.returning();
			await undo();
			const rows = await testDb
				.select()
				.from(speechRequests)
				.where(eq(speechRequests.membershipId, c.membershipId));
			expect(rows).toEqual([row]);
		});

		it("refuses when a speech request was scheduled into a moved slot", async () => {
			// The member released the moved slot, then the VPE scheduled their request
			// into it: the slot is held by the member again, with their speech on it.
			const [row] = await testDb
				.insert(speechRequests)
				.values({
					clubId: c.seed.clubId,
					membershipId: c.membershipId,
					title: "Ice Breaker",
					status: "scheduled",
					scheduledSlotId: c.seed.slotId,
				})
				.returning();
			await expect(runUndo(c)).rejects.toThrow(
				UNDO_MEMBER_HAS_HISTORY_MESSAGE("speech requests"),
			);
			const [gu] = await testDb
				.select({ m: guests.convertedMembershipId })
				.from(guests)
				.where(eq(guests.id, c.guestId));
			expect(gu?.m).toBe(c.membershipId);
			const [slot] = await testDb
				.select({ m: roleSlots.assignedMemberId, g: roleSlots.assignedGuestId })
				.from(roleSlots)
				.where(eq(roleSlots.id, c.seed.slotId));
			expect(slot).toEqual({ m: c.membershipId, g: null });
			const rows = await testDb
				.select()
				.from(speechRequests)
				.where(eq(speechRequests.membershipId, c.membershipId));
			expect(rows).toEqual([row]);
		});
	},
);

describe.skipIf(!hasTestDb)(
	"woken-member undo still refuses (#805, #1753)",
	() => {
		let c: Ctx;
		beforeEach(async () => {
			c = await setup("inactive");
			const [m] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, c.membershipId));
			// Precondition: the convert woke the lapsed member (reactivatedFrom path).
			expect(m?.status).toBe("active");
		});
		afterEach(async () => {
			await teardown(c);
		});

		it("refuses on a dues row and deletes nothing", async () => {
			await addDues(c);
			await expect(runUndo(c)).rejects.toThrow(
				UNDO_MEMBER_HAS_HISTORY_MESSAGE("dues records"),
			);
			const [m] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, c.membershipId));
			expect(m?.status).toBe("active");
		});

		it("refuses on a withdrawn speech request and deletes nothing", async () => {
			await testDb.insert(speechRequests).values({
				clubId: c.seed.clubId,
				membershipId: c.membershipId,
				title: "Ice Breaker",
				status: "withdrawn",
			});
			await expect(runUndo(c)).rejects.toThrow(
				UNDO_MEMBER_HAS_HISTORY_MESSAGE("speech requests"),
			);
			const [m] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, c.membershipId));
			expect(m?.status).toBe("active");
		});
	},
);

describe.skipIf(!hasTestDb)(
	"created-membership undo still refuses on dues (#1202, #1753)",
	() => {
		it("refuses and deletes nothing", async () => {
			const seed = await seedClub();
			try {
				const [g] = await testDb
					.insert(guests)
					.values(
						await withGuestPerson(
							{
								clubId: seed.clubId,
								name: "Fresh Guest",
								email: `fresh-${randomUUID()}@test.example`,
								stage: "prospect",
							},
							testDb,
						),
					)
					.returning({ id: guests.id });
				if (!g) throw new Error("guest");
				const res = await applyConvertGuestToMember({
					clubId: seed.clubId,
					guestId: g.id,
					actorMemberId: seed.adminMemberId,
				});
				const [period] = await testDb
					.insert(duesPeriods)
					.values({
						clubId: seed.clubId,
						label: `Created period ${randomUUID()}`,
						dueDate: new Date(),
					})
					.returning({ id: duesPeriods.id });
				if (!period) throw new Error("period");
				await testDb.insert(memberDues).values({
					membershipId: res.membershipId,
					duesPeriodId: period.id,
					status: "paid",
				});
				await expect(
					applyUndoGuestConversion({
						clubId: seed.clubId,
						guestId: g.id,
						actorMemberId: seed.adminMemberId,
					}),
				).rejects.toThrow(UNDO_MEMBER_HAS_HISTORY_MESSAGE("dues records"));
			} finally {
				await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			}
		});
	},
);
