/**
 * #1674: a speaker claim or speech edit that carries a `projectId` and no
 * typed minutes stores the project's own window (Ice Breaker is 4-6, from its
 * TI evaluation form). A window the caller typed is never overwritten.
 *
 * Same uncommitted-project technique as `project-display-in-tx`: the catalog
 * row lives and dies inside a rolled-back transaction.
 */
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	pathwaysPaths,
	pathwaysProjects,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	type SeededClub,
	seedClub,
	type TestTx,
	testDb,
} from "#/test/db";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { attachSpeechToSlot, editSlotSpeech } = await import("./slots-logic");

class Rollback extends Error {}

/**
 * Run `work` in a transaction holding an UNCOMMITTED allowlisted project, then
 * roll everything back. Returns what `work` returned.
 */
async function withUncommittedProject<T>(
	name: string,
	work: (tx: TestTx, projectId: string) => Promise<T>,
): Promise<T> {
	let out!: T;
	await testDb
		.transaction(async (tx) => {
			// 8701 is a real allowlisted course code and globally unique, so adopt
			// the shared row when the catalog is seeded; otherwise create it here,
			// uncommitted, where the rollback takes it away again.
			const [existing] = await tx
				.select({ id: pathwaysPaths.id })
				.from(pathwaysPaths)
				.where(eq(pathwaysPaths.courseCode, "8701"));
			const pathId =
				existing?.id ??
				(
					await tx
						.insert(pathwaysPaths)
						.values({ courseCode: "8701", name: "Presentation Mastery" })
						.returning({ id: pathwaysPaths.id })
				)[0]!.id;
			const [project] = await tx
				.insert(pathwaysProjects)
				.values({ pathId, level: 2, name, isRequired: true })
				.returning({ id: pathwaysProjects.id });
			out = await work(tx, project!.id);
			throw new Rollback();
		})
		.catch((err) => {
			if (!(err instanceof Rollback)) throw err;
		});
	return out;
}

describe.skipIf(!hasTestDb)("project speech window fill (#1674)", () => {
	let seed: SeededClub;
	let slotId: string;

	beforeEach(async () => {
		seed = await seedClub();
		const [def] = await testDb
			.insert(roleDefinitions)
			.values({
				clubId: seed.clubId,
				name: "Speaker",
				category: "speaker",
				isSpeakerRole: true,
			})
			.returning({ id: roleDefinitions.id });
		const [slot] = await testDb
			.insert(roleSlots)
			.values({
				meetingId: seed.meetingId,
				roleDefinitionId: def!.id,
				status: "claimed",
				assignedMemberId: seed.memberId,
			})
			.returning({ id: roleSlots.id });
		slotId = slot!.id;
	});

	afterEach(async () => {
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
	});

	const claim = (
		name: string,
		extra: { minMinutes?: number; maxMinutes?: number },
	) =>
		withUncommittedProject(name, async (tx, projectId) => {
			const speechId = await attachSpeechToSlot(tx, {
				slotId,
				personId: seed.personId,
				input: { speechTitle: "A talk", projectId, ...extra },
			});
			const [row] = await tx
				.select({ min: speeches.minMinutes, max: speeches.maxMinutes })
				.from(speeches)
				.where(eq(speeches.id, speechId!));
			return row;
		});

	it("a claim with a project and no minutes stores the project's window", async () => {
		expect(await claim("Ice Breaker", {})).toEqual({ min: 4, max: 6 });
	});

	it("a project the table does not know gets 5-7", async () => {
		expect(await claim("Not In The Table", {})).toEqual({ min: 5, max: 7 });
	});

	it("a typed window wins", async () => {
		expect(
			await claim("Ice Breaker", { minMinutes: 9, maxMinutes: 11 }),
		).toEqual({ min: 9, max: 11 });
	});

	it("a lone typed end is left alone", async () => {
		expect(await claim("Ice Breaker", { maxMinutes: 6 })).toEqual({
			min: null,
			max: 6,
		});
	});

	it("an edit with a project and no minutes stores the project's window", async () => {
		const speechId = await attachSpeechToSlot(testDb, {
			slotId,
			personId: seed.personId,
			input: { speechTitle: "Before" },
		});
		const stored = await withUncommittedProject(
			"Lead in Any Situation",
			async (tx, projectId) => {
				await editSlotSpeech(tx, {
					slotId,
					personId: seed.personId,
					currentSpeechId: speechId,
					input: { speechTitle: "After", projectId },
				});
				const [row] = await tx
					.select({ min: speeches.minMinutes, max: speeches.maxMinutes })
					.from(speeches)
					.where(eq(speeches.id, speechId!));
				return row;
			},
		);
		expect(stored).toEqual({ min: 8, max: 10 });
	});
});
