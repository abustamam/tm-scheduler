/**
 * Reusing a member's saved speech on the meeting page (#1712).
 *
 * `linkSavedSpeechToHeldSlot` (the locked core) and the two server fns that
 * call it (`getSavedSpeechesForSlot`, `linkSavedSpeech`), against the worktree's
 * own test database. The server-fn cases run the REAL `createServerFn` handlers
 * with two boundaries faked and nothing else: the minimal `createServerFn`
 * adapter, and the cookie -> session lookup, the way
 * `speaker-details-cancelled.integration.test.ts` does.
 *
 * Every card below is `protects / fails_when / no_claim`.
 */
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	activityLog,
	clubs,
	guests,
	meetings,
	people,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { MEETING_CANCELLED_MESSAGE } from "#/lib/meeting-cancellation-notice";
import { MEETING_LOCKED_MESSAGE } from "#/lib/meeting-lifecycle";
import {
	PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE,
	SPEECH_SCHEDULED_ELSEWHERE_MESSAGE,
} from "#/lib/speech-messages";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";
import {
	cleanup,
	hasTestDb,
	openBlockingTx,
	type SeededClub,
	seedClub,
	seedPerson,
	testDb,
	waitForLockWait,
	withGuestPerson,
} from "#/test/db";
import { lockMeetingForSlotEdit } from "./meeting-slot-lock";
import { loadMeetingSlots } from "./meeting-slots-logic";

vi.mock("#/db", async () => ({ db: (await import("#/test/db")).testDb }));
vi.mock("@tanstack/react-start", () => ({
	createServerFn: () => ({
		validator: (parse: (input: unknown) => unknown) => ({
			handler:
				(handle: (input: { data: unknown }) => unknown) =>
				({ data }: { data: unknown }) =>
					handle({ data: parse(data) }),
		}),
	}),
}));

let sessionUserId: string | null = null;
let request = { headers: new Headers() };
vi.mock("@tanstack/react-start/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-start/server")>()),
	getRequest: () => request,
}));
vi.mock("#/lib/auth", () => ({
	auth: {
		api: {
			getSession: async () =>
				sessionUserId ? { user: { id: sessionUserId } } : null,
		},
	},
}));

const {
	linkSavedSpeechToHeldSlot,
	SAVED_SPEECH_MEMBERS_ONLY_MESSAGE,
	SAVED_SPEECH_NEEDS_SPEAKER_MESSAGE,
	SAVED_SPEECH_NOT_YOURS_MESSAGE,
	SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE,
	SLOT_ALREADY_HAS_SPEECH_MESSAGE,
	SLOT_CHANGED_RELOAD_MESSAGE,
} = await import("./slots-logic");
const { getSavedSpeechesForSlot, linkSavedSpeech } = await import("./slots");

/** Exact-string matcher, so a case cannot pass on an unrelated throw. */
const exact = (message: string) =>
	new RegExp(`^${message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`);

type MeetingStatus = "scheduled" | "cancelled" | "completed";

