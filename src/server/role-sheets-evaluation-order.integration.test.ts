/**
 * The General Evaluator's sheet names who evaluates whom, and who reports,
 * from the meeting's real slots (#1885).
 *
 * `buildEvaluationOrder` is pinned over in-memory slots in
 * `role-sheets-pdf-logic.test.ts`; this reads them through the database, the
 * way the public route does, with a guest holding an evaluator slot.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { guests, roleDefinitions, roleSlots } from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	testDb,
	withGuestPerson,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { loadRoleSheetFill } = await import("./role-sheets-pdf-logic");

describe.skipIf(!hasTestDb)("loadRoleSheetFill evaluation order", () => {
	let seed: SeededClub;

	beforeEach(async () => {
		seed = await seedClub();
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	// protects=the GE's pairing list comes out in SPEECH order from a real
	// meeting, a guest evaluator is named, an unfilled speech keeps a row with a
	// blank evaluator, and the Timer is the one report; fails_when=rows follow
	// the evaluator slots' order (the guest's slot is first below, yet the
	// member's speech is listed first), a guest holder is dropped, or an
	// assigned functionary stops being listed; no_claim=how the rows print
	// (role-sheet-layout.test.ts).
	it("lists pairings in speech order with a guest evaluator, and the reports", async () => {
		const [speakerDef, evaluatorDef] = await testDb
			.insert(roleDefinitions)
			.values([
				{
					clubId: seed.clubId,
					name: "Speaker",
					key: "speaker",
					category: "speaker",
					isSpeakerRole: true,
					sortOrder: 20,
				},
				{
					clubId: seed.clubId,
					name: "Evaluator",
					key: "evaluator",
					category: "evaluator",
					isSpeakerRole: false,
					sortOrder: 30,
				},
			])
			.returning({ id: roleDefinitions.id });
		if (!speakerDef || !evaluatorDef) throw new Error("role insert failed");

		const [guest] = await testDb
			.insert(guests)
			.values(
				await withGuestPerson(
					{
						clubId: seed.clubId,
						name: "Gina Guest",
						email: `gina-${randomUUID()}@example.test`,
						kind: "visitor",
					},
					testDb,
				),
			)
			.returning({ id: guests.id });
		if (!guest) throw new Error("guest insert failed");

		const [speech1, speech2, speech3] = await testDb
			.insert(roleSlots)
			.values([
				{
					meetingId: seed.meetingId,
					roleDefinitionId: speakerDef.id,
					slotIndex: 0,
					assignedMemberId: seed.memberId,
					status: "claimed",
				},
				{
					meetingId: seed.meetingId,
					roleDefinitionId: speakerDef.id,
					slotIndex: 1,
					assignedMemberId: seed.adminMemberId,
					status: "claimed",
				},
				{
					meetingId: seed.meetingId,
					roleDefinitionId: speakerDef.id,
					slotIndex: 2,
				},
			])
			.returning({ id: roleSlots.id });
		if (!speech1 || !speech2 || !speech3) throw new Error("slot insert failed");

		// The guest's evaluator slot sorts BEFORE the member's, and evaluates the
		// SECOND speech: evaluator-slot order and speech order disagree.
		await testDb.insert(roleSlots).values([
			{
				meetingId: seed.meetingId,
				roleDefinitionId: evaluatorDef.id,
				slotIndex: 0,
				assignedGuestId: guest.id,
				status: "claimed",
				evaluatesSlotId: speech2.id,
			},
			{
				meetingId: seed.meetingId,
				roleDefinitionId: evaluatorDef.id,
				slotIndex: 1,
				assignedMemberId: seed.adminMemberId,
				status: "claimed",
				evaluatesSlotId: speech1.id,
			},
		]);
		await testDb
			.update(roleSlots)
			.set({ assignedMemberId: seed.memberId, status: "claimed" })
			.where(eq(roleSlots.id, seed.slotId));

		const { evaluationOrder } = await loadRoleSheetFill(seed.meetingId);
		expect(evaluationOrder?.evaluations).toEqual([
			{ evaluator: "Admin User", speaker: "Member User" },
			{ evaluator: "Gina Guest · Guest", speaker: "Admin User" },
			{ evaluator: null, speaker: null },
		]);
		expect(evaluationOrder?.reports).toEqual([
			{ role: "Timer", holder: "Member User" },
		]);
	});
});
