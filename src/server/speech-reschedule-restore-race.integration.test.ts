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
const { SLOT_CHANGED_RELOAD_MESSAGE } = await import("./slots-logic");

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
			const targetMeeting = await meeting("scheduled");
			const targetSlot = await slot(targetMeeting);
			return {
				speechId: sp.id,
				sourceMeeting,
				sourceSlot,
				targetSlot,
				targetMeeting,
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

		it("a restore ALONE of the cancelled source commits first: the reschedule refuses with the reload message and the source keeps its speech", async () => {
			// protects=a restore that races a reschedule is never answered by
			//   emptying the restored meeting's speaker slot (the #1715 harm: the
			//   meeting is live again with its speaker slot silently emptied)
			// fails_when=the status-changed check on a source is removed: the
			//   reschedule re-reads the source as scheduled, moves the speech off it
			//   and resolves "attached"
			// no_claim=an uncontended move off a scheduled source (unchanged,
			//   not refused); the restore is the real meeting row lock + status
			//   UPDATE replayed in a held transaction
			const s = await seedScenario();
			const restored = await openBlockingTx(async (tx) => {
				await lockMeetingForSlotEdit(tx, s.sourceMeeting);
				await tx
					.update(meetings)
					.set({ status: "scheduled" })
					.where(eq(meetings.id, s.sourceMeeting));
			});
			const attaching = attach(s.speechId, s.targetSlot).then(
				() => "attached",
				(e: Error) => e.message,
			);
			await waitForLockWait("meetings", restored.pid);
			await restored.commit();
			expect(await attaching).toBe(SLOT_CHANGED_RELOAD_MESSAGE);
			expect(await slotSpeechId(s.sourceSlot)).toBe(s.speechId);
			expect(await slotSpeechId(s.targetSlot)).toBeNull();
		});

		it("the target meeting is cancelled while the reschedule waits: it refuses on the locked row and writes nothing", async () => {
			// protects=a speech is never put onto a meeting that was cancelled
			//   after this call read it as scheduled
			// fails_when=the re-assert on the locked target row is removed: the
			//   stale scheduled snapshot passes and the speech lands on the
			//   cancelled meeting
			// no_claim=the target's status at call time (the top-of-function read)
			const s = await seedScenario();
			const cancelling = await openBlockingTx(async (tx) => {
				await lockMeetingForSlotEdit(tx, s.targetMeeting);
				await tx
					.update(meetings)
					.set({ status: "cancelled" })
					.where(eq(meetings.id, s.targetMeeting));
			});
			const attaching = attach(s.speechId, s.targetSlot).then(
				() => "attached",
				(e: Error) => e.message,
			);
			await waitForLockWait("meetings", cancelling.pid);
			await cancelling.commit();
			expect(await attaching).toBe("That meeting is cancelled.");
			expect(await slotSpeechId(s.sourceSlot)).toBe(s.speechId);
			expect(await slotSpeechId(s.targetSlot)).toBeNull();
		});

		it("the speech moves to a meeting this did not lock while it waits: it refuses with the reload message and writes nothing", async () => {
			// protects=a source slot on a meeting outside the lock set is never
			//   unlinked on a status nobody protected
			// fails_when=the sources check that compares a source meeting's pre-lock
			//   status with its locked one is removed: a source on a meeting with no
			//   pre-lock status is unlinked and the speech lands on the target. (It is
			//   the same check as the restore case; there is no separate
			//   unlocked-meeting branch, it would be shadowed by this one.)
			// no_claim=which of the two causes fired, only that the call refuses with
			//   the reload message; the interleave is forced by holding the original
			//   source's meeting row while the speech is moved off it in that same
			//   transaction
			const s = await seedScenario();
			const thirdSlot = await slot(await meeting("scheduled"));
			const moving = await openBlockingTx(async (tx) => {
				await lockMeetingForSlotEdit(tx, s.sourceMeeting);
				await tx
					.update(roleSlots)
					.set({ speechId: null })
					.where(eq(roleSlots.id, s.sourceSlot));
				await tx
					.update(roleSlots)
					.set({ speechId: s.speechId })
					.where(eq(roleSlots.id, thirdSlot));
			});
			const attaching = attach(s.speechId, s.targetSlot).then(
				() => "attached",
				(e: Error) => e.message,
			);
			await waitForLockWait("meetings", moving.pid);
			await moving.commit();
			expect(await attaching).toBe(SLOT_CHANGED_RELOAD_MESSAGE);
			expect(await slotSpeechId(thirdSlot)).toBe(s.speechId);
			expect(await slotSpeechId(s.targetSlot)).toBeNull();
		});
	},
);