describe.skipIf(!hasTestDb)("saved speech reuse (#1712)", () => {
	let seed: SeededClub;
	let speakerDefId: string;
	/** Other clubs seeded by a case, cleaned up after it. */
	let others: SeededClub[] = [];
	let speechIds: string[] = [];
	let extraPeople: string[] = [];
	let nextMeeting = 0;

	beforeEach(async () => {
		request = { headers: new Headers() };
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
		sessionUserId = seed.memberUserId;
	});

	afterEach(async () => {
		sessionUserId = null;
		if (speechIds.length > 0) {
			await testDb.delete(speeches).where(inArray(speeches.id, speechIds));
		}
		for (const o of others) {
			await cleanup(o.clubId, [o.adminUserId, o.memberUserId]);
		}
		await cleanup(seed.clubId, [seed.adminUserId, seed.memberUserId]);
		if (extraPeople.length > 0) {
			await testDb.delete(people).where(inArray(people.id, extraPeople));
		}
		speechIds = [];
		others = [];
		extraPeople = [];
	});

	async function speech(
		personId: string | null,
		over: Partial<typeof speeches.$inferInsert> = {},
	): Promise<string> {
		const [row] = await testDb
			.insert(speeches)
			.values({ personId, title: "Saved Talk", ...over })
			.returning({ id: speeches.id });
		if (!row) throw new Error("Failed to seed a speech");
		speechIds.push(row.id);
		return row.id;
	}

	async function meeting(
		clubId: string,
		status: MeetingStatus = "scheduled",
	): Promise<string> {
		const [row] = await testDb
			.insert(meetings)
			.values({
				clubId,
				// A club allows one meeting per instant: step by a minute each call.
				scheduledAt: new Date(
					Date.now() + 14 * 24 * 60 * 60 * 1000 + nextMeeting++ * 60_000,
				),
				status,
			})
			.returning({ id: meetings.id });
		if (!row) throw new Error("Failed to seed a meeting");
		return row.id;
	}

	/** A speaker slot; `speechId` and a holder are optional. */
	async function slot(
		meetingId: string,
		over: Partial<typeof roleSlots.$inferInsert> = {},
		roleDefinitionId = speakerDefId,
	): Promise<string> {
		const [row] = await testDb
			.insert(roleSlots)
			.values({
				meetingId,
				roleDefinitionId,
				status: over.assignedMemberId ? "claimed" : "open",
				...over,
			})
			.returning({ id: roleSlots.id });
		if (!row) throw new Error("Failed to seed a slot");
		return row.id;
	}

	/** A TBA slot held by the seeded member, on a fresh scheduled meeting. */
	async function heldTbaSlot(): Promise<string> {
		return slot(await meeting(seed.clubId), {
			assignedMemberId: seed.memberId,
		});
	}

	const link = (slotId: string, speechId: string) =>
		testDb.transaction((tx) =>
			linkSavedSpeechToHeldSlot(tx, {
				slotId,
				speechId,
				actorMemberId: seed.adminMemberId,
				proof: "session",
			}),
		);

	async function slotSpeechId(slotId: string): Promise<string | null> {
		const [row] = await testDb
			.select({ speechId: roleSlots.speechId })
			.from(roleSlots)
			.where(eq(roleSlots.id, slotId));
		return row?.speechId ?? null;
	}

	/** Refusal: the message is exact and the slot is untouched. */
	async function expectRefused(
		slotId: string,
		speechId: string,
		message: string,
	) {
		const before = await slotSpeechId(slotId);
		await expect(link(slotId, speechId)).rejects.toThrow(exact(message));
		expect(await slotSpeechId(slotId)).toBe(before);
	}

	describe("linkSavedSpeechToHeldSlot", () => {
		it("links the speech, and the agenda read shows its title, project and introduction", async () => {
			// protects=the officer sees the saved speech's title, project and
			//   introduction on the meeting page with no retyping
			// fails_when=the link is written but the agenda still reads a TBA slot,
			//   or the speech's own fields are not what the slot now shows
			// no_claim=the rendered agenda page; the read is `loadMeetingSlots`, the
			//   loader the page uses, plus the speech row for the introduction
			const speechId = await speech(seed.personId, {
				title: "Ice Breaker",
				introduction: "Please welcome our speaker.",
				pathwayPath: "Presentation Mastery",
				projectName: "Ice Breaker",
				projectLevel: "Level 1",
			});
			const slotId = await heldTbaSlot();
			const result = await link(slotId, speechId);
			expect(result).toEqual({ title: "Ice Breaker" });
			expect(await slotSpeechId(slotId)).toBe(speechId);

			const [meetingRow] = await testDb
				.select({ meetingId: roleSlots.meetingId })
				.from(roleSlots)
				.where(eq(roleSlots.id, slotId));
			const slots = await loadMeetingSlots(meetingRow?.meetingId as string);
			const onAgenda = slots.find((s) => s.id === slotId);
			expect(onAgenda).toMatchObject({
				speechTitle: "Ice Breaker",
				projectName: "Ice Breaker",
				pathwayPath: "Presentation Mastery",
				projectLevel: "Level 1",
			});
			const [intro] = await testDb
				.select({ introduction: speeches.introduction })
				.from(roleSlots)
				.innerJoin(speeches, eq(speeches.id, roleSlots.speechId))
				.where(eq(roleSlots.id, slotId));
			expect(intro?.introduction).toBe("Please welcome our speaker.");
		});

		it("records one meeting_edit with reused: true", async () => {
			// protects=the feed shows who linked a saved speech, as a speech edit does
			// fails_when=no activity row, or one without the reused marker
			// no_claim=the feed's rendering
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			await link(slotId, speechId);
			const rows = await testDb
				.select({
					detail: activityLog.detail,
					actor: activityLog.actorMemberId,
				})
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.action, "meeting_edit"),
					),
				);
			expect(rows).toHaveLength(1);
			expect(rows[0]?.actor).toBe(seed.adminMemberId);
			expect(rows[0]?.detail).toMatchObject({
				speechId,
				reused: true,
				proof: "session",
			});
		});

		it("refuses another person's speech", async () => {
			// protects=a member's speech can only go on that member's own slot
			// fails_when=the owner check is dropped and a stranger's speech is linked
			// no_claim=none beyond protects
			const otherPerson = await seedPerson({ name: "Someone Else" });
			extraPeople.push(otherPerson);
			const speechId = await speech(otherPerson);
			const slotId = await heldTbaSlot();
			await expectRefused(slotId, speechId, SAVED_SPEECH_NOT_YOURS_MESSAGE);
		});

		it("refuses a slot that already has a speech", async () => {
			// protects=an existing speech is never silently replaced
			// fails_when=the NULL check is dropped and the slot's speech is swapped
			// no_claim=none beyond protects
			const current = await speech(seed.personId, { title: "Current" });
			const saved = await speech(seed.personId, { title: "Saved" });
			const slotId = await slot(await meeting(seed.clubId), {
				assignedMemberId: seed.memberId,
				speechId: current,
			});
			await expectRefused(slotId, saved, SLOT_ALREADY_HAS_SPEECH_MESSAGE);
			expect(await slotSpeechId(slotId)).toBe(current);
		});

		it("refuses a guest-held slot", async () => {
			// protects=only a member's saved speech is offered; a guest has none
			// fails_when=the guest arm is dropped and falls through to the owner check
			// no_claim=none beyond protects
			const guest = await withGuestPerson({
				clubId: seed.clubId,
				name: "Gus Guest",
			});
			const [g] = await testDb
				.insert(guests)
				.values(guest)
				.returning({ id: guests.id });
			const speechId = await speech(seed.personId);
			const slotId = await slot(await meeting(seed.clubId), {
				assignedGuestId: g?.id,
			});
			await expectRefused(slotId, speechId, SAVED_SPEECH_MEMBERS_ONLY_MESSAGE);
		});

		it("refuses an open slot", async () => {
			// protects=a speech cannot be put on a slot nobody holds
			// fails_when=the holder check is dropped
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId);
			const slotId = await slot(await meeting(seed.clubId));
			await expectRefused(slotId, speechId, SAVED_SPEECH_NEEDS_SPEAKER_MESSAGE);
		});

		it("refuses a speech on another meeting's slot in the same club", async () => {
			// protects=one speech, one lineup: no silent move off a live agenda
			// fails_when=a same-club non-cancelled source is unlinked instead of refused
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId);
			const sourceSlot = await slot(await meeting(seed.clubId), {
				assignedMemberId: seed.memberId,
				speechId,
			});
			const slotId = await heldTbaSlot();
			await expectRefused(
				slotId,
				speechId,
				SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE,
			);
			expect(await slotSpeechId(sourceSlot)).toBe(speechId);
		});

		it.each([
			["scheduled"],
			["cancelled"],
		] as const)("refuses a speech held in ANOTHER club (%s meeting), both slots unchanged", async (status) => {
			// protects=this write never touches another club's lineup, cancelled
			//   meeting included
			// fails_when=the cross-club source is unlinked or relinked
			// no_claim=the other club is a separate seeded club; the speech's owner
			//   is not a member of it (the FK does not need it)
			const other = await seedClub();
			others.push(other);
			const speechId = await speech(seed.personId);
			const [otherDef] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: other.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
				})
				.returning({ id: roleDefinitions.id });
			const otherSlot = await slot(
				await meeting(other.clubId, status),
				{ speechId },
				otherDef?.id,
			);
			const slotId = await heldTbaSlot();
			await expectRefused(slotId, speechId, SPEECH_SCHEDULED_ELSEWHERE_MESSAGE);
			expect(await slotSpeechId(slotId)).toBeNull();
			expect(await slotSpeechId(otherSlot)).toBe(speechId);
		});

		it("refuses an off-schedule (past) speech", async () => {
			// protects=a speech given outside any meeting is a record, not a draft
			// fails_when=the deliveredOffSchedule check is dropped
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId, {
				deliveredOffSchedule: true,
			});
			const slotId = await heldTbaSlot();
			await expectRefused(
				slotId,
				speechId,
				PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE,
			);
		});

		it.each([
			["cancelled", MEETING_CANCELLED_MESSAGE],
			["completed", MEETING_LOCKED_MESSAGE],
		] as const)("refuses a %s meeting", async (status, message) => {
			// protects=a frozen meeting's lineup is read-only
			// fails_when=the plan-class meeting check is dropped
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId);
			const slotId = await slot(await meeting(seed.clubId, status), {
				assignedMemberId: seed.memberId,
			});
			await expectRefused(slotId, speechId, message);
		});

		it("refuses an archived club", async () => {
			// protects=a taken-down club accepts no writes
			// fails_when=the archive gate is dropped from the core
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			await testDb
				.update(clubs)
				.set({ archivedAt: new Date() })
				.where(eq(clubs.id, seed.clubId));
			await expectRefused(slotId, speechId, CLUB_ARCHIVED_MESSAGE);
		});

		it("unlinks a same-club source on a cancelled meeting", async () => {
			// protects=a speech left on a cancelled meeting is still reusable, and
			//   the cancelled slot ends with no speech
			// fails_when=the cancelled source is refused, or left linked (the unique
			//   index would then fail the UPDATE)
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId);
			const sourceSlot = await slot(await meeting(seed.clubId, "cancelled"), {
				assignedMemberId: seed.memberId,
				speechId,
			});
			const slotId = await heldTbaSlot();
			await link(slotId, speechId);
			expect(await slotSpeechId(slotId)).toBe(speechId);
			expect(await slotSpeechId(sourceSlot)).toBeNull();
		});

		it("un-archives an archived speech it links", async () => {
			// protects=a speech scheduled again is no longer hidden as a draft
			// fails_when=archived stays true
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId, { archived: true });
			const slotId = await heldTbaSlot();
			await link(slotId, speechId);
			const [row] = await testDb
				.select({ archived: speeches.archived })
				.from(speeches)
				.where(eq(speeches.id, speechId));
			expect(row?.archived).toBe(false);
		});

		it("refuses a missing speech and a missing slot", async () => {
			// protects=an unknown id is a clean refusal, not a crash
			// fails_when=the not-found checks are dropped
			// no_claim=none beyond protects
			const slotId = await heldTbaSlot();
			await expectRefused(slotId, randomUUID(), "Speech not found.");
			await expect(link(randomUUID(), randomUUID())).rejects.toThrow(
				exact("Role not found."),
			);
		});

		it("two concurrent links of one speech: exactly one wins, with the unique-index message", async () => {
			// protects=a speech sits on at most one slot even when two links race
			//   past each other's unlocked reads
			// fails_when=the unique-violation catch is dropped (a raw 23505 reaches
			//   the officer) or both links succeed
			// no_claim=the loser is held at its UPDATE by the winner's uncommitted
			//   row, which is the path under test; the order of arrival is forced
			const speechId = await speech(seed.personId);
			const slotA = await heldTbaSlot();
			const slotB = await heldTbaSlot();
			const winner = await openBlockingTx(async (tx) => {
				await linkSavedSpeechToHeldSlot(tx, {
					slotId: slotA,
					speechId,
					actorMemberId: null,
					proof: "session",
				});
			});
			const loser = link(slotB, speechId).then(
				() => "linked",
				(e: Error) => e.message,
			);
			await waitForLockWait("role_slots", winner.pid);
			await winner.commit();
			expect(await loser).toBe(SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE);
			const holders = await testDb
				.select({ id: roleSlots.id })
				.from(roleSlots)
				.where(eq(roleSlots.speechId, speechId));
			expect(holders.map((h) => h.id)).toEqual([slotA]);
		});

		it("a restore of the cancelled source meeting commits first: the link sees it live and refuses", async () => {
			// protects=the speech is never stripped off an agenda that an officer
			//   restored between the link's unlocked read and its unlink
			// fails_when=the source meeting is not locked with the target, so the
			//   link reads the stale cancelled status and unlinks a live agenda
			// no_claim=the restore is the real lock + status UPDATE of
			//   applyRestoreMeeting, replayed in a held transaction; arrival order
			//   is forced by waitForLockWait
			const speechId = await speech(seed.personId);
			const sourceMeeting = await meeting(seed.clubId, "cancelled");
			const sourceSlot = await slot(sourceMeeting, {
				assignedMemberId: seed.memberId,
				speechId,
			});
			const slotId = await heldTbaSlot();
			const restore = await openBlockingTx(async (tx) => {
				await lockMeetingForSlotEdit(tx, sourceMeeting);
				await tx
					.update(meetings)
					.set({ status: "scheduled" })
					.where(eq(meetings.id, sourceMeeting));
			});
			const linking = link(slotId, speechId).then(
				() => "linked",
				(e: Error) => e.message,
			);
			await waitForLockWait("meetings", restore.pid);
			await restore.commit();
			expect(await linking).toBe(SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE);
			expect(await slotSpeechId(sourceSlot)).toBe(speechId);
			expect(await slotSpeechId(slotId)).toBeNull();
		});

		it("the speech lands on another meeting's slot while the link waits on the slot lock: the link refuses, nothing moves", async () => {
			// protects=a source slot found only AFTER the slot lock (its meeting is
			//   not among the locked ones) is never unlinked on a stale status
			// fails_when=the post-lock source set is not checked against the locked
			//   meetings, so a cancelled source we never locked is unlinked
			// no_claim=the late source is a cancelled meeting's slot, the one case
			//   the link would otherwise unlink; a live one is refused either way
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			const lateSource = await slot(await meeting(seed.clubId, "cancelled"), {
				assignedMemberId: seed.memberId,
			});
			const mover = await openBlockingTx(async (tx) => {
				await tx
					.update(roleSlots)
					.set({ status: "claimed" })
					.where(eq(roleSlots.id, slotId));
				await tx
					.update(roleSlots)
					.set({ speechId })
					.where(eq(roleSlots.id, lateSource));
			});
			const linking = link(slotId, speechId).then(
				() => "linked",
				(e: Error) => e.message,
			);
			await waitForLockWait("role_slots", mover.pid);
			await mover.commit();
			expect(await linking).toBe(SLOT_CHANGED_RELOAD_MESSAGE);
			expect(await slotSpeechId(lateSource)).toBe(speechId);
			expect(await slotSpeechId(slotId)).toBeNull();
		});

		it("the holder is reassigned while the link waits on the slot lock: the link refuses and the slot is unchanged", async () => {
			// protects=a speech is never attached to a slot whose holder changed
			//   after the officer opened the sheet
			// fails_when=the holder is not re-read under the slot lock (the speech
			//   of the former holder lands on the new holder's slot)
			// no_claim=the final UPDATE's assigned_member_id predicate is not what
			//   refuses here: the holder re-read under the lock already does, and
			//   the lock makes the UPDATE predicate unreachable on its own
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			const reassign = await openBlockingTx(async (tx) => {
				await tx
					.update(roleSlots)
					.set({ assignedMemberId: seed.adminMemberId })
					.where(eq(roleSlots.id, slotId));
			});
			const linking = link(slotId, speechId).then(
				() => "linked",
				(e: Error) => e.message,
			);
			await waitForLockWait("role_slots", reassign.pid);
			await reassign.commit();
			expect(await linking).toBe(SAVED_SPEECH_NOT_YOURS_MESSAGE);
			expect(await slotSpeechId(slotId)).toBeNull();
			const [row] = await testDb
				.select({ holder: roleSlots.assignedMemberId })
				.from(roleSlots)
				.where(eq(roleSlots.id, slotId));
			expect(row?.holder).toBe(seed.adminMemberId);
		});
	});

	describe("server fns", () => {
		it("getSavedSpeechesForSlot lists only the holder's unscheduled, unarchived speeches, newest first, without an introduction", async () => {
			// protects=the sheet offers exactly what the profile's Unscheduled list
			//   would, and leaks no introduction
			// fails_when=an archived, scheduled or someone else's speech is listed,
			//   or the introduction is returned
			// no_claim=the 20-row cap
			const older = await speech(seed.personId, {
				title: "Older",
				introduction: "secret intro",
				updatedAt: new Date("2026-01-01"),
			});
			const newer = await speech(seed.personId, {
				title: "Newer",
				updatedAt: new Date("2026-06-01"),
			});
			await speech(seed.personId, { title: "Archived", archived: true });
			const scheduled = await speech(seed.personId, { title: "Scheduled" });
			await slot(await meeting(seed.clubId), {
				assignedMemberId: seed.memberId,
				speechId: scheduled,
			});
			const stranger = await seedPerson({ name: "Stranger" });
			extraPeople.push(stranger);
			await speech(stranger, { title: "Not mine" });
			const slotId = await heldTbaSlot();
			const out = await getSavedSpeechesForSlot({ data: { slotId } });
			expect(out.map((s) => s.id)).toEqual([newer, older]);
			expect(Object.keys(out[0] ?? {}).sort()).toEqual(
				[
					"id",
					"pathwayPath",
					"projectLevel",
					"projectName",
					"title",
					"updatedAt",
				].sort(),
			);
		});

		it("getSavedSpeechesForSlot returns [] for a holder with no saved speeches", async () => {
			// protects=an empty list is a clean [] (no query over an empty id set)
			// fails_when=the empty case throws or returns another holder's speeches
			// no_claim=none beyond protects
			const slotId = await heldTbaSlot();
			expect(await getSavedSpeechesForSlot({ data: { slotId } })).toEqual([]);
		});

		it("getSavedSpeechesForSlot leaves out a speech a slot in another club holds", async () => {
			// protects=the sheet never offers a speech whose link would refuse
			// fails_when=the cross-club filter is dropped
			// no_claim=none beyond protects
			const other = await seedClub();
			others.push(other);
			const blocked = await speech(seed.personId, { title: "Elsewhere" });
			const free = await speech(seed.personId, { title: "Free" });
			const [otherDef] = await testDb
				.insert(roleDefinitions)
				.values({
					clubId: other.clubId,
					name: "Speaker",
					category: "speaker",
					isSpeakerRole: true,
				})
				.returning({ id: roleDefinitions.id });
			await slot(
				await meeting(other.clubId, "cancelled"),
				{ speechId: blocked },
				otherDef?.id,
			);
			const slotId = await heldTbaSlot();
			const out = await getSavedSpeechesForSlot({ data: { slotId } });
			expect(out.map((s) => s.id)).toEqual([free]);
		});

		it("getSavedSpeechesForSlot returns [] for a guest-held, open, has-speech or non-speaker slot", async () => {
			// protects=the sheet shows no section where a link could not apply
			// fails_when=any of the four guards is dropped and the holder's list leaks
			// no_claim=none beyond protects
			const mine = await speech(seed.personId);
			const guest = await withGuestPerson({
				clubId: seed.clubId,
				name: "Gus Guest",
			});
			const [g] = await testDb
				.insert(guests)
				.values(guest)
				.returning({ id: guests.id });
			const m = await meeting(seed.clubId);
			const guestSlot = await slot(m, { assignedGuestId: g?.id });
			const openSlot = await slot(m);
			const hasSpeech = await slot(m, {
				assignedMemberId: seed.memberId,
				speechId: await speech(seed.personId, { title: "On the slot" }),
			});
			const timer = await slot(
				m,
				{ assignedMemberId: seed.memberId },
				seed.roleDefinitionId,
			);
			for (const slotId of [guestSlot, openSlot, hasSpeech, timer]) {
				expect(await getSavedSpeechesForSlot({ data: { slotId } })).toEqual([]);
			}
			// The control: the same speech IS offered on a held TBA slot.
			const tba = await heldTbaSlot();
			expect(
				(await getSavedSpeechesForSlot({ data: { slotId: tba } })).map(
					(s) => s.id,
				),
			).toEqual([mine]);
		});

		it("linkSavedSpeech links through the server fn and returns the title", async () => {
			// protects=a signed-in member of the club can use a saved speech, and the
			//   actor is the session's membership
			// fails_when=the handler does not reach the core, or credits no actor
			// no_claim=none beyond protects
			const speechId = await speech(seed.personId, { title: "Via the fn" });
			const slotId = await heldTbaSlot();
			const out = await linkSavedSpeech({ data: { slotId, speechId } });
			expect(out).toEqual({ ok: true, title: "Via the fn" });
			expect(await slotSpeechId(slotId)).toBe(speechId);
			const [log] = await testDb
				.select({ actor: activityLog.actorMemberId })
				.from(activityLog)
				.where(
					and(
						eq(activityLog.clubId, seed.clubId),
						eq(activityLog.action, "meeting_edit"),
					),
				);
			expect(log?.actor).toBe(seed.memberId);
		});

		it("linkSavedSpeech refuses a signed-out caller and writes nothing", async () => {
			// protects=no session, no write
			// fails_when=requireSessionActor is removed from linkSavedSpeech
			// no_claim=the archive gate; this is the session gate only
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			sessionUserId = null;
			await expect(
				linkSavedSpeech({ data: { slotId, speechId } }),
			).rejects.toThrow(exact(SIGN_IN_REQUIRED_MESSAGE));
			expect(await slotSpeechId(slotId)).toBeNull();
		});

		it("getSavedSpeechesForSlot refuses a signed-out caller", async () => {
			// protects=a member's speech titles are not readable without a session
			// fails_when=requireSessionActor is removed from getSavedSpeechesForSlot
			// no_claim=the archive gate; this is the session gate only
			await speech(seed.personId, { title: "Private draft" });
			const slotId = await heldTbaSlot();
			sessionUserId = null;
			await expect(
				getSavedSpeechesForSlot({ data: { slotId } }),
			).rejects.toThrow(exact(SIGN_IN_REQUIRED_MESSAGE));
		});

		it("linkSavedSpeech refuses a caller who is not a member of the club", async () => {
			// protects=a signed-in stranger cannot attach a speech to this club's slot
			// fails_when=the gate checks for a session but not the club
			// no_claim=none beyond protects
			const outsider = await seedClub();
			others.push(outsider);
			const speechId = await speech(seed.personId);
			const slotId = await heldTbaSlot();
			sessionUserId = outsider.memberUserId;
			await expect(
				linkSavedSpeech({ data: { slotId, speechId } }),
			).rejects.toThrow();
			expect(await slotSpeechId(slotId)).toBeNull();
		});
	});

	describe("round trip", () => {
		it("assign, save a speech, release, assign elsewhere, link: one speech row", async () => {
			// protects=the whole point of #1712: the speech typed once is the speech
			//   used again, not a second copy
			// fails_when=release deletes the speech, or the link makes a new row
			// no_claim=the UI between the steps; each step is its core, not the click
			const { saveSpeakerDetailsCore, releaseSlotCore } = await import(
				"./slots-logic"
			);
			const slotOne = await heldTbaSlot();
			const [slotOneRow] = await testDb
				.select({ meetingId: roleSlots.meetingId })
				.from(roleSlots)
				.where(eq(roleSlots.id, slotOne));
			await testDb.transaction((tx) =>
				saveSpeakerDetailsCore(tx, {
					meetingId: slotOneRow?.meetingId as string,
					slotId: slotOne,
					details: { speechTitle: "Round Trip", introduction: "Hello" },
					actorMemberId: seed.adminMemberId,
					proof: "session",
				}),
			);
			const [created] = await testDb
				.select({ id: speeches.id })
				.from(speeches)
				.where(eq(speeches.personId, seed.personId));
			const speechId = created?.id as string;
			speechIds.push(speechId);
			await releaseSlotCore(testDb, {
				slotId: slotOne,
				actorMemberId: seed.adminMemberId,
			});
			expect(await slotSpeechId(slotOne)).toBeNull();
			const slotTwo = await heldTbaSlot();
			const offered = await getSavedSpeechesForSlot({
				data: { slotId: slotTwo },
			});
			expect(offered.map((s) => s.id)).toEqual([speechId]);
			await linkSavedSpeech({ data: { slotId: slotTwo, speechId } });
			expect(await slotSpeechId(slotTwo)).toBe(speechId);
			const all = await testDb
				.select({ id: speeches.id })
				.from(speeches)
				.where(eq(speeches.personId, seed.personId));
			expect(all).toHaveLength(1);
		});
	});
});
