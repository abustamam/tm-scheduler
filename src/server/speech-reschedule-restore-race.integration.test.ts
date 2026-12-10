/**
 * Rescheduling a saved speech vs a restore of its cancelled source meeting
 * (#1715).
 *
 * `attachSpeechToOpenSlot` unlinks the speech from a slot on a CANCELLED
 * meeting of the same club. A restore (and a complete after it) takes only that
 * meeting's row lock, so without the meeting lock the reschedule's status read
 * was a race: the source could be restored and completed between the read and
 * the unlink, and the unlink then emptied a completed meeting's speaker slot.
 *
 * Run with a bootstrapped worktree (`bun run worktree:setup`):
 *   bunx vitest run src/server/speech-reschedule-restore-race.integration.test.ts
 */
import { eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	meetings,
	people,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import {
	cleanup,
	hasTestDb,
	openBlockingTx,
	type SeededClub,
	seedClub,
	testDb,
	waitForLockWait,
} from "#/test/db";
import { lockMeetingForSlotEdit } from "./meeting-slot-lock";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));

const { attachSpeechToOpenSlot, SPEECH_ON_COMPLETED_MEETING_MESSAGE } =
	await import("./speeches-logic");

describe.skipIf(!hasTestDb)(
	"reschedule a saved speech vs a source-meeting restore (#1715)",
	() => {
		let seed: SeededClub;
		let speakerDefId: string;
		let speechIds: string[] = [];
		let nextMeeting = 0;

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
			if (!def) throw new Error("Failed to seed the speaker role");
			speakerDefId = def.id;
		});

		afterEach(async () => {
			if (speechIds.length > 0) {
				await testDb.delete(speeches).where(inArray(speeches.id, speechIds));
			}
			speechIds = [];
			await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
			await testDb.delete(people).where(eq(people.id, seed.personId));
		});

		async function meeting(
			status: "scheduled" | "cancelled" | "completed",
		): Promise<string> {
			const [row] = await testDb
				.insert(meetings)
				.values({
					clubId: seed.clubId,
					scheduledAt: new Date(
						Date.now() + 14 * 24 * 60 * 60 * 1000 + nextMeeting++ * 60_000,
					),
					status,
				})
				.returning({ id: meetings.id });
			if (!row) throw new Error("Failed to seed a meeting");
			return row.id;
		}

		async function slot(
			meetingId: string,
			over: Partial<typeof roleSlots.$inferInsert> = {},
		): Promise<string> {
			const [row] = await testDb
				.insert(roleSlots)
				.values({
					meetingId,
					roleDefinitionId: speakerDefId,
					status: over.assignedMemberId ? "claimed" : "open",
					...over,
				})
				.returning({ id: roleSlots.id });
			if (!row) throw new Error("Failed to seed a slot");
			return row.id;
		}

		async function slotSpeechId(slotId: string): Promise<string | null> {
			const [row] = await testDb
				.select({ speechId: roleSlots.speechId })
				.from(roleSlots)
				.where(eq(roleSlots.id, slotId));
			return row?.speechId ?? null;
		}

		async function seedScenario() {
			const [sp] = await testDb
				.insert(speeches)
				.values({ personId: seed.personId, title: "Saved Talk" })
				.returning({ id: speeches.id });
			if (!sp) throw new Error("Failed to seed a speech");
			speechIds.push(sp.id);
			const sourceMeeting = await meeting("cancelled");
			const sourceSlot = await slot(sourceMeeting, {
				assignedMemberId: seed.memberId,
				speechId: sp.id,
			});
			const targetSlot = await slot(await meeting("scheduled"));
			return {
				speechId: sp.id,
				sourceMeeting,
				sourceSlot,
				targetSlot,
			};
		}

		const attach = (speechId: string, slotId: string) =>
			testDb.transaction((tx) =>
				attachSpeechToOpenSlot(tx, {
					speechId,
					slotId,
					actorMemberId: seed.adminMemberId,
				}),
			);

		it("a restore and complete of the cancelled source commit first: the reschedule refuses and the source keeps its speech", async () => {
			// protects=a completed meeting's speaker slot is never emptied by a
			//   reschedule that read the source as cancelled
			// fails_when=attachSpeechToOpenSlot does not lock the source meeting, so
			//   it never waits on the restore, reads the stale cancelled status and
			//   unlinks (waitForLockWait times out, the case fails)
			// no_claim=the restore/complete is the real lock + status UPDATE of
			//   applyRestoreMeeting/complete, replayed in a held transaction; the
			//   arrival order is forced by waitForLockWait
			const s = await seedScenario();
			const restored = await openBlockingTx(async (tx) => {
				await lockMeetingForSlotEdit(tx, s.sourceMeeting);
				await tx
					.update(meetings)
					.set({ status: "completed" })
					.where(eq(meetings.id, s.sourceMeeting));
			});
			const attaching = attach(s.speechId, s.targetSlot).then(
				() => "attached",
				(e: Error) => e.message,
			);
			await waitForLockWait("meetings", restored.pid);
			await restored.commit();
			expect(await attaching).toBe(SPEECH_ON_COMPLETED_MEETING_MESSAGE);
			expect(await slotSpeechId(s.sourceSlot)).toBe(s.speechId);
			expect(await slotSpeechId(s.targetSlot)).toBeNull();
		});

		it("with no restore in flight, the speech leaves the cancelled source and lands on the target", async () => {
			// protects=the locked path still does the documented move
			// fails_when=the meeting lock makes the cancelled-source unlink refuse
			// no_claim=a source on a live meeting
			const s = await seedScenario();
			await attach(s.speechId, s.targetSlot);
			expect(await slotSpeechId(s.sourceSlot)).toBeNull();
			expect(await slotSpeechId(s.targetSlot)).toBe(s.speechId);
		});
	},
);
