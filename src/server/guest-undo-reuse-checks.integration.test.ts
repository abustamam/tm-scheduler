/**
 * Undo of a PURE-reuse conversion (an active member the convert only moved slots
 * onto) is not refused by the dues, officer-term or speech-request checks
 * (#1753): the undo deletes and writes nothing on the membership, so those rows
 * must come through unchanged. The same rows still refuse where the undo touches
 * the membership (created: #1202; woken: #805), pinned here too.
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

describe.skipIf(!hasTestDb)(
	"pure-reuse undo skips always-checks (#1753)",
	() => {
		let seed: SeededClub;
		let personId: string;
		let membershipId: string;
		let guestId: string;

		beforeEach(async () => {
			seed = await seedClub();
			const email = `reuse-${randomUUID()}@test.example`;
			const [p] = await testDb
				.insert(people)
				.values({ name: "Reuse Member", email })
				.returning({ id: people.id });
			if (!p) throw new Error("person");
			personId = p.id;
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
			membershipId = m.id;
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
			guestId = g.id;
			await testDb
				.update(roleSlots)
				.set({
					assignedGuestId: g.id,
					assignedMemberId: null,
					status: "claimed",
				})
				.where(eq(roleSlots.id, seed.slotId));
			const res = await applyConvertGuestToMember({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
			expect(res.membershipId).toBe(membershipId);
		});

		afterEach(async () => {
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			await testDb.delete(people).where(eq(people.id, personId));
		});

		async function undo() {
			// Awaited bare: a regression throws the refusal message into the report.
			await applyUndoGuestConversion({
				clubId: seed.clubId,
				guestId,
				actorMemberId: seed.adminMemberId,
			});
			const [gu] = await testDb
				.select({ m: guests.convertedMembershipId })
				.from(guests)
				.where(eq(guests.id, guestId));
			expect(gu?.m).toBeNull();
			const [slot] = await testDb
				.select({ g: roleSlots.assignedGuestId })
				.from(roleSlots)
				.where(eq(roleSlots.id, seed.slotId));
			expect(slot?.g).toBe(guestId);
			const [after] = await testDb
				.select({ status: members.status })
				.from(members)
				.where(eq(members.id, membershipId));
			expect(after?.status).toBe("active");
		}

		it("proceeds with a dues row and leaves it unchanged", async () => {
			const [period] = await testDb
				.insert(duesPeriods)
				.values({
					clubId: seed.clubId,
					label: `Reuse period ${randomUUID()}`,
					dueDate: new Date(),
				})
				.returning({ id: duesPeriods.id });
			if (!period) throw new Error("period");
			const [row] = await testDb
				.insert(memberDues)
				.values({ membershipId, duesPeriodId: period.id, status: "paid" })
				.returning();
			await undo();
			const rows = await testDb
				.select()
				.from(memberDues)
				.where(eq(memberDues.membershipId, membershipId));
			expect(rows).toEqual([row]);
		});

		it("proceeds with an open officer term and leaves it unchanged", async () => {
			const [row] = await testDb
				.insert(officerTerms)
				.values({ membershipId, position: "secretary" })
				.returning();
			await undo();
			const rows = await testDb
				.select()
				.from(officerTerms)
				.where(eq(officerTerms.membershipId, membershipId));
			expect(rows).toEqual([row]);
			expect(rows[0]?.termEnd ?? null).toBeNull();
		});

		it("proceeds with a withdrawn speech request and leaves it unchanged", async () => {
			const [row] = await testDb
				.insert(speechRequests)
				.values({
					clubId: seed.clubId,
					membershipId,
					title: "Ice Breaker",
					status: "withdrawn",
				})
				.returning();
			await undo();
			const rows = await testDb
				.select()
				.from(speechRequests)
				.where(eq(speechRequests.membershipId, membershipId));
			expect(rows).toEqual([row]);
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
