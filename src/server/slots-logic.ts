// Speaker-slot management DB logic, split out from `slots.ts` (a createServerFn
// module the guard test forbids from exporting db-touching functions).
// Integration-testable by mocking `#/db`.
import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import { db } from "#/db";
import {
	guests,
	meetings,
	members,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import { CLUB_ARCHIVED_MESSAGE } from "#/lib/club-archive";
import { holderKey } from "#/lib/holder-key";
import { MEETING_CANCELLED_MESSAGE } from "#/lib/meeting-cancellation-notice";
import {
	assertMeetingAccepts,
	MEETING_LOCKED_MESSAGE,
	type MeetingWriteClass,
	meetingRefusal,
} from "#/lib/meeting-lifecycle";
import {
	pairedRoleIds,
	pickSpeakerAndEvaluatorRoles,
	type SpeakerEvaluatorRoles,
} from "#/lib/meeting-roles";
import { NO_PERMISSION_MESSAGE } from "#/lib/permission-message";
import { normalizePresentationUrl } from "#/lib/presentation-url";
import { speechWindowForProject } from "#/lib/project-speech-windows";
import {
	PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE,
	SPEECH_SCHEDULED_ELSEWHERE_MESSAGE,
} from "#/lib/speech-messages";
import { isRealSpeechTitle, TBA_SPEECH_TITLE } from "#/lib/speech-title";
import {
	type ConnectorOfficerActor,
	isConnectorSelf,
	MEMBER_NOT_ELIGIBLE_MESSAGE,
	SIGN_IN_REQUIRED_MESSAGE,
	type WriteProof,
} from "#/lib/write-proof";
import { logActivity } from "./activity";
import {
	type AttendancePlanStatus,
	isMemberNotComing,
	isMemberUnavailable,
	lockMemberAttendance,
	setPlanStatus,
} from "./attendance-plan-logic";
import { closeCoverRequest } from "./cover-close";
import { assertClubNotArchived, requireClubRole } from "./guards";
import { loadTmodMemberId } from "./meeting-authz-logic";
import { lockMeetingForSlotEdit } from "./meeting-slot-lock";
import { loadMeetingShapeDefs, roleDefScope } from "./meeting-templates-logic";
import { meetingAcceptsWrite, meetingRowAccepts } from "./meeting-write-gate";
import { PLAN_ACCEPTING_CANCELLED } from "./meeting-write-options";
import { lockMembershipsAgainstMerge } from "./membership-merge-lock";
import { isEffectiveAdmin } from "./officers-logic";
import { PermanentRefusal, toPermanentRefusal } from "./permanent-refusal";
import { isUniqueViolation } from "./pg-errors";
import { resolveProjectDisplay } from "./project-picker-logic";
import { SLOT_GONE } from "./slot-write-answers";
import { resolveWriteActorWithProof } from "./write-actor-logic";

// Either the main db client or a drizzle transaction — so speech helpers can run
// inside a caller's transaction and commit atomically with the slot change.
type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];
// A transaction only: for a helper that takes a transaction-scoped lock, which
// on the pooled client would be released as soon as it was granted.
type Tx = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** The club's resolved speaker/evaluator role ids, plus whether each is
 *  currently `enabled` (#368) — a disabled role must never be reintroduced by
 *  the "+ Add speaker" path, which `applyAddSpeakerSlot` below enforces using
 *  these flags. `evaluatorEnabled` is false (not just absent) when the club has
 *  no paired evaluator role at all, which is the safe default for a caller
 *  that only checks the flag before inserting. */
export async function clubRoles(
	conn: DbOrTx,
	clubId: string,
	templateId: string | null,
): Promise<
	SpeakerEvaluatorRoles & { speakerEnabled: boolean; evaluatorEnabled: boolean }
> {
	// Scoped to the MEETING's SHAPE, never the whole bank. Over the union, a
	// contest meeting's "+ Add speaker" resolves through
	// `pickSpeakerAndEvaluatorRoles`, which takes the lowest `sortOrder` speaker
	// role — the club's standard Speaker — and adds a slot that renders nowhere
	// on the contest sheet, leaving no in-product way to change the contestant
	// count. The mirror case is what makes `standing` load-bearing on the
	// STANDARD arm since #801: the bank now holds the contest's own roles too,
	// so without it a promoted Contestant is a candidate on every ordinary
	// meeting. A union is wrong in both directions; it is not an optimisation
	// this could take.
	//
	// `templateId` is the caller's to supply, and it must come off the row the
	// caller holds LOCKED (`lockMeetingForSlotEdit`) — it is a meeting-row column,
	// and which shape it names decides which role ids this returns. Resolved from
	// a pre-transaction copy, a conversion committing in the window sends the
	// insert to the other shape's Speaker.
	const defs = await loadMeetingShapeDefs(conn, clubId, templateId);
	const picked = pickSpeakerAndEvaluatorRoles(defs);
	const enabledOf = (id: string | null) =>
		id ? (defs.find((d) => d.id === id)?.enabled ?? false) : false;
	return {
		...picked,
		speakerEnabled: enabledOf(picked.speakerRoleId),
		evaluatorEnabled: enabledOf(picked.evaluatorRoleId),
	};
}

/** Re-read the meeting's status on the caller's connection and refuse a frozen
 *  one with its write class's sentence. The post-statement half of
 *  `meetingAcceptsWrite`: a zero-row UPDATE says nothing about WHY, and the
 *  member's next step differs between "someone beat you to it", "the meeting is
 *  cancelled" and "the meeting is locked". A meeting that is gone, or that
 *  accepts the class again by now, is not refused here: the caller says what it
 *  said before. */
async function assertMeetingAcceptsOn(
	conn: DbOrTx,
	meetingId: string,
	writeClass: MeetingWriteClass,
): Promise<void> {
	const [row] = await conn
		.select({ status: meetings.status })
		.from(meetings)
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (row) assertMeetingAccepts(row.status, writeClass);
}

/** Next 0-based slotIndex for a (meeting, role) pair. */
function nextIndex(indices: number[]): number {
	return indices.length === 0 ? 0 : Math.max(...indices) + 1;
}

/**
 * The numbering read, taken on the caller's transaction — which is the whole
 * point of it being one function. "What is the next index" is a DECISION, not a
 * lookup, so it is only correct while `lockMeetingForSlotEdit` holds the meeting
 * row; computed on a pre-transaction snapshot, two concurrent adds resolve the
 * same answer and both insert it, and nothing in the database says no
 * (`role_slots` constrains only `speech_id`). Both add paths route through here
 * so there is ONE place where "read under the lock" is true or false.
 *
 * What is load-bearing is the ORDER — this call must come after the caller's
 * `lockMeetingForSlotEdit`, because that is the statement that parks a second
 * writer. Passing `db` instead of `tx` from that position measures the same on
 * `tm_test` (READ COMMITTED gives the other connection a post-commit snapshot
 * too), so the type is the cheap half; the placement is the half a reader has
 * to check, and `role-slot-index-lock.integration.test.ts` is what checks it.
 */
async function nextIndexUnderLock(
	tx: DbOrTx,
	meetingId: string,
	roleDefinitionId: string,
): Promise<number> {
	const existing = await tx
		.select({ slotIndex: roleSlots.slotIndex })
		.from(roleSlots)
		.where(
			and(
				eq(roleSlots.meetingId, meetingId),
				eq(roleSlots.roleDefinitionId, roleDefinitionId),
			),
		);
	return nextIndex(existing.map((s) => s.slotIndex));
}

/** Add one Speaker slot (+ a paired Evaluator slot, count-parity). Reached from
 *  a PUBLIC, no-session path (a self-asserted TMOD, see `requireMeetingAgendaEditor`
 *  in `guards.ts`), so it must independently enforce `enabled` (#368) — the roles
 *  admin toggle already clears a disabled role's open slots from upcoming
 *  meetings, and this is the one place a public caller could otherwise put one
 *  right back. Rejects outright when the club's Speaker role is disabled (there's
 *  nothing sensible to add); silently skips the Evaluator insert when only the
 *  paired Evaluator role is disabled (the Speaker slot alone is still useful). */
export async function applyAddSpeakerSlot(
	input: {
		meetingId: string;
		actorMemberId: string | null;
	},
	conn?: Tx,
) {
	const run = async (tx: Tx) => {
		// Status and shape decisions must use the row acquired after any lock wait.
		const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
		assertMeetingAccepts(meeting.status, "plan");
		const { speakerRoleId, evaluatorRoleId, speakerEnabled, evaluatorEnabled } =
			await clubRoles(tx, meeting.clubId, meeting.templateId);
		if (!speakerEnabled) {
			throw new Error("This club's Speaker role is currently disabled.");
		}
		// BOTH numbering reads happen here, before either insert, so neither index
		// is derived from a row this same call just wrote. A null evaluator index
		// IS the "skip the evaluator insert" decision — the disabled-paired-role
		// case (#368) — so the insert below gates on it rather than re-testing
		// `evaluatorEnabled` and leaving two places that could disagree.
		const speakerIndex = await nextIndexUnderLock(
			tx,
			input.meetingId,
			speakerRoleId,
		);
		const evaluatorIndex =
			evaluatorRoleId && evaluatorEnabled
				? await nextIndexUnderLock(tx, input.meetingId, evaluatorRoleId)
				: null;
		// `returning` so the evaluator can point at this speaker (#512). The pair
		// is already established here — the "+ Add speaker" button creates both
		// rows in this one transaction — but until now the link was never written
		// down, so `role_slots.evaluates_slot_id` was NULL on every meeting made
		// through the app and five readers of it silently did nothing.
		const [speaker] = await tx
			.insert(roleSlots)
			.values({
				meetingId: input.meetingId,
				roleDefinitionId: speakerRoleId,
				slotIndex: speakerIndex,
			})
			.returning({ id: roleSlots.id });
		if (evaluatorRoleId && evaluatorIndex !== null) {
			await tx.insert(roleSlots).values({
				meetingId: input.meetingId,
				roleDefinitionId: evaluatorRoleId,
				slotIndex: evaluatorIndex,
				// The realign below re-points every link positionally anyway; writing
				// the pair here keeps the insert self-consistent on its own.
				evaluatesSlotId: speaker.id,
			});
		}
		// Positional pairing: heal any drifted links (a crossed legacy meeting
		// fixes itself on its next edit) and keep numbering dense.
		await realignEvaluatorPairs(
			tx,
			input.meetingId,
			speakerRoleId,
			evaluatorRoleId,
		);
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { change: "speaker_added" },
		});
		return { clubId: meeting.clubId };
	};
	// `conn`: the caller's open transaction (the `edit_speaker_slots` tool runs
	// several steps in one, under its own meeting lock). Without it, today's
	// behaviour: one transaction of its own.
	return conn ? run(conn) : db.transaction(run);
}

/** The club's whole role BANK in the shape `pairedRoleIds` needs, plus
 *  name/id/enabled/standing.
 *
 *  The ATTACHABLE set, which since #801 is no longer the same question as "what
 *  is this meeting made of" (`loadMeetingShapeDefs`). It deliberately carries
 *  non-standing rows: attaching the club's own Timer to a special meeting is
 *  the reported bug, and a contest role an officer wants on a second contest is
 *  the same request from the other side. `standing` gates AUTO-GENERATION, not
 *  what a person may choose on purpose. */
async function clubRoleDefs(conn: DbOrTx, clubId: string) {
	return conn
		.select({
			id: roleDefinitions.id,
			name: roleDefinitions.name,
			category: roleDefinitions.category,
			defaultCount: roleDefinitions.defaultCount,
			sortOrder: roleDefinitions.sortOrder,
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			enabled: roleDefinitions.enabled,
			standing: roleDefinitions.standing,
		})
		.from(roleDefinitions)
		.where(roleDefScope(clubId));
}

/** Add one open slot of an arbitrary non-paired role to a meeting. Duplicates
 *  allowed (next slotIndex). Rejects the speaker/paired-evaluator roles (those
 *  go through the +/- speaker buttons) and roles from another club.
 *
 *  TWO different role sets, and that is the whole of #801's read-side fix. The
 *  ATTACHABLE set is the club's bank, so a meeting on a custom agenda can reach
 *  its own club's Timer — it could not before, because one either/or predicate
 *  answered both questions and this call simply threw "Role not found for this
 *  club." The PAIRED set is the meeting's declared shape, so "add speakers with
 *  the speaker controls" still names the right pair on a contest (Contestant)
 *  and on an ordinary meeting (Speaker).
 *
 *  Rejects on `enabled`, never on `standing`: a non-standing role is one the
 *  club is not scheduled to run by default, not one it has turned off. */
export async function applyAddRoleSlot(input: {
	meetingId: string;
	roleDefinitionId: string;
	actorMemberId: string | null;
}) {
	const { clubId } = await db.transaction((tx) => addRoleSlotCore(tx, input));
	return { clubId };
}

/** The body of `applyAddRoleSlot`, on the CALLER's transaction, so a caller that
 *  already holds the meeting lock (the `edit_role_slots` MCP tool locks, re-plans,
 *  compares its hash and writes in one transaction) does not open a second
 *  connection that would wait on it. Takes the meeting lock itself; re-taking it
 *  in the same transaction is a no-op. */
export async function addRoleSlotCore(
	tx: Tx,
	input: {
		meetingId: string;
		roleDefinitionId: string;
		actorMemberId: string | null;
	},
): Promise<{ clubId: string; slotId: string }> {
	// THE LOCK COMES FIRST, and every gate below reads the row it returns
	// (#803, review). Numbering was only half of what was racing here: two of
	// the checks are themselves meeting-ROW reads, and both decide whether the
	// insert may happen at all.
	//
	// `status` is the plain one — under READ COMMITTED a concurrent "complete
	// meeting" commits between an unlocked read of it and this insert, and the
	// slot lands on a completed meeting. `templateId` is the quieter one: it
	// picks the meeting's declared SHAPE, and the shape is what decides whether
	// this role is a paired speaker/evaluator role the "+ Add role" path must
	// refuse. Converting a meeting to a template that calls this role a
	// Contestant, committed in that same window, admits a slot the speaker
	// controls own.
	//
	// The one read here the lock does NOT govern is `clubRoleDefs` — the club's
	// role bank is club-scoped and no meeting row decides it. It runs on `tx`
	// for one snapshot rather than because it needs the lock.
	const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
	assertMeetingAccepts(meeting.status, "plan");

	const defs = await clubRoleDefs(tx, meeting.clubId);
	const role = defs.find((d) => d.id === input.roleDefinitionId);
	if (!role) throw new Error("Role not found for this club.");
	if (!role.enabled) throw new Error("This role is currently disabled.");
	const shape = await loadMeetingShapeDefs(
		tx,
		meeting.clubId,
		meeting.templateId,
	);
	if (pairedRoleIds(shape).has(role.id)) {
		throw new Error("Add speakers with the speaker controls.");
	}

	const slotIndex = await nextIndexUnderLock(
		tx,
		input.meetingId,
		input.roleDefinitionId,
	);
	const [created] = await tx
		.insert(roleSlots)
		.values({
			meetingId: input.meetingId,
			roleDefinitionId: input.roleDefinitionId,
			slotIndex,
		})
		.returning({ id: roleSlots.id });
	if (!created) throw new Error("Role slot insert returned no row.");
	await logActivity(tx, {
		clubId: meeting.clubId,
		actorMemberId: input.actorMemberId,
		action: "meeting_edit",
		targetType: "meeting",
		targetId: input.meetingId,
		detail: {
			change: "role_added",
			roleDefinitionId: input.roleDefinitionId,
		},
	});
	return { clubId: meeting.clubId, slotId: created.id };
}

/** Remove one unclaimed, non-paired slot from a meeting. Rejects a claimed slot
 *  (never destroys an assignment) and the speaker/paired-evaluator roles. */
export async function applyRemoveRoleSlot(input: {
	slotId: string;
	actorMemberId: string | null;
}) {
	// Locate first, then lock meeting before slot, matching the lineup editors.
	const [target] = await db
		.select({ meetingId: roleSlots.meetingId })
		.from(roleSlots)
		.where(eq(roleSlots.id, input.slotId))
		.limit(1);
	if (!target) throw new Error(SLOT_NOT_FOUND_MESSAGE);

	return db.transaction((tx) =>
		removeRoleSlotCore(tx, { ...input, meetingId: target.meetingId }),
	);
}

/** Whether a slot is held: seated with a member or guest, or in any status but
 *  `open`. The ONE copy of the rule: `removeRoleSlotCore` refuses on it and the
 *  `edit_role_slots` preview reads it, so the preview cannot promise a removal
 *  the write refuses. */
export function isSlotHeld(slot: {
	status: string;
	assignedMemberId: string | null;
	assignedGuestId: string | null;
}): boolean {
	return Boolean(
		slot.assignedMemberId || slot.assignedGuestId || slot.status !== "open",
	);
}

/** The body of `applyRemoveRoleSlot` on the caller's transaction (see
 *  `addRoleSlotCore`). `meetingId` is the meeting the slot was located on; a
 *  slot that is not in it is "Role not found." */
export async function removeRoleSlotCore(
	tx: Tx,
	input: { slotId: string; meetingId: string; actorMemberId: string | null },
): Promise<{ clubId: string }> {
	const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
	assertMeetingAccepts(meeting.status, "plan");
	const [slot] = await tx
		.select()
		.from(roleSlots)
		.where(
			and(eq(roleSlots.id, input.slotId), eq(roleSlots.meetingId, meeting.id)),
		)
		.for("update")
		.limit(1);
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);
	if (isSlotHeld(slot)) {
		throw new Error("Release the role before removing it.");
	}
	const shape = await loadMeetingShapeDefs(
		tx,
		meeting.clubId,
		meeting.templateId,
	);
	if (pairedRoleIds(shape).has(slot.roleDefinitionId)) {
		throw new Error("Remove speakers with the speaker controls.");
	}
	await tx.delete(roleSlots).where(eq(roleSlots.id, input.slotId));
	await logActivity(tx, {
		clubId: meeting.clubId,
		actorMemberId: input.actorMemberId,
		action: "meeting_edit",
		targetType: "meeting",
		targetId: meeting.id,
		detail: {
			change: "role_removed",
			roleDefinitionId: slot.roleDefinitionId,
		},
	});
	return { clubId: meeting.clubId };
}

/** `detail.change` values `backfillMissingRoleSlots` can log — a plain `string`
 *  param would let a typo degrade silently through `logActivity`'s untyped
 *  `detail` into `formatActivity`'s switch (`#/lib/activity-format.ts`), which
 *  falls back to "updated the meeting" for anything it doesn't recognize. */
type BackfillChangeLabel = "template_sync" | "role_enabled";

/** For each of `meetingIds`, add one open slot of each of `defs` the meeting
 *  doesn't already have any slot for. Never tops up an existing role's count
 *  toward its `defaultCount` — presence-based, not count-based (a naive
 *  count-based top-up would fight a club that intentionally removed a slot).
 *  Shared "add missing slots" walk behind both the "Update upcoming meetings
 *  to match" admin action and the role enable-toggle backfill (#368). Returns
 *  how many meetings changed and the distinct role names added.
 *
 *  `standing AND enabled` is enforced HERE rather than at the two callers, and
 *  that placement is the whole point (#801). Before, a contest role could not
 *  reach an ordinary meeting through either caller because `roleDefScope`'s
 *  template axis excluded it three layers up; now the bank holds every role and
 *  `standing` is the only thing between a promoted Chief Judge and an open slot
 *  on every upcoming meeting. One gate at the one statement that writes, not
 *  two predicates at two call sites that can drift. */
async function backfillMissingRoleSlots(
	input: {
		clubId: string;
		meetingIds: string[];
		defs: { id: string; name: string; standing: boolean; enabled: boolean }[];
		actorMemberId: string | null;
		changeLabel: BackfillChangeLabel;
	},
	conn: DbOrTx = db,
): Promise<{ meetingsChanged: number; rolesAdded: string[] }> {
	const rolesAdded = new Set<string>();
	let meetingsChanged = 0;
	const defs = input.defs.filter((d) => d.standing && d.enabled);
	if (defs.length === 0) return { meetingsChanged: 0, rolesAdded: [] };

	await conn.transaction(async (tx) => {
		// Multi-meeting backfills acquire locks in the same order, independent of query order.
		for (const meetingId of [...new Set(input.meetingIds)].sort()) {
			const meeting = await lockMeetingForSlotEdit(tx, meetingId);
			// Candidate ids came from an unlocked query. Preserve each caller's
			// eligibility rules if a conversion/reschedule/cancellation won the lock.
			if (
				meeting.clubId !== input.clubId ||
				meeting.templateId !== null ||
				meeting.scheduledAt <= new Date()
			)
				continue;
			// The enable-toggle's candidates exclude cancelled meetings
			// (`futureScheduledOrCompletedMeetingIds`), so one cancelled while this waited is
			// SKIPPED, not refused: a role toggle must not fail on a meeting that no
			// longer runs. Spelled through the policy (`meetingRefusal`) so the skip
			// follows the plan class rather than a hard-coded status.
			if (
				input.changeLabel === "role_enabled" &&
				meetingRefusal(meeting.status, "plan") === "cancelled"
			)
				continue;
			// A completed meeting is refused by both callers, loudly, with the lock
			// sentence. `template_sync` ALSO covers a cancelled meeting, on purpose:
			// its candidate query does not exclude them (see
			// `applyTemplateSyncToUpcomingMeetings`), so `plan` is overridden to
			// accept `cancelled` for that label. `slot-writers-lock.integration.test.ts`
			// pins both arms ("preserves its cancellation policy under a race").
			assertMeetingAccepts(
				meeting.status,
				"plan",
				input.changeLabel === "template_sync" ? PLAN_ACCEPTING_CANCELLED : {},
			);
			const present = await tx
				.select({ roleDefinitionId: roleSlots.roleDefinitionId })
				.from(roleSlots)
				.where(eq(roleSlots.meetingId, meetingId));
			const presentIds = new Set(present.map((s) => s.roleDefinitionId));
			const missing = defs.filter((d) => !presentIds.has(d.id));
			if (missing.length === 0) continue;

			await tx.insert(roleSlots).values(
				missing.map((d) => ({
					meetingId,
					roleDefinitionId: d.id,
					slotIndex: 0,
				})),
			);
			for (const d of missing) rolesAdded.add(d.name);
			await logActivity(tx, {
				clubId: input.clubId,
				actorMemberId: input.actorMemberId,
				action: "meeting_edit",
				targetType: "meeting",
				targetId: meetingId,
				detail: {
					change: input.changeLabel,
					roleDefinitionIds: missing.map((d) => d.id),
				},
			});
			meetingsChanged += 1;
		}
	});

	return { meetingsChanged, rolesAdded: [...rolesAdded] };
}

/** Presence-based template backfill: for every upcoming meeting (scheduledAt >
 *  now), add one open slot of each standard (`enabled`, `defaultCount >= 1`),
 *  non-paired role the meeting has zero of. Never tops up counts, never adds
 *  speakers/paired evaluators, never touches past meetings. Idempotent. Backs
 *  the roles admin page's "Update upcoming meetings to match" button. */
export async function applyTemplateSyncToUpcomingMeetings(input: {
	clubId: string;
	actorMemberId: string | null;
}) {
	// The club's STANDARD shape, which is what "update upcoming meetings to
	// match" means. `loadMeetingShapeDefs(…, null)` filters `standing`, so a
	// contest role promoted into the bank (#801) is not a candidate here — the
	// regression this button is closest to causing, since `roleDefScope`'s
	// template axis used to be the only thing holding it out.
	const defs = await loadMeetingShapeDefs(db, input.clubId, null);
	const paired = pairedRoleIds(defs);
	// `enabled` matters here (#368): without it, disabling a role (e.g.
	// Ah-Counter) and then clicking this button would re-add it to every
	// upcoming meeting — exactly the workflow the toggle exists to prevent.
	// `backfillMissingRoleSlots` re-applies both flags at the write itself.
	const standard = defs.filter(
		(d) => d.defaultCount >= 1 && d.enabled && !paired.has(d.id),
	);

	// Deliberately does NOT exclude cancelled meetings, unlike the enable-toggle
	// path below (`futureScheduledOrCompletedMeetingIds`): that's a #368 addition and
	// this pre-existing query's behavior toward cancelled meetings was out of
	// scope to change without its own dedicated test — this comment documents
	// the divergence is intentional, not an oversight.
	const upcoming = await db
		.select({ id: meetings.id })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, input.clubId),
				gt(meetings.scheduledAt, new Date()),
				// TEMPLATED meetings are not the club's standard shape. Backfilling
				// them would inject Timer/Grammarian/Ah-Counter into every future
				// contest.
				isNull(meetings.templateId),
			),
		);

	return backfillMissingRoleSlots({
		clubId: input.clubId,
		meetingIds: upcoming.map((m) => m.id),
		defs: standard,
		actorMemberId: input.actorMemberId,
		changeLabel: "template_sync",
	});
}

/** Ids of a club's meetings scheduled in the future (`scheduledAt > now`) whose
 *  status is `scheduled` or `completed`. Used by the role enable/disable toggle
 *  (#368): past meetings are the club's history and cancelled ones aren't going
 *  to run, so neither should gain or lose slots when a role's `enabled` flag
 *  flips.
 *
 *  `completed` is a candidate on purpose, though it is not a meeting the toggle
 *  may change: a meeting completed this afternoon but scheduled for this evening
 *  is still `scheduledAt > now`. Each caller refuses it for itself: enabling
 *  throws in `backfillMissingRoleSlots`, disabling skips it in
 *  `removeOpenRoleSlots`. */
async function futureScheduledOrCompletedMeetingIds(
	clubId: string,
	conn: DbOrTx = db,
): Promise<string[]> {
	const rows = await conn
		.select({ id: meetings.id })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, clubId),
				gt(meetings.scheduledAt, new Date()),
				// `scheduled` (what the `plan` class accepts) PLUS `completed` (the
				// override): see the doc above for why a completed meeting stays a
				// candidate. An allow-list (`status IN (...)`), so a cancelled meeting
				// is out, and so is a status the policy has never heard of.
				meetingRowAccepts("plan", { accept: ["completed"] }),
				// TEMPLATED meetings are not the club's standard shape. Enabling or
				// disabling a standard role must not add or remove slots on a
				// contest, whose role set comes from its template.
				isNull(meetings.templateId),
			),
		);
	return rows.map((r) => r.id);
}

/** Delete a role's OPEN, UNCLAIMED slots across `meetingIds`, atomically. A
 *  slot counts as claimed — and is never deleted — if it has an assigned
 *  member OR an assigned guest; silently un-assigning someone who volunteered
 *  is the one genuinely bad outcome a disable could cause.
 *
 *  The "unclaimed" predicate is embedded directly in the DELETE's WHERE clause
 *  rather than decided by a separate SELECT beforehand: `claimSlot` is a
 *  PUBLIC, no-session server fn (`src/server/slots.ts`), so a read-then-delete
 *  split has a window where a claim lands in between and gets destroyed anyway
 *  — exactly the outcome this function promises never happens. Postgres
 *  evaluates a DELETE's WHERE clause against each row's current (lock-waited,
 *  post-commit) state, so a concurrent claim either commits first (the row no
 *  longer matches `assignedMemberId/assignedGuestId IS NULL` and survives) or
 *  loses the row lock race entirely — there is no gap. Same idea as
 *  `claimSlot`'s own "conditional UPDATE is the race guard" and
 *  `reassignSlotCore`'s `FOR UPDATE` lock.
 *
 *  A meeting the `plan` class refuses (#1135) is skipped, in the same WHERE:
 *  disabling a role must not strip the lineup of a COMPLETED meeting. The
 *  caller's candidates exclude cancelled meetings only (a meeting completed
 *  earlier today is still `scheduledAt > now`, so it is a candidate), which is
 *  why this writer carries the class itself. A skipped meeting's slots are
 *  untouched, and only a CLAIMED slot counts as one the disable kept.
 *
 *  Returns how many of those meetings had a slot deleted, and how many kept at
 *  least one claimed slot for the role — read via a follow-up SELECT inside
 *  the SAME transaction as the delete (any row still present afterward is, by
 *  construction, claimed) so the count can't be skewed by anything that
 *  commits after this transaction does. */
async function removeOpenRoleSlots(
	meetingIds: string[],
	roleDefinitionId: string,
	clubId: string,
	actorMemberId: string | null,
): Promise<{ keptClaimedMeetings: number; meetingsChanged: number }> {
	if (meetingIds.length === 0) {
		return { keptClaimedMeetings: 0, meetingsChanged: 0 };
	}

	return db.transaction(async (tx) => {
		const deleted = await tx
			.delete(roleSlots)
			.where(
				and(
					inArray(roleSlots.meetingId, meetingIds),
					eq(roleSlots.roleDefinitionId, roleDefinitionId),
					isNull(roleSlots.assignedMemberId),
					isNull(roleSlots.assignedGuestId),
					meetingAcceptsWrite(tx, "plan", roleSlots.meetingId),
				),
			)
			.returning({ id: roleSlots.id, meetingId: roleSlots.meetingId });

		const affectedMeetings = [...new Set(deleted.map((d) => d.meetingId))];
		for (const meetingId of affectedMeetings) {
			await logActivity(tx, {
				clubId,
				actorMemberId,
				action: "meeting_edit",
				targetType: "meeting",
				targetId: meetingId,
				detail: {
					change: "role_disabled",
					roleDefinitionIds: [roleDefinitionId],
				},
			});
		}

		// The claimed slots still present for this role on these meetings. Before
		// the DELETE skipped a meeting, "anything still present" WAS "claimed";
		// now a skipped (completed) meeting keeps its unclaimed slots too, so the
		// claimed predicate is spelled out. Reading this inside the same
		// transaction keeps it consistent with the delete above.
		const remaining = await tx
			.select({ meetingId: roleSlots.meetingId })
			.from(roleSlots)
			.where(
				and(
					inArray(roleSlots.meetingId, meetingIds),
					eq(roleSlots.roleDefinitionId, roleDefinitionId),
					or(
						isNotNull(roleSlots.assignedMemberId),
						isNotNull(roleSlots.assignedGuestId),
					),
				),
			);
		const keptClaimedMeetings = new Set(remaining.map((r) => r.meetingId)).size;

		return { keptClaimedMeetings, meetingsChanged: affectedMeetings.length };
	});
}

/** Slot side effects when a role definition's `enabled` flag flips (#368):
 *  a "skeleton crew" club turning a role off shouldn't have to manually clean
 *  up every future meeting, and turning it back on shouldn't require a
 *  separate trip to "Update upcoming meetings to match".
 *
 *  - Disabling removes the role's open, unclaimed slots from future,
 *    non-cancelled meetings — never a claimed one (see `removeOpenRoleSlots`).
 *  - Enabling backfills one open slot onto every future, non-cancelled meeting
 *    that currently has none for this role — but ONLY for a non-paired role.
 *    The Speaker role and its paired Evaluator are managed exclusively by the
 *    "+ / − speaker" controls (`applyAddSpeakerSlot`/`applyRemoveSpeakerSlot`),
 *    which always add/remove them together to keep count-parity; backfilling a
 *    bare Speaker slot here with no matching Evaluator would break that
 *    invariant on every future meeting. This is a no-op for a paired role,
 *    mirroring `applyTemplateSyncToUpcomingMeetings`'s own `!paired.has(d.id)`
 *    exclusion from its "standard" backfill set. For a non-paired role, this
 *    still never tops up toward `defaultCount` (presence-based, like that same
 *    function) and is skipped entirely when `defaultCount` is 0.
 *  - Past and cancelled meetings are never touched either way.
 *
 *  Returns `keptClaimedMeetings` (upcoming meetings that still have the role
 *  assigned to someone — always 0 when enabling) and `meetingsChanged` +
 *  `rolesAdded` (0 / `[]` when disabling, or when enabling was a no-op) so the
 *  caller can build an informative toast either way. */
export async function syncSlotsForRoleEnabledChange(
	input: {
		clubId: string;
		roleDefinitionId: string;
		roleName: string;
		defaultCount: number;
		enabled: boolean;
		/** `role_definitions.standing` (#801). A NON-standing role is not part of
		 *  the club's standard meeting shape, so enabling it must backfill nothing:
		 *  `enabled` says "the club still runs this role", `standing` says "on every
		 *  ordinary meeting", and only the second is a claim about upcoming
		 *  agendas. Passed in by the caller, which has already read the row. */
		standing: boolean;
		actorMemberId: string | null;
	},
	conn: DbOrTx = db,
): Promise<{
	keptClaimedMeetings: number;
	meetingsChanged: number;
	rolesAdded: string[];
}> {
	const meetingIds = await futureScheduledOrCompletedMeetingIds(
		input.clubId,
		conn,
	);
	if (meetingIds.length === 0) {
		return { keptClaimedMeetings: 0, meetingsChanged: 0, rolesAdded: [] };
	}

	if (!input.enabled) {
		const result = await removeOpenRoleSlots(
			meetingIds,
			input.roleDefinitionId,
			input.clubId,
			input.actorMemberId,
		);
		return { ...result, rolesAdded: [] };
	}

	const defs = await loadMeetingShapeDefs(conn, input.clubId, null);
	const isPaired = pairedRoleIds(defs).has(input.roleDefinitionId);
	if (isPaired || input.defaultCount < 1) {
		return { keptClaimedMeetings: 0, meetingsChanged: 0, rolesAdded: [] };
	}

	const result = await backfillMissingRoleSlots(
		{
			clubId: input.clubId,
			meetingIds,
			defs: [
				{
					id: input.roleDefinitionId,
					name: input.roleName,
					standing: input.standing,
					enabled: true,
				},
			],
			actorMemberId: input.actorMemberId,
			changeLabel: "role_enabled",
		},
		conn,
	);
	return { keptClaimedMeetings: 0, ...result };
}

/** Highest-index unclaimed (open, unassigned) slot id for a role, or null. */
function topUnclaimed(
	slots: {
		id: string;
		slotIndex: number;
		status: string;
		assignedMemberId: string | null;
	}[],
	roleId: string,
	roleOf: (id: string) => string,
): string | null {
	const open = slots
		.filter(
			(s) =>
				roleOf(s.id) === roleId && s.status === "open" && !s.assignedMemberId,
		)
		.sort((a, b) => b.slotIndex - a.slotIndex);
	return open[0]?.id ?? null;
}

/** The release-first refusals of "− speaker". Each is raised from two places,
 *  the committed lineup read and the re-check under the pair's row locks (#840),
 *  and a race must read exactly like the case it raced, so both come from here. */
export const SPEAKER_CLAIMED_MESSAGE =
	"Release a speaker before removing a slot.";
export const evaluatorClaimedMessage = (speakerSlotIndex: number) =>
	`Release the evaluator for Speaker ${speakerSlotIndex + 1} before removing that speaker.`;
export const EVALUATOR_RACE_CLAIMED_MESSAGE =
	"That evaluator slot was just claimed. Try removing the speaker again.";

/** True for every refusal `applyRemoveSpeakerSlot` raises because the pair it
 *  would take is held. A caller that must tell "held" from a real failure uses
 *  this rather than comparing a message built from a stored slot index. */
export function isSpeakerRemovalHeldRefusal(message: string): boolean {
	return (
		message === SPEAKER_CLAIMED_MESSAGE ||
		message === EVALUATOR_RACE_CLAIMED_MESSAGE ||
		/^Release the evaluator for Speaker \d+ before removing that speaker\.$/.test(
			message,
		)
	);
}

/** Remove one unclaimed Speaker slot together with the evaluator paired to THAT
 *  speaker (#512). */
export async function applyRemoveSpeakerSlot(
	input: {
		meetingId: string;
		actorMemberId: string | null;
	},
	conn?: Tx,
) {
	// Read under the meeting lock, like the add path: which slot is "the top
	// unclaimed one" and which evaluator is paired to it are DECISIONS, and a
	// concurrent add or reorder moves both answers. WHICH ROLES those questions
	// are about is a decision too — `clubRoles` resolves it from `templateId`, a
	// column on the very row locked below — so it is inside as well.
	const run = async (tx: Tx) => {
		const meeting = await lockMeetingForSlotEdit(tx, input.meetingId);
		assertMeetingAccepts(meeting.status, "plan");
		const { speakerRoleId, evaluatorRoleId } = await clubRoles(
			tx,
			meeting.clubId,
			meeting.templateId,
		);
		const slots = await tx
			.select({
				id: roleSlots.id,
				roleDefinitionId: roleSlots.roleDefinitionId,
				slotIndex: roleSlots.slotIndex,
				status: roleSlots.status,
				assignedMemberId: roleSlots.assignedMemberId,
				assignedGuestId: roleSlots.assignedGuestId,
				evaluatesSlotId: roleSlots.evaluatesSlotId,
			})
			.from(roleSlots)
			.where(eq(roleSlots.meetingId, input.meetingId));
		const roleOf = (id: string) =>
			slots.find((s) => s.id === id)?.roleDefinitionId ?? "";

		const speakerId = topUnclaimed(slots, speakerRoleId, roleOf);
		if (!speakerId) throw new Error(SPEAKER_CLAIMED_MESSAGE);

		/**
		 * Remove the evaluator paired to THIS speaker, not the highest unclaimed one.
		 *
		 * Picking each role's top unclaimed slot independently looks equivalent and
		 * is not: the two picks diverge the moment a claimed speaker and a claimed
		 * evaluator sit at different positions. Proven case — Speaker 1 claimed,
		 * Evaluator 2 claimed:
		 *
		 *   before  Sp1 claimed · Sp2 open · Ev1 open→Sp1 · Ev2 claimed→Sp2
		 *   after   Sp2 and Ev1 deleted — so the removed speaker's OWN evaluator
		 *           (Ev2) survived pointing at nothing (the FK is ON DELETE SET
		 *           NULL), while an evaluator whose speaker is still present was
		 *           destroyed instead.
		 *
		 * The link only became available with #512; before it there was no way to
		 * know which evaluator belonged to which speaker, which is why the original
		 * picked by index.
		 */
		const claimed = (s: {
			status: string;
			assignedMemberId: string | null;
			assignedGuestId: string | null;
		}) => s.status !== "open" || !!s.assignedMemberId || !!s.assignedGuestId;

		const pairedEvaluator = evaluatorRoleId
			? slots.find(
					(s) =>
						s.roleDefinitionId === evaluatorRoleId &&
						s.evaluatesSlotId === speakerId,
				)
			: undefined;

		let evaluatorId: string | null;
		if (pairedEvaluator) {
			// Never destroy an assignment — the same stance as "Release the role
			// before removing it" and "Release a speaker before removing a slot".
			// Someone claimed this evaluator slot to evaluate THAT speaker; deleting
			// the speaker under them would leave them evaluating nobody, and they
			// would not find out until the agenda printed.
			if (claimed(pairedEvaluator)) {
				const speaker = slots.find((s) => s.id === speakerId);
				throw new Error(evaluatorClaimedMessage(speaker?.slotIndex ?? 0));
			}
			evaluatorId = pairedEvaluator.id;
		} else {
			// No recorded pairing: a meeting created before #512 and not backfilled,
			// or a club whose evaluator count never matched its speaker count. Fall
			// back to the historical behaviour rather than removing nothing.
			evaluatorId = evaluatorRoleId
				? topUnclaimed(slots, evaluatorRoleId, roleOf)
				: null;
		}

		// RE-CHECK THE PAIR UNDER ITS OWN ROW LOCKS (#840). The meeting lock above
		// excludes other lineup editors, but NOT claim writers: `claimSlotCore`
		// and its siblings flip a slot with a conditional UPDATE and never touch
		// the meeting row except through the attendance FK's KEY SHARE, which NO
		// KEY UPDATE admits by design. So the lineup read above can be stale by the
		// time the deletes run, and an id-only DELETE that waits on a claim's row
		// lock re-matches its `id =` predicate after that claim commits and removes
		// the newly claimed slot.
		//
		// Only the two CHOSEN rows are locked, not the whole lineup, and in id
		// order. Against claim, release, reassign, guest assignment and
		// `assign_roles` (meeting first, then slots by id) this lock is cycle-free:
		// each of those holds at most one slot, or takes the meeting before its
		// slots. A speech relink (`attachSpeechToOpenSlot` in `speeches-logic.ts`)
		// takes its source and target slots in id order too (#1641), so a caller
		// that locks a whole lineup in id order, as `edit_speaker_slots` does, is
		// cycle-free against a single relink. Two concurrent relinks of ONE
		// speech are not covered (see the note in `attachSpeechToOpenSlot`).
		//
		// NOT cycle-free overall. `realignEvaluatorPairs` below runs after the
		// deletes and updates the surviving speakers and evaluators in POSITION
		// order, not id order. A relink of a speech already on claimed speaker O
		// to chosen speaker T, when O's id is below T's, locks O and waits on T
		// while this holds T (a relink takes its slots in id order since #1641, so
		// with O's id above T's it waits on T holding no slot); when O sits after
		// T in POSITION, the realign renumbers O and waits on the relink, and
		// Postgres aborts one side as a deadlock. Inside `edit_speaker_slots` the
		// whole lineup is locked first, so the realign there never waits; this is
		// reachable from the other callers only. That
		// cycle predates #840 (the old id-only DELETE held T just the same), needs
		// a relink onto the very slot being removed, and is left for the realign.
		//
		// A claim that landed in the window is refused with the same release-first
		// messages as one that landed before, and the throw rolls back the whole
		// transaction, so neither slot is deleted, nothing is renumbered, and no
		// `speaker_removed` row is written.
		const pairIds = evaluatorId ? [speakerId, evaluatorId] : [speakerId];
		const current = await tx
			.select({
				id: roleSlots.id,
				status: roleSlots.status,
				assignedMemberId: roleSlots.assignedMemberId,
				assignedGuestId: roleSlots.assignedGuestId,
			})
			.from(roleSlots)
			.where(
				and(
					eq(roleSlots.meetingId, input.meetingId),
					inArray(roleSlots.id, pairIds),
				),
			)
			.orderBy(roleSlots.id)
			.for("update");
		const lockedSpeaker = current.find((s) => s.id === speakerId);
		if (!lockedSpeaker || claimed(lockedSpeaker))
			throw new Error(SPEAKER_CLAIMED_MESSAGE);
		const lockedEvaluator = evaluatorId
			? current.find((s) => s.id === evaluatorId)
			: undefined;
		if (evaluatorId && (!lockedEvaluator || claimed(lockedEvaluator))) {
			// The recorded pair gets the message a pre-read claim would have got.
			// The legacy fallback chose "any open evaluator", so what the member
			// needs to hear is that it was taken, and that a retry chooses again.
			const speaker = slots.find((s) => s.id === speakerId);
			throw new Error(
				pairedEvaluator
					? evaluatorClaimedMessage(speaker?.slotIndex ?? 0)
					: EVALUATOR_RACE_CLAIMED_MESSAGE,
			);
		}

		await tx.delete(roleSlots).where(eq(roleSlots.id, speakerId));
		if (evaluatorId) {
			await tx.delete(roleSlots).where(eq(roleSlots.id, evaluatorId));
		}
		// Positional pairing: compact both roles' numbering (a mid-list evaluator
		// deletion otherwise leaves "Evaluator 1, Evaluator 3") and re-point the
		// surviving links so Evaluator N evaluates Speaker N.
		await realignEvaluatorPairs(
			tx,
			input.meetingId,
			speakerRoleId,
			evaluatorRoleId,
		);
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: input.meetingId,
			detail: { change: "speaker_removed" },
		});
		return { clubId: meeting.clubId };
	};
	return conn ? run(conn) : db.transaction(run);
}

/**
 * Positional pairing (Evaluator N ↔ Speaker N): renumber both paired roles'
 * slots densely (0..n-1, by current order) and point evaluator i at speaker i
 * (surplus evaluators at nothing). Runs inside every mutation that changes
 * either role's order or membership — add, remove, and both moves — so the
 * stored `evaluates_slot_id` never disagrees with the numbers on the cards.
 * A meeting left crossed by the old sticky-follows-the-person pairing heals on
 * its next edit; untouched meetings (past ones included) keep their history.
 *
 * NOTE THAT IT NEVER READS `evaluates_slot_id` — it OVERWRITES it, positionally,
 * from the two roles' sorted slot arrays. So the stored pointer is an output of
 * this function, not an input, and anything that changes either array's
 * MEMBERSHIP changes the pairing on the next edit even though it wrote no
 * pointer itself. Migration 0083's fold is exactly that: it moves slots between
 * role definitions, so it orders the arriving ones LAST precisely so the
 * positions this function derives are the ones it derived before.
 *
 * EXPORTED for that gate (`role-identity-fold.integration.test.ts`). It takes a
 * `DbOrTx`, so a test can drive the real re-derivation inside its own
 * transaction — which `applyAddSpeakerSlot` cannot do, since it opens a
 * transaction of its own on another pooled connection and could not see an
 * uncommitted fold.
 */
export async function realignEvaluatorPairs(
	tx: DbOrTx,
	meetingId: string,
	speakerRoleId: string,
	evaluatorRoleId: string | null,
) {
	// One def can satisfy BOTH picks — `isSpeakerRole: true` with
	// `category: "evaluator"` is a settable combination on any club role, and the
	// two heuristics in `pickSpeakerAndEvaluatorRoles` are independent. Treated as
	// a real pair it read one lineup as both sides and pointed every slot at
	// ITSELF, which every reader renders as "Speaker 2, evaluated by Speaker 2".
	// A role cannot evaluate itself, so there is no pair to maintain.
	const pairedEvaluatorRoleId =
		evaluatorRoleId === speakerRoleId ? null : evaluatorRoleId;
	const roleIds = pairedEvaluatorRoleId
		? [speakerRoleId, pairedEvaluatorRoleId]
		: [speakerRoleId];
	const rows = await tx
		.select({
			id: roleSlots.id,
			roleDefinitionId: roleSlots.roleDefinitionId,
			slotIndex: roleSlots.slotIndex,
			evaluatesSlotId: roleSlots.evaluatesSlotId,
		})
		.from(roleSlots)
		.where(
			and(
				eq(roleSlots.meetingId, meetingId),
				inArray(roleSlots.roleDefinitionId, roleIds),
			),
		);
	// Stable ordering also heals duplicate indices left by older unlocked writers.
	const ofRole = (roleId: string) =>
		rows
			.filter((r) => r.roleDefinitionId === roleId)
			.sort((a, b) => a.slotIndex - b.slotIndex || a.id.localeCompare(b.id));
	const speakers = ofRole(speakerRoleId);
	for (const [i, s] of speakers.entries()) {
		if (s.slotIndex !== i) {
			await tx
				.update(roleSlots)
				.set({ slotIndex: i })
				.where(eq(roleSlots.id, s.id));
		}
	}
	if (!pairedEvaluatorRoleId) return;
	for (const [i, e] of ofRole(pairedEvaluatorRoleId).entries()) {
		const target = speakers[i]?.id ?? null;
		if (e.slotIndex === i && e.evaluatesSlotId === target) continue;
		await tx
			.update(roleSlots)
			.set({ slotIndex: i, evaluatesSlotId: target })
			.where(eq(roleSlots.id, e.id));
	}
}

/** Shared body of the two reorder fns: swap `slotId` with its neighbor within
 *  its own role (up = lower index), then realign the positional pairing. */
async function applyMoveSlot(
	input: {
		slotId: string;
		direction: "up" | "down";
		actorMemberId: string | null;
	},
	kind: "speaker" | "evaluator",
	conn?: Tx,
) {
	const [located] = await (conn ?? db)
		.select({ meetingId: roleSlots.meetingId })
		.from(roleSlots)
		.where(eq(roleSlots.id, input.slotId))
		.limit(1);
	const notFound =
		kind === "speaker"
			? "Speaker slot not found."
			: "Evaluator slot not found.";
	if (!located) throw new Error(notFound);

	const run = async (tx: Tx) => {
		const meeting = await lockMeetingForSlotEdit(tx, located.meetingId);
		assertMeetingAccepts(meeting.status, "plan");
		// A conversion can repoint a slot to a different bank role while we wait.
		const [target] = await tx
			.select({
				id: roleSlots.id,
				meetingId: roleSlots.meetingId,
				roleDefinitionId: roleSlots.roleDefinitionId,
				isSpeakerRole: roleDefinitions.isSpeakerRole,
			})
			.from(roleSlots)
			.innerJoin(
				roleDefinitions,
				eq(roleDefinitions.id, roleSlots.roleDefinitionId),
			)
			.where(
				and(
					eq(roleSlots.id, input.slotId),
					eq(roleSlots.meetingId, meeting.id),
				),
			)
			.limit(1);
		if (!target) throw new Error(notFound);
		// Resolved from the LOCKED row: `templateId` names the meeting's shape, and
		// the shape is what says which role is the paired evaluator — the fact both
		// the `kind` check below and the pairing realign at the end turn on. A
		// conversion committing between an unlocked read and those decisions points
		// them at the other shape's lineup.
		const { speakerRoleId, evaluatorRoleId } = await clubRoles(
			tx,
			meeting.clubId,
			meeting.templateId,
		);
		// The slot must actually BE of the kind this endpoint reorders. Both public
		// server fns take a bare `slotId`, so without this the caller's CHOICE of
		// endpoint decided the activity label while the swap ran on whatever role the
		// slot happened to hold — `moveEvaluatorSlot(<a speaker slot>)` reordered
		// speakers and wrote "reordered evaluators" into the feed.
		//
		// The two arms are deliberately ASYMMETRIC, because they mirror what the
		// agenda actually renders arrows on. Speaker arrows appear on every
		// `isSpeakerRole` card, and `isSpeakerRole` is a free checkbox on any
		// club-invented role — a second contestant lineup, a "Debater" — so narrowing
		// this arm to the one PICKED speaker role would have made the arrows on those
		// cards start erroring, a capability regression for a shape that worked
		// before. Evaluator arrows render only for the paired evaluator role (the
		// General Evaluator gets none), so that arm stays exact.
		const kindOk =
			kind === "speaker"
				? target.isSpeakerRole
				: evaluatorRoleId !== null &&
					target.roleDefinitionId === evaluatorRoleId;
		if (!kindOk) {
			throw new Error(
				kind === "speaker"
					? "That slot is not a speaker slot."
					: "That slot is not an evaluator slot.",
			);
		}
		// Only the PICKED pair carries positional links, so reordering some other
		// speaker-flagged lineup must not re-point them.
		const movedThePairedLineup =
			target.roleDefinitionId === speakerRoleId ||
			target.roleDefinitionId === evaluatorRoleId;

		// The lineup is read INSIDE the lock: "which slot sits next to this one"
		// is the decision this function exists to make, and a concurrent add or
		// reorder changes the answer. Read outside, two officers acting at once
		// could each swap against a stale neighbour and commit an order neither
		// of them saw.
		const siblings = await tx
			.select({ id: roleSlots.id, slotIndex: roleSlots.slotIndex })
			.from(roleSlots)
			.where(
				and(
					eq(roleSlots.meetingId, target.meetingId),
					eq(roleSlots.roleDefinitionId, target.roleDefinitionId),
				),
			);
		const ordered = siblings.sort(
			(a, b) => a.slotIndex - b.slotIndex || a.id.localeCompare(b.id),
		);
		const pos = ordered.findIndex((s) => s.id === target.id);
		// Kind-specific, like the not-found throw above: the slot was deleted while
		// this call waited for the meeting lock.
		if (pos === -1) {
			throw new Error(
				kind === "speaker"
					? "Speaker slot not found."
					: "Evaluator slot not found.",
			);
		}
		const self = ordered[pos];
		const neighbor =
			input.direction === "up" ? ordered[pos - 1] : ordered[pos + 1];
		if (!neighbor) throw new Error("No slot to swap with.");
		// The two rows are written in id order, the order an End releases a
		// member's slots in (`applySetMemberStatus`), so the two cannot wait on each
		// other when one member holds both (#1327).
		const swaps = [
			{ id: self.id, slotIndex: neighbor.slotIndex },
			{ id: neighbor.id, slotIndex: self.slotIndex },
		].sort((a, b) => a.id.localeCompare(b.id));
		for (const w of swaps) {
			await tx
				.update(roleSlots)
				.set({ slotIndex: w.slotIndex })
				.where(eq(roleSlots.id, w.id));
		}
		if (movedThePairedLineup) {
			await realignEvaluatorPairs(
				tx,
				target.meetingId,
				speakerRoleId,
				evaluatorRoleId,
			);
		}
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: input.actorMemberId,
			action: "meeting_edit",
			targetType: "meeting",
			targetId: target.meetingId,
			detail: {
				change:
					kind === "speaker" ? "speaker_reordered" : "evaluator_reordered",
			},
		});
		return { clubId: meeting.clubId };
	};
	return conn ? run(conn) : db.transaction(run);
}

/** Swap a speaker slot's position with its neighbor (up = lower index), then
 *  re-point the evaluator links positionally — the evaluator LINEUP stays put,
 *  so Evaluator 1 always evaluates whoever now speaks first. */
export async function applyMoveSpeakerSlot(
	input: {
		slotId: string;
		direction: "up" | "down";
		actorMemberId: string | null;
	},
	conn?: Tx,
) {
	return applyMoveSlot(input, "speaker", conn);
}

/** Swap an evaluator slot's position with its neighbor (up = lower index),
 *  then re-point the links positionally (Evaluator N ↔ Speaker N). */
export async function applyMoveEvaluatorSlot(
	input: {
		slotId: string;
		direction: "up" | "down";
		actorMemberId: string | null;
	},
	conn?: Tx,
) {
	return applyMoveSlot(input, "evaluator", conn);
}

// ---------------------------------------------------------------------------
// Speeches — first-class, Person-owned content (ADR-0009 / #79). A speaker slot
// references a speech via `role_slots.speech_id`; these helpers create/edit/
// unlink that pointer without ever destroying the speech itself.
// ---------------------------------------------------------------------------

// Field names mirror the legacy speaker-details form input, so existing callers
// pass the same shape; `speechTitle` maps to `speeches.title`.
export type SpeechInput = {
	speechTitle?: string;
	introduction?: string;
	pathwayPath?: string;
	projectName?: string;
	projectLevel?: string;
	/** A real catalog project (#418). Null clears the link back to free text. */
	projectId?: string | null;
	minMinutes?: number;
	maxMinutes?: number;
	presentationUrl?: string;
};

export type SpeechContent = {
	title: string;
	introduction: string | null;
	pathwayPath: string | null;
	projectName: string | null;
	projectLevel: string | null;
	projectId: string | null;
	minMinutes: number | null;
	maxMinutes: number | null;
	presentationUrl: string | null;
};

/**
 * Normalize raw speech form input to persistable content plus a `hasContent`
 * flag. `hasContent` is false for a pure-TBA / empty input (blank or "TBA" title
 * and no other field set) — the caller then leaves the slot's `speech_id` NULL
 * instead of creating a blank speech (mirrors the migration's empty-placeholder
 * rule and keeps "TBA" a derived, unstored state).
 *
 * A Min/Max window on its own is NOT content (#1674): the claim sheet always
 * sends its 5-7 default, and a bare claim must stay TBA.
 *
 * Stays PURE. A picked `projectId` also has to overwrite the free-text triple
 * from the catalog, but that needs a query, so it happens in the callers via
 * `applyProjectDisplay` rather than turning this into an async function every
 * existing test would have to await.
 */
export function normalizeSpeech(input?: SpeechInput): {
	content: SpeechContent;
	hasContent: boolean;
} {
	const title = input?.speechTitle?.trim() ?? "";
	const introduction = input?.introduction?.trim() || null;
	const pathwayPath = input?.pathwayPath?.trim() || null;
	const projectName = input?.projectName?.trim() || null;
	const projectLevel = input?.projectLevel?.trim() || null;
	const projectId = input?.projectId?.trim() || null;
	const minMinutes = input?.minMinutes ?? null;
	const maxMinutes = input?.maxMinutes ?? null;
	const presentationUrl = normalizePresentationUrl(input?.presentationUrl);
	const hasOtherContent =
		introduction !== null ||
		pathwayPath !== null ||
		projectName !== null ||
		projectLevel !== null ||
		projectId !== null ||
		presentationUrl !== null;
	const hasRealTitle = isRealSpeechTitle(title);
	return {
		content: {
			title: title.length > 0 ? title : TBA_SPEECH_TITLE,
			introduction,
			pathwayPath,
			projectName,
			projectLevel,
			projectId,
			minMinutes,
			maxMinutes,
			presentationUrl,
		},
		hasContent: hasRealTitle || hasOtherContent,
	};
}

/**
 * Overwrite the free-text triple from the catalog when a real project was
 * picked (#418).
 *
 * The whole display layer — agenda, print layouts, the projected deck, the run
 * sheet, reporting — reads `pathway_path` / `project_name` / `project_level`,
 * which the schema documents as the fallback display "until project_id coverage
 * is high". Deriving them server-side means every one of those surfaces keeps
 * working with no change, and the fallback text can never drift from the linked
 * project. A speech with no picked project is left exactly as typed.
 */
export async function applyProjectDisplay(
	conn: DbOrTx,
	content: SpeechContent,
): Promise<SpeechContent> {
	if (!content.projectId) return content;
	// Through `conn`, never the pool (#1005): both callers run inside the
	// claim / speech-edit transaction, which already holds a pool connection.
	const display = await resolveProjectDisplay(content.projectId, conn);
	// A picked project with NO typed window gets the project's own (#1674). Only
	// when BOTH ends are null: a typed pair, or a lone typed end, is never touched.
	const window =
		content.minMinutes === null && content.maxMinutes === null
			? speechWindowForProject(display.projectName)
			: null;
	return {
		...content,
		...display,
		...(window ? { minMinutes: window.min, maxMinutes: window.max } : {}),
	};
}

/** Who owns a new speech (#1518): the slot holder's Person, or the guest. */
export type SpeechOwner = { personId: string } | { guestId: string };

/** Picks just the owner out of args that carry one, for passing it on. */
function ownerOf(args: SpeechOwner): SpeechOwner {
	return "guestId" in args
		? { guestId: args.guestId }
		: { personId: args.personId };
}

/**
 * The owner of a speaker slot's speech: the member's Person, else the guest
 * holding it, else null (an empty slot has nobody to own one).
 */
export function speechOwnerOf(slot: {
	assignedMemberId: string | null;
	personId: string | null;
	assignedGuestId: string | null;
}): SpeechOwner | null {
	if (slot.assignedMemberId && slot.personId) {
		return { personId: slot.personId };
	}
	if (slot.assignedGuestId) return { guestId: slot.assignedGuestId };
	return null;
}

/** The speech owner of a slot whose speech details are being saved, or the
 *  refusal the edit sheet shows. A speech has exactly one owner (#1046): the
 *  member's Person, or the guest holding the slot (#1518). */
export function speakerDetailsOwnerOrThrow(slot: {
	isSpeakerRole: boolean;
	assignedMemberId: string | null;
	personId: string | null;
	assignedGuestId: string | null;
}): SpeechOwner {
	if (!slot.isSpeakerRole) {
		throw new Error("Only speaker roles have speech details.");
	}
	const owner = speechOwnerOf(slot);
	if (!owner) {
		throw new Error("Assign a member before adding speech details.");
	}
	return owner;
}

/**
 * The slot `updateSpeakerDetails` writes against, read inside its transaction
 * (#1529): the meeting's slot-edit lock FIRST, then the slot `FOR UPDATE OF
 * role_slots`, so a concurrent reassign, release, guest convert/link or cancel
 * serializes against the save. The owner, the speaker-role check, the
 * empty-slot refusal and the meeting status all come from here, never from the
 * handler's unlocked read. The pattern `applySpeechLogEdit` follows.
 *
 * Lives here, not in `slots.ts`: that module is imported by client routes, and
 * a db-touching helper there (even a `typeof db` type) put `pg` in the browser
 * bundle and crashed production (#1550).
 */
export async function lockSpeakerSlotForDetails(
	tx: Tx,
	args: { meetingId: string; slotId: string },
) {
	const meeting = await lockMeetingForSlotEdit(tx, args.meetingId);
	const [slot] = await tx
		.select({
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			clubId: meetings.clubId,
			meetingId: roleSlots.meetingId,
			speechId: roleSlots.speechId,
			assignedMemberId: roleSlots.assignedMemberId,
			assignedGuestId: roleSlots.assignedGuestId,
			personId: members.personId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.leftJoin(members, eq(members.id, roleSlots.assignedMemberId))
		.where(
			and(eq(roleSlots.id, args.slotId), eq(roleSlots.meetingId, meeting.id)),
		)
		.for("update", { of: roleSlots })
		.limit(1);
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);
	return { meetingStatus: meeting.status, ...slot };
}

/**
 * Take the locks a connector save needs BEFORE it reads the speech it will
 * merge omitted fields from (#1571): the meeting's slot-edit lock, then every
 * speaker slot on the meeting FOR UPDATE, in id order. Every speaker slot, not
 * only the ones the caller holds now: a slot released and reclaimed between
 * this lock and the read would otherwise be written unlocked. The app's
 * `updateSpeakerDetails` takes the same two in the same order (meeting, then
 * slot), so the two paths cannot deadlock, and a save that committed first is
 * visible to the read that follows.
 */
export async function lockMeetingSpeakerSlots(
	tx: Tx,
	args: { meetingId: string },
): Promise<void> {
	await lockMeetingForSlotEdit(tx, args.meetingId);
	await tx
		.select({ id: roleSlots.id })
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				eq(roleSlots.meetingId, args.meetingId),
				eq(roleDefinitions.isSpeakerRole, true),
			),
		)
		.orderBy(roleSlots.id)
		.for("update", { of: roleSlots });
}

/**
 * Attach a new Speech to a freshly-claimed speaker slot and point
 * the slot at it. Pure-TBA / empty input creates nothing (slot stays TBA,
 * `speech_id` NULL). Returns the new speech id, or null when nothing was created.
 * Assumes the slot has no speech yet (a just-claimed slot).
 */
export async function attachSpeechToSlot(
	conn: DbOrTx,
	args: { slotId: string; input?: SpeechInput } & SpeechOwner,
): Promise<string | null> {
	const { content, hasContent } = normalizeSpeech(args.input);
	if (!hasContent) return null;
	const values = await applyProjectDisplay(conn, content);
	const [row] = await conn
		.insert(speeches)
		.values({
			// Exactly one owner (#1046): a guest's speech has `person_id` NULL.
			...("guestId" in args
				? { personId: null, guestId: args.guestId }
				: { personId: args.personId, guestId: null }),
			...values,
		})
		.returning({ id: speeches.id });
	if (!row) throw new Error("Failed to create speech.");
	await conn
		.update(roleSlots)
		.set({ speechId: row.id })
		.where(eq(roleSlots.id, args.slotId));
	return row.id;
}

/**
 * Unlink a slot's speech (set `speech_id` NULL). The speech row is NOT deleted —
 * it persists Person-owned and unscheduled (ADR-0009 pointer lifecycle). Safe to
 * call when the slot has no speech.
 */
export async function unlinkSlotSpeech(
	conn: DbOrTx,
	slotId: string,
): Promise<void> {
	await conn
		.update(roleSlots)
		.set({ speechId: null })
		.where(eq(roleSlots.id, slotId));
}

/**
 * Apply the reassign pointer rule (ADR-0009): when a speaker slot moves to a
 * *different* Person, unlink the speech (it persists Person-owned and
 * unscheduled); moving within the same Person keeps the speech attached. Returns
 * whether the speech was unlinked. Call after repointing the slot's assignee.
 */
export async function reassignSlotSpeech(
	conn: DbOrTx,
	args: {
		slotId: string;
		fromPersonId: string | null;
		toPersonId: string | null;
	},
): Promise<boolean> {
	if (args.fromPersonId === args.toPersonId) return false;
	await unlinkSlotSpeech(conn, args.slotId);
	return true;
}

/**
 * Self-claiming a role is the strongest "I'm coming" statement, so it records
 * the claimant as `coming` for that meeting — spec 2026-07-13. Admin
 * assignments (actor ≠ member, or no actor) must NOT speak for the member, so
 * they no-op; the early return is the whole self-only rule.
 *
 * This used to DELETE the claimant's row in the old, now-dropped availability
 * table, which threw the information away — "no answer" and "coming" were the
 * same absent row. The three-rung ladder can hold the answer, so it does, and
 * PR 2's planned-attendance panel renders it (D6, 2026-08-11).
 *
 * Writes only when the answer actually CHANGES, which is what #211 was really
 * about: claiming is the most common write in this product, and a member taking
 * three roles in one meeting must not put three identical "said they're coming"
 * rows in the feed. `demoteFrom` carries that rule INTO the upsert rather than
 * reading first: a preceding SELECT lost the race it existed to win, since two
 * concurrent claims in separate transactions both read "not coming yet" under
 * READ COMMITTED and both logged. One statement, so the row lock decides.
 *
 * The rule stays here rather than in `setPlanStatus` — re-affirming "coming"
 * through an explicit writer is a real user action worth logging; it is only the
 * IMPLICIT answer inside a claim that is noise.
 */
export async function markComingOnSelfClaim(
	tx: DbOrTx,
	args: {
		memberId: string;
		actorMemberId: string | null;
		meetingId: string;
		clubId: string;
		/** How the actor was established (#763). An ASSERTED claimer may not
		 *  supersede a decline: `claimSlotCore` refuses that case up front, and
		 *  this floor keeps the PLAN row if a decline lands between that read
		 *  and this write (the slot itself is not protected by it). */
		proof?: WriteProof;
	},
): Promise<void> {
	if (args.actorMemberId === null || args.memberId !== args.actorMemberId)
		return;
	await setPlanStatus(tx, {
		memberId: args.memberId,
		meetingId: args.meetingId,
		clubId: args.clubId,
		status: "coming",
		actorMemberId: args.memberId,
		// Every rung EXCEPT `coming` — so an existing `coming` row is left alone
		// and logs nothing, while a decline or an officer's ask is correctly
		// superseded by the strongest statement the member can make. Only the ask
		// for an asserted caller (ADR-0026: a decline is not a blank).
		demoteFrom:
			args.proof === "asserted"
				? ASK_ONLY_PLAN_FLOOR
				: HOLDER_CONFIRM_PLAN_FLOOR,
		...(args.proof ? { proof: args.proof } : {}),
		...(args.proof === "connector" ? { via: "connector" as const } : {}),
	});
}

/**
 * WHICH arm admitted a confirm (#661). Persisted as
 * `activity_log.detail.grantedVia`, for the reason CLAUDE.md's actor-provenance
 * rule gives about the TMOD ladder: an officer's vouch and the member's own
 * answer are otherwise indistinguishable in the feed, and "confirmed" is the one
 * word whose meaning differs entirely between them.
 */
export type ConfirmSlotVia = "officer" | "self";

/** The public arm's rejection. Exported so a test matches the string the code
 *  raises rather than a copy of it that can drift. */
export const NOT_THE_SLOT_HOLDER_MESSAGE =
	"Only the member who holds this role can confirm it.";

/** Raised when the officer arm is taken with no session at all.
 *
 *  An ALIAS, not a copy (#761). This string and `requireUser`'s were already
 *  identical by hand; the client now matches it through
 *  `isSignInRequiredError` to decide whether a refusal toast offers a "Sign in"
 *  action, so a divergence here would silently downgrade that toast to a plain
 *  one with nothing failing. Kept exported under this name because
 *  `slots-confirm.integration.test.ts` and its callers read it. */
export const CONFIRM_NEEDS_SIGN_IN_MESSAGE = SIGN_IN_REQUIRED_MESSAGE;

/** `confirmSlotCore`'s three "the slot moved under you" refusals, exported so
 *  `confirmHeldClaimedSlots` can tell a lost race — which it skips — from a
 *  gate, which it must not swallow (#908). Matched by exact string, so a
 *  reworded message cannot silently turn a race into a thrown error or, worse,
 *  a gate into a skip. */
export const SLOT_NOT_FOUND_MESSAGE = "Role not found.";

/** The holder arm's default plan floor: every rung except `coming`. */
export const HOLDER_CONFIRM_PLAN_FLOOR: readonly AttendancePlanStatus[] = [
	"reached_out",
	"not_coming",
];
/** The floor for a caller that already recorded the answer itself (#908): only
 *  the officer's ASK may still be written over, never a decline. */
export const ASK_ONLY_PLAN_FLOOR: readonly AttendancePlanStatus[] = [
	"reached_out",
];
export const ONLY_CLAIMED_CONFIRMABLE_MESSAGE =
	"Only a claimed role can be confirmed.";
export const SLOT_NO_LONGER_CLAIMED_MESSAGE =
	"Slot was no longer claimed — it may have been released or reassigned concurrently.";

/**
 * Confirm a claimed slot, from either of two arms (#661).
 *
 * Until #661 "confirmed" meant *an officer vouched for this person*, because
 * `confirmSlot` was `requireUser()` + `requireClubRole(admin)` and there was no
 * member-facing confirm anywhere in the product. The holder arm is what makes it
 * able to mean *the person said yes* — and only then is it honest for the
 * attendance rail to draft "just confirming you're our Toastmaster".
 *
 * Which arm runs is decided by ONE thing: whether the caller asserted a
 * `selfMemberId`. Not by whether a session happens to exist, and not by trying
 * the officer arm first and falling back — an assertion that does not hold is a
 * failed assertion, and silently re-admitting that caller as an officer would
 * both mask a mistyped member id and record the wrong `grantedVia` for it.
 *
 *  - **self** — `selfMemberId` must equal `role_slots.assigned_member_id`. Since
 *    #763 it is FILL-BLANK (ADR-0026): anyone naming the holder may confirm
 *    over no answer, `coming` or an officer's ask, but only the holder's OWN
 *    session ({@link sessionIsHolder}, or a caller-resolved `proof`) may confirm
 *    over their `not_coming`. The actor credited is the assignee VERIFIED
 *    against that row, which is the `resolveMeetingAgendaAuthz` TMOD precedent
 *    ("verified against the slot above, so it is safe to credit") — crediting
 *    the resolved caller instead would file "Alice says Bob is coming" under a
 *    `grantedVia: "self"` row and contradict it. `detail.proof` records which
 *    kind of caller it was.
 *  - **officer** — unchanged from before #661, including its messages: a session
 *    plus `requireClubRole(admin)`. Writes NO plan row, deliberately: nobody
 *    answered, so `buildPlanPanel` should keep inferring `Coming · assumed` from
 *    the confirmed slot rather than claiming an answer exists.
 *
 * Lives here rather than in the `slots.ts` handler for the reason
 * CODING_STANDARDS.md gives for the other session-less writes: a handler body is
 * unreachable from vitest, so a gate that lives in one is covered by a source
 * grep and nothing else. Everything below — including the archive gate — is
 * executed by `slots-confirm.integration.test.ts`.
 */
export async function confirmSlotCore(args: {
	slotId: string;
	/** The signed-in user's id, or null. Only the officer arm reads it. */
	sessionUserId: string | null;
	/** Self-asserted holder id (the public arm), or null for the officer arm. */
	selfMemberId: string | null;
	/** HOW the caller's identity was established, when the caller resolved it
	 *  (#908) — `setPlannedAttendance`'s `resolveActor`. Absent on the direct
	 *  `confirmSlot` path, where the holder arm derives it here from
	 *  `sessionUserId` (see {@link sessionIsHolder}). Either way it is the ONE
	 *  value the holder arm's fill-blank gate keys on (#763), and it is recorded
	 *  as `detail.proof` on both activity rows. */
	proof?: WriteProof;
	/** The holder arm's plan-write floor for a SESSION-proven holder. Defaults
	 *  to {@link HOLDER_CONFIRM_PLAN_FLOOR}. A caller that has ALREADY recorded
	 *  the member's answer passes {@link ASK_ONLY_PLAN_FLOOR}, so a decline that
	 *  landed since cannot be overwritten by the confirm. An asserted holder is
	 *  floored at {@link ASK_ONLY_PLAN_FLOOR} whatever this says (#763). */
	planFloor?: readonly AttendancePlanStatus[];
	/** The officer arm's connector actor (#1673): minted by
	 *  `connectorOfficerActor`, the only way an officer-audience token takes the
	 *  officer arm without a session. Read only with `proof: "connector"` and no
	 *  `selfMemberId`; the core re-verifies the standing in the slot's club. */
	connectorOfficer?: ConnectorOfficerActor;
	/** The officer arm's holder, as the caller previewed it (#1673). Given, the
	 *  conditional UPDATE also matches `assigned_member_id`, so a reassignment
	 *  landing between the grant and the write confirms nothing
	 *  ({@link SLOT_NO_LONGER_CLAIMED_MESSAGE}) rather than the NEW holder's slot
	 *  as "an officer relayed a yes". The self arm always matches its own holder;
	 *  this is ignored there. Omitted by the app's officer confirm, unchanged. */
	expectedHolderMemberId?: string;
	/** Run every read and write on this connection (an outer transaction) rather
	 *  than the global client, so a caller applying several slots under its own
	 *  lock gets all-or-nothing. The core's transaction then nests as a
	 *  savepoint. Omitted by every other caller: unchanged. */
	conn?: DbOrTx;
}): Promise<{ ok: true; grantedVia: ConfirmSlotVia; planWritten: boolean }> {
	const conn = args.conn ?? db;
	const [slot] = await conn
		.select({
			id: roleSlots.id,
			status: roleSlots.status,
			assignedMemberId: roleSlots.assignedMemberId,
			meetingId: roleSlots.meetingId,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);

	if (!slot) {
		throw new Error(SLOT_NOT_FOUND_MESSAGE);
	}

	// #555/#661. The holder arm takes NO session, so it reaches none of the
	// enforcement points `requireClubRole` carries for the officer arm — this
	// call is the only thing standing between an anonymous caller and a write to
	// a taken-down club. Before BOTH the lock check and either grant arm: a
	// taken-down club must refuse for the reason it was taken down rather than
	// leaking that the meeting is completed, and gating after the officer arm
	// returned would leave the wider (session-less) half open anyway. Same
	// ordering, for the same two reasons, as `resolveMeetingAgendaAuthz`.
	await assertClubNotArchived(slot.clubId);
	// By write class (#1135): a completed meeting says locked and a cancelled one
	// says cancelled (#1085). Both arms. The holder arm was already refused one
	// step later for a cancelled meeting, by `setPlanStatus`'s own gate; the
	// officer arm writes no plan row, so until #1085 nothing stopped it flipping
	// a slot on a cancelled meeting. Here, before either grant, so the two arms
	// refuse alike.
	assertMeetingAccepts(slot.meetingStatus, "plan");

	const grant = await resolveConfirmGrant(conn, args, slot);

	if (slot.status !== "claimed") {
		throw new Error(ONLY_CLAIMED_CONFIRMABLE_MESSAGE);
	}

	// ADR-0026 (#763): confirming a role you hold fills a blank, "unless your
	// answer is `not_coming`". The ONE place both holder paths are decided —
	// `confirmSlot` and `setPlannedAttendance`'s `confirmHeldRoles` (#908) both
	// arrive here — so the proof is resolved once: the caller's, or, on the
	// direct path that resolved none, whether the SESSION is the holder's own.
	// The officer arm needs neither: the app's is session-gated by
	// `requireClubRole`, and the connector's is the branded officer actor
	// re-verified against the slot's club in `resolveConfirmGrant`.
	const proof: WriteProof =
		grant.via === "officer"
			? args.proof === "connector"
				? "connector"
				: "session"
			: (args.proof ??
				((await sessionIsHolder(
					slot.clubId,
					args.sessionUserId,
					grant.holderMemberId,
				))
					? "session"
					: "asserted"));

	// Computed once; spread into the plan write and the activity row below.
	const via = proof === "connector" ? ({ via: "connector" } as const) : {};

	return conn.transaction(async (tx) => {
		// The membership merge lock (#1035), SHARED on the holder, before this
		// transaction's first lock of any kind. The self arm makes two rows name the
		// holder, the plan row below and the activity row, and a merge absorbing
		// that membership re-points both, then DELETEs it. Without this a confirm
		// that has the slot's row lock and wants the plan row can meet a merge that
		// has re-pointed the plan row and wants the slot: a deadlock that Postgres
		// resolves by aborting one of the two, and the merge is the dearer. Lock
		// order: membership merge lock -> (attendance lock) -> row locks, the order
		// `claimSlotCore` and `membership-merge-lock.ts` document. Refuses with
		// `CLUB_BUSY_MESSAGE` when a merge absorbed the holder while this waited.
		// The officer arm writes no row that names the holder and takes no lock.
		if (grant.via === "self") {
			await lockMembershipsAgainstMerge(tx, [grant.holderMemberId]);
		}
		// The asserted holder's gate, read in the SAME transaction and BEFORE the
		// flip so a refusal writes nothing. A decline is a record, not a blank:
		// over it an unverified confirm is contradicting the member, and an
		// outsider holding the link could otherwise undo any decline by
		// confirming the role it left behind.
		if (grant.via === "self" && proof === "asserted") {
			// Held to commit, like the claim gate: a releasing decline cannot slip
			// between this read and the flip below.
			await lockMemberAttendance(tx, slot.meetingId, grant.holderMemberId);
		}
		// PLAN only. The asserted caller holds no session, and the roll is
		// members-only, so the refusal depends on what the public payload shows
		// (`answeredRungs`). A session-proven holder is not gated here.
		if (
			grant.via === "self" &&
			proof === "asserted" &&
			(await isMemberNotComing(tx, {
				memberId: grant.holderMemberId,
				meetingId: slot.meetingId,
			}))
		) {
			throw new Error(SIGN_IN_REQUIRED_MESSAGE);
		}

		// Conditional UPDATE: only flips 'claimed' → 'confirmed'; a concurrent
		// release that races us back to 'open' will produce zero rows.
		//
		// The self arm ALSO re-asserts the holder here, and that is not belt-and-
		// braces. The slot read above happens OUTSIDE this transaction and takes no
		// `FOR UPDATE`, so `resolveConfirmGrant` decides on a snapshot. Status alone
		// does not close the window, because a reassignment is not a release:
		// `reassignSlotCore` sets `assignedMemberId` to the NEW holder and leaves
		// `status` at 'claimed', so a plain id+status match still fires. Without
		// this clause, Alice confirming while the VPE reassigns to Bob flips BOB's
		// slot to 'confirmed' — a role he never accepted, rendering as
		// `Coming · assumed` — and writes the `coming` plan row for ALICE, who by
		// then holds nothing. Matching on the holder makes the check-then-act
		// atomic: the row the grant was resolved against is the row we update, or
		// we update nothing.
		const updated = await tx
			.update(roleSlots)
			.set({ status: "confirmed" })
			.where(
				and(
					eq(roleSlots.id, args.slotId),
					eq(roleSlots.status, "claimed"),
					grant.via === "self"
						? eq(roleSlots.assignedMemberId, grant.holderMemberId)
						: args.expectedHolderMemberId !== undefined
							? eq(roleSlots.assignedMemberId, args.expectedHolderMemberId)
							: undefined,
				),
			)
			.returning({ id: roleSlots.id });

		if (updated.length === 0) {
			throw new Error(SLOT_NO_LONGER_CLAIMED_MESSAGE);
		}

		let planWritten = false;
		if (grant.via === "self") {
			// In the SAME transaction as the flip, so a confirm can never half-land
			// as "the slot says yes but the rail says no answer".
			const { changed } = await setPlanStatus(tx, {
				memberId: grant.holderMemberId,
				meetingId: slot.meetingId,
				clubId: slot.clubId,
				status: "coming",
				actorMemberId: grant.actorMemberId,
				grantedVia: "self",
				// Session default: `markComingOnSelfClaim`'s list, and for its
				// reason: every rung EXCEPT `coming`, so a re-confirm logs nothing
				// while a decline or an officer's ask is superseded. Confirming the
				// role after previously declining is a real change of mind and should
				// win — for the member's own session. An ASSERTED holder only ever
				// overwrites the officer's ask: the gate above refuses a decline, and
				// this floor is what holds if one lands after that read.
				demoteFrom:
					proof === "asserted"
						? ASK_ONLY_PLAN_FLOOR
						: (args.planFloor ?? HOLDER_CONFIRM_PLAN_FLOOR),
				proof,
				...via,
			});
			planWritten = changed;
		}

		await logActivity(tx, {
			clubId: slot.clubId,
			actorMemberId: grant.actorMemberId,
			action: "claim",
			targetType: "slot",
			targetId: args.slotId,
			detail: {
				confirmed: true,
				grantedVia: grant.via,
				proof,
				...via,
			},
		});

		return { ok: true as const, grantedVia: grant.via, planWritten };
	});
}

/** The refusals `confirmHeldClaimedSlots` and the connector's confirm tools
 *  treat as "this slot moved since we listed it" rather than as a failure. Every one of them is a race with an
 *  officer's release, reassignment or removal, and none is a gate: the archive
 *  and lock refusals are deliberately absent, so they still throw.
 *  `CLUB_BUSY_MESSAGE` is deliberately absent too (#1344): a merge that absorbs
 *  the holder mid-confirm makes the confirm throw "busy, try again" instead of
 *  leaving the role silently claimed after the member said yes. */
export const LOST_CONFIRM_RACE: ReadonlySet<string> = new Set([
	SLOT_NOT_FOUND_MESSAGE,
	ONLY_CLAIMED_CONFIRMABLE_MESSAGE,
	SLOT_NO_LONGER_CLAIMED_MESSAGE,
	NOT_THE_SLOT_HOLDER_MESSAGE,
]);

/**
 * Confirm every role `memberId` holds on `meetingId` that is still `claimed`,
 * through the HOLDER arm of `confirmSlotCore` (#908).
 *
 * This is what "I'll be there" on the personal meeting page means once the
 * member holds a role. The confirm nudge (`buildNudge` mode `confirm`) links to
 * that page and asks the member to confirm; until #908 the page's only "yes"
 * wrote a `coming` plan row and nothing else, so the slot stayed `claimed` and
 * the officer read the member's reply as silence.
 *
 * The slots are resolved HERE, at write time, never passed in by the client.
 * The page is a chat link that stays open for days (rule 2 in
 * `personal-meeting-body.tsx`'s header), so a role assigned after it loaded must
 * still be confirmed — a list taken off the rendered view would miss exactly
 * that one.
 *
 * Each slot goes through `confirmSlotCore` UNCHANGED, one call per slot, so the
 * archive gate, the meeting lock and the holder-matching conditional UPDATE (the
 * reassignment race) all stay in the path for every flip. The caller has
 * ALREADY recorded the answer, so the confirm's own plan write is floored at
 * {@link ASK_ONLY_PLAN_FLOOR}: over the `coming` just written it writes and
 * logs nothing (one `plan_set`, not one per role), and a `not_coming` that
 * landed between the answer and the confirm survives rather than being
 * overwritten and logged as the member's own `coming`. The slot still flips in
 * that window — the confirm is about the role, and the decline is what the
 * officer sees on the rail.
 *
 * A slot that moved between the list and its flip — released, reassigned,
 * removed, or already confirmed by an officer — is skipped rather than thrown:
 * the member said yes, and the roles that are still theirs should say so. The
 * archive and lock gates are asserted up front as well as per slot, so a member
 * with NO claimed slot on a taken-down club or a completed meeting is refused
 * too, rather than succeeding vacuously.
 *
 * Returns the role names actually flipped, in slot order, for the page's toast.
 */
export async function confirmHeldClaimedSlots(args: {
	memberId: string;
	meetingId: string;
	/** How the caller's identity was established (`resolveActor`'s `proof`),
	 *  recorded on every confirm this writes so #763 can gate this path and
	 *  `confirmSlot` in one place. */
	proof: WriteProof;
}): Promise<{ confirmedRoles: string[] }> {
	const [meeting] = await db
		.select({ clubId: meetings.clubId, status: meetings.status })
		.from(meetings)
		.where(eq(meetings.id, args.meetingId))
		.limit(1);
	if (!meeting) throw new Error("Meeting not found.");
	// Takedown first, then the meeting's status — `confirmSlotCore`'s own order
	// and reason. By write class (#1135), accepting `cancelled`
	// (`PLAN_ACCEPTING_CANCELLED`) as before: a member holding nothing on a
	// cancelled meeting gets `{ confirmedRoles: [] }`, and one holding a claimed
	// slot is refused by its `confirmSlotCore`. A cancel that commits after
	// `setPlannedAttendance` saved the member's answer must not fail the request
	// whose answer was saved.
	await assertClubNotArchived(meeting.clubId);
	assertMeetingAccepts(meeting.status, "plan", PLAN_ACCEPTING_CANCELLED);

	const held = await db
		.select({ slotId: roleSlots.id, roleName: roleDefinitions.name })
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				eq(roleSlots.meetingId, args.meetingId),
				eq(roleSlots.assignedMemberId, args.memberId),
				eq(roleSlots.status, "claimed"),
			),
		)
		.orderBy(roleSlots.slotIndex);

	const confirmedRoles: string[] = [];
	for (const slot of held) {
		try {
			await confirmSlotCore({
				slotId: slot.slotId,
				sessionUserId: null,
				selfMemberId: args.memberId,
				proof: args.proof,
				planFloor: ASK_ONLY_PLAN_FLOOR,
			});
			confirmedRoles.push(slot.roleName);
		} catch (error) {
			if (!LOST_CONFIRM_RACE.has(error instanceof Error ? error.message : ""))
				throw error;
		}
	}
	return { confirmedRoles };
}

/** The resolved arm. A union rather than two loose fields so the plan write can
 *  only reach a holder id the self arm actually verified. */
type ConfirmGrant =
	| { via: "self"; actorMemberId: string; holderMemberId: string }
	| { via: "officer"; actorMemberId: string | null };

async function resolveConfirmGrant(
	conn: DbOrTx,
	args: {
		sessionUserId: string | null;
		selfMemberId: string | null;
		proof?: WriteProof;
		connectorOfficer?: ConnectorOfficerActor;
	},
	slot: { assignedMemberId: string | null; clubId: string },
): Promise<ConfirmGrant> {
	if (args.selfMemberId !== null) {
		if (
			slot.assignedMemberId === null ||
			slot.assignedMemberId !== args.selfMemberId
		) {
			throw new Error(NOT_THE_SLOT_HOLDER_MESSAGE);
		}
		return {
			via: "self",
			actorMemberId: slot.assignedMemberId,
			holderMemberId: slot.assignedMemberId,
		};
	}
	// The connector's officer arm (#1673): no session, an officer-audience token
	// whose owner is an officer of THIS slot's club. Re-verified here against the
	// slot's own club, so an officer of another club is refused whatever the
	// tool resolved. Writes no plan row, like the app's officer arm.
	if (args.proof === "connector") {
		const officer = args.connectorOfficer;
		if (!officer) {
			throw new Error(SIGN_IN_REQUIRED_MESSAGE);
		}
		const [membership] = await conn
			.select({ id: members.id, clubRole: members.clubRole })
			.from(members)
			.where(
				and(
					eq(members.id, officer.actorMemberId),
					eq(members.clubId, slot.clubId),
					eq(members.status, "active"),
				),
			)
			.limit(1);
		if (!membership || !(await isEffectiveAdmin(db, membership))) {
			throw new Error(NO_PERMISSION_MESSAGE);
		}
		return { via: "officer", actorMemberId: membership.id };
	}
	if (!args.sessionUserId) {
		throw new Error(CONFIRM_NEEDS_SIGN_IN_MESSAGE);
	}
	// The actor is the resolved admin membership — never the client (#396).
	const membership = await requireClubRole(args.sessionUserId, slot.clubId, [
		"admin",
	]);
	return { via: "officer", actorMemberId: membership.id };
}

/**
 * Whether the signed-in caller IS the slot's holder (#763): a session bound to
 * THIS member through the write-actor seam, with nothing read off the wire.
 * `voting-logic.ts`'s `sessionIsVoter` is the same construction. A session with
 * no membership here, a different member's session, or none at all is an
 * asserted pick of the holder's id — which may still fill a blank.
 */
async function sessionIsHolder(
	clubId: string,
	sessionUserId: string | null,
	holderMemberId: string,
): Promise<boolean> {
	if (!sessionUserId) return false;
	const actor = await resolveWriteActorWithProof({
		clubId,
		sessionUserId,
		claimedActorMemberId: null,
	});
	return actor?.proof === "session" && actor.memberId === holderMemberId;
}

/**
 * Lock the member a slot is about to be given to and refuse one who is not
 * ACTIVE (#1327). `applySetMemberStatus` holds the row `FOR NO KEY UPDATE`,
 * which conflicts with the `FOR SHARE` taken here, so an assignment either
 * commits before End reads the member's slots (and End releases it) or waits
 * for End and finds the member ended. The status was checked only BEFORE the
 * transaction, so a claim queued behind End's lock landed after the release
 * sweep.
 *
 * LOCK ORDER (ADR-0031): the caller's SHARED membership merge lock first
 * (`lockMembershipsAgainstMerge`, so a removal or merge that holds it
 * exclusive serializes the whole assignment), then THIS member row `FOR SHARE`,
 * and only then the slot. No Person lock is taken here: a Person lock ahead of
 * the member row made every assignment deadlock-prone against `mergePeople`
 * (Person, then the exclusive merge lock) and against `scheduleSpeechRequest`
 * (meeting, then Person). `mergePeople` instead takes its exclusive merge locks
 * before its Persons (#1388), so a claim and a merge no longer cycle. One pair
 * remains: a speaker claim holding the member `FOR SHARE` key-shares the Person
 * for its speech, while `applyMemberEdit` holds that Person `FOR UPDATE` and
 * then wants the member `NO KEY UPDATE`. Postgres aborts one with 40P01; the
 * `claimSlot` server fn and `applyMemberEdit` retry once (`withDeadlockRetry`).
 * `FOR SHARE` on the member does not conflict with the key-share an
 * activity-log insert takes on it, so a member releasing their own role is not
 * blocked. MUST run before the first slot lock of the transaction. The refusal
 * is the one wording every ineligible member gets (#1341).
 */
export async function lockMemberForAssignment(
	tx: Tx,
	memberId: string,
): Promise<void> {
	const [row] = await tx
		.select({ status: members.status })
		.from(members)
		.where(eq(members.id, memberId))
		.limit(1)
		.for("share");
	if (!row || row.status !== "active") {
		throw new Error(MEMBER_NOT_ELIGIBLE_MESSAGE);
	}
}

/**
 * The actor gates of a claim (#763, #1283): the ONE copy, called by
 * `claimSlotCore` and by the expected-holder path (#1638), which runs it BEFORE
 * it compares holders so an ineligible actor hears its refusal even when the
 * write would be skipped as already applied. `write-proof.guard.test.ts` pins
 * this function's text and that `claimSlotCore` calls it before its UPDATE.
 */
async function assertClaimActorGates(
	tx: Tx,
	args: {
		memberId: string;
		actorMemberId: string | null;
		proof?: WriteProof;
		meetingId: string;
	},
): Promise<void> {
	const forSomeoneElse = args.actorMemberId !== args.memberId;
	// Fail-safe (#1283): a `connector` claim is a token owner claiming for
	// themselves, whatever the caller passed. Mirrors `connectorActor`.
	if (
		args.proof === "connector" &&
		!isConnectorSelf(args.proof, args.actorMemberId, args.memberId)
	) {
		throw new Error(SIGN_IN_REQUIRED_MESSAGE);
	}
	if (args.proof === "connector") {
		// The connector arm takes the same attendance lock as the asserted arm and
		// re-checks with the roll-aware `isMemberUnavailable`: a claim must not
		// slip between this member's own decline (browser) and the flip below.
		await lockMemberAttendance(tx, args.meetingId, args.memberId);
		if (
			await isMemberUnavailable(tx, {
				memberId: args.memberId,
				meetingId: args.meetingId,
			})
		) {
			throw new Error("You're marked as not coming to that meeting.");
		}
	}
	if (args.proof === "asserted") {
		// Through `tx`: this runs inside the caller's transaction, and a pooled
		// read here holds one connection while waiting on a second.
		if (
			forSomeoneElse &&
			args.actorMemberId !== (await loadTmodMemberId(args.meetingId, tx))
		) {
			throw new Error(SIGN_IN_REQUIRED_MESSAGE);
		}
		// Held to commit, so a releasing decline cannot slip between this read
		// and the flip below and leave the role on a member who said no.
		await lockMemberAttendance(tx, args.meetingId, args.memberId);
		// PLAN only, never the roll: this caller holds no session and the roll is
		// members-only, so the refusal depends on the plan answer alone. It runs
		// before the conditional UPDATE below, so a refusal writes nothing.
		if (
			await isMemberNotComing(tx, {
				memberId: args.memberId,
				meetingId: args.meetingId,
			})
		) {
			throw new Error(SIGN_IN_REQUIRED_MESSAGE);
		}
	}
}

/**
 * Claim an OPEN slot for a member (#825).
 *
 * Extracted from `claimSlot`'s handler body for the reason #809 extracted
 * `releaseSlotCore`: the handler is PUBLIC and session-less, so the archive
 * check never arrives through `requireMembership`, and a gate in a handler body
 * is unreachable from vitest. It had no archive gate at all before this, while
 * `releaseSlot` beside it did — so an archived club kept accepting claims from
 * its sign-up link and minting `activity_log` rows for them.
 *
 * Takes the caller's transaction and the resolved actor, like its siblings: the
 * trust guard and `requestWriteActorWithProof` are request-scoped and stay in
 * the handler. The conditional UPDATE is still the race guard — only one claim
 * can flip `open` — so the read here takes no row lock; it exists to gate.
 *
 * **An asserted claimer may only fill a blank** (#763, ADR-0026). With
 * `proof: "asserted"` — a roster pick with no session behind it — the claim is
 * refused with `SIGN_IN_REQUIRED_MESSAGE`, writing nothing, when:
 *  - the actor is claiming for SOMEONE ELSE and is not this meeting's TMOD
 *    (the TMOD's assign-from-the-public-page is Phase 2, #747); or
 *  - the member being given the role has answered `not_coming`. Claiming in
 *    their name would contradict a record, and "mark them not coming, then
 *    claim in their name" is the two-blank attack the ADR names.
 * A session-proven actor (`"session"`) is the sheet rule, unchanged: any member
 * of the club may give an open role to any member. `proof` is optional only for
 * a caller with no request to read it off; `claimSlot` always passes one, and
 * an impersonated write arrives as `"session"` with a null actor (a read-only
 * impersonation is refused before it gets here). An ABSENT proof is not gated.
 */
export async function claimSlotCore(
	tx: Tx,
	args: {
		slotId: string;
		memberId: string;
		actorMemberId: string | null;
		speakerDetails?: SpeechInput;
		/** How `actorMemberId` was established. Recorded as `detail.proof`. */
		proof?: WriteProof;
	},
): Promise<{ clubId: string }> {
	// The membership merge lock (#1035), SHARED on the member being given the
	// role, before this transaction's first row lock. Without it a merge
	// absorbing that membership could re-point the slots it saw, then have its
	// DELETE set-null this claim's holder, leaving a slot `claimed` by nobody.
	// Lock order: membership merge lock → member row → (attendance
	// lock) → slot rows; see `lockMemberForAssignment` and
	// `membership-merge-lock.ts`. Refuses with `CLUB_BUSY_MESSAGE` when a merge
	// absorbed the membership while this waited.
	await lockMembershipsAgainstMerge(tx, [args.memberId]);
	// #1327: the member must still be active, under a row lock End conflicts with.
	await lockMemberForAssignment(tx, args.memberId);
	const [slot] = await tx
		.select({
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
			meetingId: roleSlots.meetingId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);

	// Before the meeting's status: a takedown answers for the reason it was taken
	// down, not for the meeting's status.
	await assertClubNotArchived(slot.clubId, tx);
	// The early refusal, by write class (#1135). It accepts `cancelled`
	// (`PLAN_ACCEPTING_CANCELLED`): that is refused in the statement below, AFTER
	// the asserted-caller gates. A completed meeting has always been refused
	// here, before them. The statement refuses both.
	assertMeetingAccepts(slot.meetingStatus, "plan", PLAN_ACCEPTING_CANCELLED);

	const forSomeoneElse = args.actorMemberId !== args.memberId;
	// The actor gates (#763, #1283), one function shared with the expected-holder
	// path (#1638), which runs them BEFORE it compares holders. They run before
	// the conditional UPDATE below, so a refusal writes nothing.
	await assertClaimActorGates(tx, {
		memberId: args.memberId,
		actorMemberId: args.actorMemberId,
		proof: args.proof,
		meetingId: slot.meetingId,
	});

	// Conditional UPDATE is the race guard: only one claim can flip 'open'. The
	// meeting's status rides in the SAME statement (#1057, #1107,
	// `meetingAcceptsWrite`) rather than in a check above it, so a cancel or a
	// complete that committed before this statement started is refused here
	// whatever the row read above said.
	const updated = await tx
		.update(roleSlots)
		.set({
			assignedMemberId: args.memberId,
			assignedGuestId: null,
			status: "claimed",
			claimedAt: new Date(),
		})
		.where(
			and(
				eq(roleSlots.id, args.slotId),
				eq(roleSlots.status, "open"),
				meetingAcceptsWrite(tx, "plan", roleSlots.meetingId),
			),
		)
		.returning({ id: roleSlots.id });

	if (updated.length === 0) {
		// Three causes return no row: the slot was claimed first, or the meeting
		// was cancelled or completed. Tell them apart, because the member's next
		// step differs.
		await assertMeetingAcceptsOn(tx, slot.meetingId, "plan");
		throw new Error("Sorry — this role was just claimed by someone else.");
	}

	// The slot is filled: close its open cover request (#1438), in this transaction.
	await closeCoverRequest(tx, args.slotId, { memberId: args.memberId });

	if (slot.isSpeakerRole) {
		// Claiming a speaker slot captures a Speech owned by the claimant's
		// Person (ADR-0009). Pure-TBA/empty input creates none — the slot
		// stays TBA (speech_id NULL) until a speech is attached later.
		const [claimant] = await tx
			.select({ personId: members.personId })
			.from(members)
			.where(eq(members.id, args.memberId))
			.limit(1);
		if (!claimant) throw new Error("Claiming member not found.");
		await attachSpeechToSlot(tx, {
			slotId: args.slotId,
			personId: claimant.personId,
			input: args.speakerDetails,
		});
	}

	await markComingOnSelfClaim(tx, {
		memberId: args.memberId,
		actorMemberId: args.actorMemberId,
		meetingId: slot.meetingId,
		clubId: slot.clubId,
		proof: args.proof,
	});

	await logActivity(tx, {
		clubId: slot.clubId,
		actorMemberId: args.actorMemberId,
		action: "claim",
		targetType: "slot",
		targetId: args.slotId,
		detail: {
			memberId: args.memberId,
			...(args.proof ? { proof: args.proof } : {}),
			// A claim a token owner made for themselves through their agent (#1283),
			// so the feed can tell it from a browser one.
			...(args.proof === "connector" ? { via: "connector" } : {}),
			// The only arm that lets an asserted caller claim for someone else, and
			// the TMOD's id is as public as anyone's: say so on the row, so a claim
			// credited to the TMOD by a forged id can be told apart in the feed.
			...(args.proof === "asserted" && forSomeoneElse
				? { grantedVia: "tmod" }
				: {}),
		},
	});

	return { clubId: slot.clubId };
}

/**
 * Reassign a slot to a different member, atomically (ADR-0005). MUST run inside
 * a caller-provided transaction: it re-reads the slot **with a FOR UPDATE row
 * lock** so the read that decides the speech keep-or-unlink and the write happen
 * as one serialized unit — a concurrent release/claim/reassign can no longer be
 * silently overwritten from a stale prior-assignee read.
 *
 * Deliberately allows assigning an *open* slot (admin/VPE assign-to-member
 * flows) — the guarantee here is atomicity, not a status precondition. Returns
 * the slot's club id so the caller can trust-guard/log against it, and
 * `wasOpen` so a caller can describe what it did without re-reading.
 *
 * **`wasOpen` is read under the row lock, and so is the activity action it
 * decides** (#809). Whether the slot was open is only true-or-false under the
 * lock this function takes; a caller reading it beforehand would be doing a
 * check-then-act on exactly the field the lock exists to serialize. So the log
 * is written here rather than by the caller, and it names what actually
 * happened: assigning an OPEN slot is a `claim`, taking it off someone else is
 * a `reassign`. Before #809 it was always `reassign`, which
 * `activity-format.ts` renders as "reassigned Timer: someone → Sam" — a
 * sentence with a `from` nobody can supply, because there was no prior holder.
 * The browser path reaches this with an open slot only when the slot was
 * released between the page load and the click, so this changes the feed for a
 * race and for `assign_roles`, and for nothing else.
 *
 * It does NOT fix the same sentence for a GUEST-held slot, and that limit is
 * worth stating because the obvious reading of the paragraph above is that it
 * does. A guest-held slot is `claimed` with a null `assigned_member_id`, so
 * taking it for a member still logs `reassign` with `fromMemberId: null` and
 * still renders "someone → Sam". Carrying a `fromGuestId` here would not be
 * enough on its own: `activity-feed-logic.ts:218` resolves `fromName` from
 * `fromMemberId` alone, so that case needs the feed changed too.
 *
 * #809 specified returning `wasOpen` so a caller could pick the action without
 * re-reading. Deciding it HERE, under the lock, is the same fix by a shorter
 * route, and returning the flag as well would be surface nothing reads.
 */
export async function reassignSlotCore(
	tx: DbOrTx,
	args: {
		slotId: string;
		memberId: string;
		actorMemberId: string | null;
		/** Recorded as `detail.proof` (#763). The browser path is session-gated
		 *  and passes `"session"`; `assign_roles` resolves a bearer token and
		 *  passes none. */
		proof?: WriteProof;
	},
): Promise<{ clubId: string }> {
	// #1327: the new holder is locked (and checked active) BEFORE the slot, the
	// order End takes: merge lock, member row, then slots. The SHARED
	// merge lock comes first so a removal of that member (EXCLUSIVE, then its
	// meetings, slots and the member row) serializes this whole reassignment
	// instead of meeting it half-way: the member `FOR SHARE` held here against
	// the removal's `FOR UPDATE`, while this waits for a slot it holds, was a
	// cycle. `assign_roles` already holds the target `FOR SHARE` from
	// `loadTargetMembers`, so for it this is a re-take, not a new lock.
	// (`tx as Tx`: every production caller is in a transaction; a bare `db` in a
	// test then takes locks that end with each statement, as before.)
	await lockMembershipsAgainstMerge(tx as Tx, [args.memberId]);
	await lockMemberForAssignment(tx as Tx, args.memberId);
	// Lock only the role_slots row; FOR UPDATE on the joined role_definitions /
	// meetings catalog rows is unnecessary (they don't change under us).
	const [slot] = await tx
		.select({
			id: roleSlots.id,
			status: roleSlots.status,
			assignedMemberId: roleSlots.assignedMemberId,
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
			meetingId: roleSlots.meetingId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1)
		.for("update", { of: roleSlots });
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);
	// #825. Neither caller reaches this through `requireMembership` — the
	// browser path resolves a session ACTOR (`requireSessionActor`, #763) and
	// `assign_roles` a bearer token — so the archive check does not arrive for
	// free; it had none at all until #825. Here rather than in the handler so vitest can execute it,
	// and before the lock check for the reason `releaseSlotCore` gives. Through
	// `tx`, because `assign_roles` calls this inside a batch holding locks.
	await assertClubNotArchived(slot.clubId, tx);
	// Lock choke point (#150): reassign/claim-to-member on a completed meeting is
	// rejected here under the row lock, and a cancelled one (#1057) by the same
	// call, by write class (#1135). Nothing between here and the statement below
	// can throw on the status, so refusing both statuses early reorders nothing.
	assertMeetingAccepts(slot.meetingStatus, "plan");

	// Reassigning a speaker slot to a *different* Person unlinks the speech; the
	// old speech persists Person-owned and unscheduled (ADR-0009). Within the
	// same Person it keeps the speech. Both persons are read under the lock.
	const personOf = async (memberId: string | null) =>
		memberId
			? ((
					await tx
						.select({ personId: members.personId })
						.from(members)
						.where(eq(members.id, memberId))
						.limit(1)
				)[0]?.personId ?? null)
			: null;
	const fromPerson = slot.isSpeakerRole
		? await personOf(slot.assignedMemberId)
		: null;
	const toPerson = slot.isSpeakerRole ? await personOf(args.memberId) : null;

	// New holder hasn't been confirmed → back to "claimed". The meeting's
	// status rides in the statement (#1057, `meetingAcceptsWrite`): the row
	// above was read under the slot's lock, but a cancel or a complete takes the
	// MEETING's lock, which this transaction never waits on, so one committed
	// between that read and this write is seen here and nowhere else.
	const reassigned = await tx
		.update(roleSlots)
		.set({
			assignedMemberId: args.memberId,
			assignedGuestId: null,
			status: "claimed",
		})
		.where(
			and(
				eq(roleSlots.id, args.slotId),
				meetingAcceptsWrite(tx, "plan", roleSlots.meetingId),
			),
		)
		.returning({ id: roleSlots.id });
	if (reassigned.length === 0) {
		// The slot row is locked FOR UPDATE by this transaction and exists, so
		// the only predicate that can have failed is the meeting's. Re-read it for
		// the sentence. Reaching the throw means the meeting accepts the class
		// again by now (restored or reopened since the statement): it says what it
		// has always said.
		await assertMeetingAcceptsOn(tx, slot.meetingId, "plan");
		throw new Error(MEETING_CANCELLED_MESSAGE);
	}

	// The slot is filled: close its open cover request (#1438), in this transaction.
	await closeCoverRequest(tx, args.slotId, { memberId: args.memberId });

	await markComingOnSelfClaim(tx, {
		memberId: args.memberId,
		actorMemberId: args.actorMemberId,
		meetingId: slot.meetingId,
		clubId: slot.clubId,
		proof: args.proof,
	});

	// Unlink the speech only when the Person actually changed.
	if (slot.isSpeakerRole) {
		await reassignSlotSpeech(tx, {
			slotId: args.slotId,
			fromPersonId: fromPerson,
			toPersonId: toPerson,
		});
	}

	const wasOpen = slot.status === "open";
	await logActivity(tx, {
		clubId: slot.clubId,
		actorMemberId: args.actorMemberId,
		action: wasOpen ? "claim" : "reassign",
		targetType: "slot",
		targetId: args.slotId,
		// `claim` carries no `fromMemberId` — `claimSlot`'s own log does not
		// either, and on an open slot there is nothing for it to name.
		detail: {
			...(wasOpen
				? { memberId: args.memberId }
				: {
						fromMemberId: slot.assignedMemberId,
						memberId: args.memberId,
					}),
			...(args.proof ? { proof: args.proof } : {}),
		},
	});

	return { clubId: slot.clubId };
}

/**
 * Clear a slot back to `open`, atomically (#809).
 *
 * Extracted from `releaseSlot`'s handler body, which is where this logic lived
 * from the start. Three things about the extraction are load-bearing.
 *
 * **It takes the caller's connection and the row lock.** `assign_roles` clears
 * slots inside a batch that must apply entirely or not at all, so this cannot
 * open a transaction of its own — and it re-reads the slot `FOR UPDATE` the way
 * `reassignSlotCore` does, because the handler's shape (read the row on `db`,
 * remember `assigned_member_id` for the log, then write in a transaction) is a
 * check-then-act the moment it sits inside a batch that is otherwise
 * lock-serialized. The archive gate reads through `conn` for the same reason a
 * second connection is the thing to avoid here at all: the batch is already
 * holding locks.
 *
 * **`actorMemberId` is an ARGUMENT, not something this resolves.** Release is
 * the sheet-rule clear any signed-in club member may perform (#763 took it off
 * the anonymous link), and the handler resolves the actor through
 * `requireSessionActor` — a REQUEST-scoped read that the MCP path has no way to
 * supply. Pulling that resolution in here would make the seam unreachable from
 * the tool; `reassignSlotCore` takes its actor the same way and for the same
 * reason.
 *
 * **The archive gate moved here with the logic**, and that is the whole reason
 * the move is worth making: a handler body is unreachable from vitest, so while
 * the gate lived in `slots.ts` the only thing covering a session-less write to
 * a taken-down club was a source grep. `public-writers-archive-gate.integration.test.ts`
 * now executes it. `public-readers-archive-gate.guard.test.ts`'s `WRITE_GATES`
 * row is re-pointed at this file — but that row is a file-level `toContain`,
 * and this module calls `assertClubNotArchived` from a SECOND function
 * (`confirmSlotCore`) besides naming it on the import line, so the guard stays
 * green with the call below deleted. MEASURED: deleting it left every case in
 * that guard passing and turned the two behavioural cases red. The guard only
 * says the module still has a gate somewhere.
 *
 * Release unlinks the slot's speech (`speech_id` → NULL) and never deletes it:
 * the speech persists Person-owned and unscheduled (ADR-0009).
 */
export async function releaseSlotCore(
	conn: DbOrTx,
	args: {
		slotId: string;
		actorMemberId: string | null;
		/** Recorded as `detail.proof` (#763), as `reassignSlotCore`'s is. */
		proof?: WriteProof;
	},
): Promise<{ clubId: string }> {
	// Lock only the role_slots row; the joined meetings row does not change
	// under us. Same shape as `reassignSlotCore`, so a clear and a reassign of
	// the same slot serialize against each other.
	const [slot] = await conn
		.select({
			id: roleSlots.id,
			// The only column the body reads: the activity row names the prior
			// member holder, exactly as the handler's did before the extraction.
			assignedMemberId: roleSlots.assignedMemberId,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
			// For the sentence after a refused statement (`assertMeetingAcceptsOn`).
			meetingId: roleSlots.meetingId,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1)
		.for("update", { of: roleSlots });
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);

	// #555. Neither caller reaches this through `requireMembership` — the
	// browser path resolves a session ACTOR (`requireSessionActor`, #763) and
	// `assign_roles` a bearer token — so the archive check does not arrive for
	// free, and inside a batch it must read through `conn`. Before the lock check, because a
	// taken-down club should refuse for the reason it was taken down rather than
	// for the meeting's status.
	await assertClubNotArchived(slot.clubId, conn);
	// By write class (#1135): completed says locked, cancelled says cancelled.
	assertMeetingAccepts(slot.meetingStatus, "plan");

	// The meeting's status rides in the statement (#1057, `meetingAcceptsWrite`),
	// as `reassignSlotCore`'s does. A cancelled meeting keeps its assignments
	// until it is restored, and a clear would take one away — dropping the
	// holder and unlinking any speech, neither of which a restore brings back.
	// It is one of several such writes (reassign, guest assignment and speech
	// edits are refused too), not the only one.
	const released = await conn
		.update(roleSlots)
		.set({
			assignedMemberId: null,
			assignedGuestId: null,
			status: "open",
			claimedAt: null,
			speechId: null,
		})
		.where(
			and(
				eq(roleSlots.id, slot.id),
				meetingAcceptsWrite(conn, "plan", roleSlots.meetingId),
			),
		)
		.returning({ id: roleSlots.id });
	if (released.length === 0) {
		// The slot row is locked FOR UPDATE by this transaction and exists, so
		// the only predicate that can have failed is the meeting's: re-read it for
		// the sentence, as `reassignSlotCore` does.
		await assertMeetingAcceptsOn(conn, slot.meetingId, "plan");
		throw new Error(MEETING_CANCELLED_MESSAGE);
	}

	await logActivity(conn, {
		clubId: slot.clubId,
		actorMemberId: args.actorMemberId,
		action: "release",
		targetType: "slot",
		targetId: args.slotId,
		detail: {
			fromMemberId: slot.assignedMemberId,
			...(args.proof ? { proof: args.proof } : {}),
		},
	});

	// `clubId` alone, matching `reassignSlotCore`. The prior holder and the
	// unlinked speech were returned too until review: nothing read them, and an
	// unread field is a claim about a caller that does not exist.
	return { clubId: slot.clubId };
}

import type { ExpectedHolderResult } from "./slot-write-answers";
export type { ExpectedHolderResult };

/** The name of whoever holds a slot, a member or a guest; null when nobody does. */
async function holderNameOf(
	tx: Tx,
	slot: { assignedMemberId: string | null; assignedGuestId: string | null },
): Promise<string | null> {
	if (slot.assignedGuestId) {
		const [g] = await tx
			.select({ name: guests.name })
			.from(guests)
			.where(eq(guests.id, slot.assignedGuestId))
			.limit(1);
		return g?.name ?? null;
	}
	if (slot.assignedMemberId) {
		const [m] = await tx
			.select({ name: members.name })
			.from(members)
			.where(eq(members.id, slot.assignedMemberId))
			.limit(1);
		return m?.name ?? null;
	}
	return null;
}

/**
 * A queued role write, decided against whoever holds the slot NOW (#1638).
 *
 * `expectedHolder` is what the officer SAW when they made the change, as
 * `"m:<memberId>"`, `"g:<guestId>"` or null for an open slot. The order is
 * fixed and each step runs before the next:
 *
 *  1. the slot is resolved: missing answers `slot-gone` (no throw, and nothing
 *     about the club or its holder is revealed);
 *  2. every gate the plain write has runs: the member's eligibility, the
 *     archive gate, the meeting's status, and a claim's actor gates. They run
 *     BEFORE the comparison, so an "already applied" never hides a refusal;
 *  3. the slot row is locked and the holder compared:
 *     - the write's own result is already there (the target holds an assign,
 *       nobody holds a release): success, nothing written. This is what makes a
 *       replay whose first attempt committed harmless;
 *     - the holder is the expected one: the write's own core runs;
 *     - anyone else: skipped, and the answer names who holds it.
 *
 * Lock order is the plain claim's: merge lock, member row, the asserted
 * claimer's attendance lock, then the slot row.
 */
/** The messages that are a permanent refusal of a queued role write (#1638),
 *  imported from where each is defined: never retyped. */
export const PERMANENT_ROLE_REFUSALS: ReadonlySet<string> = new Set([
	MEMBER_NOT_ELIGIBLE_MESSAGE,
	CLUB_ARCHIVED_MESSAGE,
	MEETING_CANCELLED_MESSAGE,
	MEETING_LOCKED_MESSAGE,
]);

/** Run a refusal-capable step. Only a `PermanentRefusal` becomes a `refused`
 *  answer: the step's plain `Error` is translated when its message is on
 *  `PERMANENT_ROLE_REFUSALS`, and everything else (a driver error such as a
 *  deadlock, an unknown message) keeps throwing so the op stays queued. */
async function refusedBy(
	step: () => void | Promise<void>,
): Promise<ExpectedHolderResult | null> {
	try {
		try {
			await step();
		} catch (error) {
			toPermanentRefusal(error, PERMANENT_ROLE_REFUSALS);
		}
		return null;
	} catch (error) {
		if (error instanceof PermanentRefusal) {
			return {
				ok: false,
				reason: "refused",
				message: error.message,
				currentHolderName: null,
			};
		}
		throw error;
	}
}

export async function applyRoleOpExpectingHolder(
	tx: Tx,
	args: {
		kind: "claim" | "reassign" | "release";
		slotId: string;
		/** The member being given the role; absent for a release. */
		memberId?: string;
		actorMemberId: string | null;
		proof?: WriteProof;
		speakerDetails?: SpeechInput;
		expectedHolder: string | null;
	},
): Promise<ExpectedHolderResult> {
	if (args.kind !== "release") {
		if (!args.memberId) throw new Error("A member is required.");
		await lockMembershipsAgainstMerge(tx, [args.memberId]);
		const memberId = args.memberId;
		const ineligible = await refusedBy(() =>
			lockMemberForAssignment(tx, memberId),
		);
		if (ineligible) return ineligible;
	}
	const [pre] = await tx
		.select({
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
			meetingId: roleSlots.meetingId,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	if (!pre) return SLOT_GONE;
	const archived = await refusedBy(() => assertClubNotArchived(pre.clubId, tx));
	if (archived) return archived;
	if (args.kind === "claim") {
		// The order of `claimSlotCore` (#1135): the early refusal accepts a
		// cancelled meeting, the asserted gates run, and only then is a cancelled
		// meeting refused, so an ineligible actor hears the sign-in refusal.
		const early = await refusedBy(() =>
			assertMeetingAccepts(pre.meetingStatus, "plan", PLAN_ACCEPTING_CANCELLED),
		);
		if (early) return early;
		await assertClaimActorGates(tx, {
			memberId: args.memberId as string,
			actorMemberId: args.actorMemberId,
			proof: args.proof,
			meetingId: pre.meetingId,
		});
	}
	const closed = await refusedBy(() =>
		assertMeetingAccepts(pre.meetingStatus, "plan"),
	);
	if (closed) return closed;

	const [locked] = await tx
		.select({
			assignedMemberId: roleSlots.assignedMemberId,
			assignedGuestId: roleSlots.assignedGuestId,
		})
		.from(roleSlots)
		.where(eq(roleSlots.id, args.slotId))
		.limit(1)
		.for("update", { of: roleSlots });
	if (!locked) return SLOT_GONE;
	const current = holderKey(locked.assignedMemberId, locked.assignedGuestId);

	const target = args.memberId ? `m:${args.memberId}` : null;
	// Already what the write would leave: a clear of an empty slot, or an assign
	// to the member who already holds it.
	if (current === target) return { ok: true };

	if (current !== args.expectedHolder) {
		return {
			ok: false,
			reason: "holder-changed",
			currentHolderName: await holderNameOf(tx, locked),
			holderPresent: current !== null,
		};
	}

	if (args.kind === "release") {
		await releaseSlotCore(tx, {
			slotId: args.slotId,
			actorMemberId: args.actorMemberId,
			proof: args.proof,
		});
	} else if (args.kind === "claim") {
		await claimSlotCore(tx, {
			slotId: args.slotId,
			memberId: args.memberId as string,
			actorMemberId: args.actorMemberId,
			speakerDetails: args.speakerDetails,
			proof: args.proof,
		});
	} else {
		await reassignSlotCore(tx, {
			slotId: args.slotId,
			memberId: args.memberId as string,
			actorMemberId: args.actorMemberId,
			proof: args.proof,
		});
	}
	return { ok: true };
}

/** The two speech fields the speaker-details writers log before and after
 *  (#763). A slot with no speech reads as both null. */
export async function speechDetails(
	conn: DbOrTx,
	speechId: string | null,
): Promise<{ title: string | null; projectId: string | null }> {
	if (!speechId) return { title: null, projectId: null };
	const [row] = await conn
		.select({ title: speeches.title, projectId: speeches.projectId })
		.from(speeches)
		.where(eq(speeches.id, speechId))
		.limit(1);
	return { title: row?.title ?? null, projectId: row?.projectId ?? null };
}

/**
 * The shared body of the two speaker-details writers (`updateSpeakerDetails`,
 * `applySpeechLogEdit`): read the speech's before-details, run `write`, re-read
 * through the SLOT (an edit can create a speech, or unlink one) and log one
 * `meeting_edit` with the same detail either way. The writer is the parameter,
 * so what each caller may do (unlink or not) stays its own and visible at the
 * call. Runs in the caller's transaction.
 */
export async function writeSpeakerDetails(
	conn: DbOrTx,
	args: {
		clubId: string;
		actorMemberId: string | null;
		meetingId: string;
		slotId: string;
		currentSpeechId: string | null;
		write: () => Promise<void>;
		/** How the actor was established; the session arm when omitted. */
		proof?: WriteProof;
	},
): Promise<void> {
	const before = await speechDetails(conn, args.currentSpeechId);
	await args.write();
	const [after] = await conn
		.select({ speechId: roleSlots.speechId })
		.from(roleSlots)
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	const afterSpeechId = after?.speechId ?? null;
	await logActivity(conn, {
		clubId: args.clubId,
		actorMemberId: args.actorMemberId,
		action: "meeting_edit",
		targetType: "meeting",
		targetId: args.meetingId,
		detail: {
			change: "speaker_details",
			slotId: args.slotId,
			speechId: afterSpeechId ?? args.currentSpeechId,
			before,
			after: await speechDetails(conn, afterSpeechId),
			proof: args.proof ?? "session",
			...(args.proof === "connector" ? { via: "connector" as const } : {}),
		},
	});
}

/**
 * The locked save of a speaker slot's speech details, shared by
 * `updateSpeakerDetails` (the app, `proof: "session"`) and `set_my_speech_details`
 * (the connector, `proof: "connector"`, #1571). Runs in the caller's transaction:
 * the meeting lock then the slot FOR UPDATE, the meeting-status and archive
 * asserts against the locked rows, the owner from the locked slot, then the write
 * and its `meeting_edit` log. `onlyHeldBy` refuses a slot whose holder is not
 * that member, read from the LOCKED slot, so a reassign between a connector
 * preview and its apply never writes the new holder's speech.
 *
 * Lives here, not in `slots.ts` (#1550): see `lockSpeakerSlotForDetails`.
 */
export async function saveSpeakerDetailsCore(
	tx: Tx,
	args: {
		meetingId: string;
		slotId: string;
		details: SpeechInput;
		actorMemberId: string | null;
		proof: WriteProof;
		onlyHeldBy?: string;
	},
): Promise<void> {
	const locked = await lockSpeakerSlotForDetails(tx, {
		meetingId: args.meetingId,
		slotId: args.slotId,
	});
	assertMeetingAccepts(locked.meetingStatus, "plan");
	// The archive gate again, against tx, as `applySpeechLogEdit` does.
	await assertClubNotArchived(locked.clubId, tx);
	const owner = speakerDetailsOwnerOrThrow(locked);
	if (args.onlyHeldBy && locked.assignedMemberId !== args.onlyHeldBy) {
		throw new Error(SPEAKER_SLOT_NOT_YOURS_MESSAGE);
	}
	await writeSpeakerDetails(tx, {
		clubId: locked.clubId,
		actorMemberId: args.actorMemberId,
		meetingId: locked.meetingId,
		slotId: args.slotId,
		currentSpeechId: locked.speechId,
		proof: args.proof,
		write: () =>
			editSlotSpeech(tx, {
				slotId: args.slotId,
				...owner,
				currentSpeechId: locked.speechId,
				input: args.details,
			}),
	});
}

export const SLOT_CHANGED_RELOAD_MESSAGE =
	"This slot changed. Reload and try again.";
export const SAVED_SPEECH_MEMBERS_ONLY_MESSAGE =
	"Only a member's saved speech can be used here.";
export const SAVED_SPEECH_NEEDS_SPEAKER_MESSAGE = "Assign a speaker first.";
export const SLOT_ALREADY_HAS_SPEECH_MESSAGE =
	"This slot already has a speech.";
export const SAVED_SPEECH_NOT_YOURS_MESSAGE =
	"That speech belongs to someone else.";
export const SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE =
	"That speech is already on another meeting's agenda.";

/**
 * Link one of a member's saved (unscheduled) speeches to the speaker slot that
 * member now holds (#1712). The meeting page's Edit speech sheet is the caller;
 * the member-profile reschedule (`attachSpeechToOpenSlot`) cannot do this once
 * the slot has a holder.
 *
 * Lock order (#1641): the meeting's slot-edit lock first, then ONE statement
 * that takes the target slot and every slot holding the speech `FOR UPDATE` in
 * ascending id. It does not go through `lockSpeakerSlotForDetails`, which
 * locks the target slot before any source.
 *
 * A Person can belong to several clubs, so a source slot in ANOTHER club
 * (cancelled meeting or not) refuses and nothing is written. Sources in this
 * club on a cancelled meeting are unlinked; on any other meeting they refuse.
 */
export async function linkSavedSpeechToHeldSlot(
	tx: Tx,
	args: {
		slotId: string;
		speechId: string;
		actorMemberId: string | null;
		proof: WriteProof;
	},
): Promise<{ title: string }> {
	const [pre] = await tx
		.select({ meetingId: roleSlots.meetingId })
		.from(roleSlots)
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	if (!pre) throw new Error(SLOT_NOT_FOUND_MESSAGE);
	// The meetings of every slot that holds the speech now. A restore or a
	// complete of a cancelled source meeting takes only that meeting's row lock,
	// so the source meetings are locked together with the target, in ascending
	// id order, BEFORE any slot row: the status read below is then not a race.
	const preSources = await tx
		.selectDistinct({ meetingId: roleSlots.meetingId })
		.from(roleSlots)
		.where(eq(roleSlots.speechId, args.speechId));
	const lockedMeetingIds = [
		...new Set([pre.meetingId, ...preSources.map((s) => s.meetingId)]),
	].sort();
	// Same mode as `lockMeetingForSlotEdit` (FOR NO KEY UPDATE).
	const lockedMeetings = await tx
		.select({ id: meetings.id, status: meetings.status })
		.from(meetings)
		.where(inArray(meetings.id, lockedMeetingIds))
		.orderBy(asc(meetings.id))
		.for("no key update");
	const meeting = lockedMeetings.find((m) => m.id === pre.meetingId);
	if (!meeting) throw new Error("Meeting not found.");

	await tx
		.select({ id: roleSlots.id })
		.from(roleSlots)
		.where(
			or(eq(roleSlots.id, args.slotId), eq(roleSlots.speechId, args.speechId)),
		)
		.orderBy(asc(roleSlots.id))
		.for("update");

	const [slot] = await tx
		.select({
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			clubId: meetings.clubId,
			meetingId: roleSlots.meetingId,
			speechId: roleSlots.speechId,
			assignedMemberId: roleSlots.assignedMemberId,
			assignedGuestId: roleSlots.assignedGuestId,
			personId: members.personId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.leftJoin(members, eq(members.id, roleSlots.assignedMemberId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	if (!slot) throw new Error(SLOT_NOT_FOUND_MESSAGE);
	if (!slot.isSpeakerRole) {
		throw new Error("Only speaker roles have speech details.");
	}
	if (slot.meetingId !== meeting.id) {
		throw new Error(SLOT_CHANGED_RELOAD_MESSAGE);
	}
	assertMeetingAccepts(meeting.status, "plan");
	await assertClubNotArchived(slot.clubId, tx);

	if (slot.assignedGuestId) {
		throw new Error(SAVED_SPEECH_MEMBERS_ONLY_MESSAGE);
	}
	if (!slot.assignedMemberId || !slot.personId) {
		throw new Error(SAVED_SPEECH_NEEDS_SPEAKER_MESSAGE);
	}
	if (slot.speechId) throw new Error(SLOT_ALREADY_HAS_SPEECH_MESSAGE);

	const [speech] = await tx
		.select({
			id: speeches.id,
			title: speeches.title,
			personId: speeches.personId,
			archived: speeches.archived,
			deliveredOffSchedule: speeches.deliveredOffSchedule,
			projectId: speeches.projectId,
		})
		.from(speeches)
		.where(eq(speeches.id, args.speechId))
		.limit(1);
	if (!speech) throw new Error("Speech not found.");
	if (speech.personId !== slot.personId) {
		throw new Error(SAVED_SPEECH_NOT_YOURS_MESSAGE);
	}
	if (speech.deliveredOffSchedule) {
		throw new Error(PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE);
	}

	const sources = await tx
		.select({
			id: roleSlots.id,
			meetingId: roleSlots.meetingId,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.speechId, args.speechId));
	// A source that moved onto a meeting we did not lock (the speech was
	// relinked between the pre-read and the slot lock): its status is not
	// protected, so refuse with nothing written.
	for (const source of sources) {
		if (!lockedMeetingIds.includes(source.meetingId)) {
			throw new Error(SLOT_CHANGED_RELOAD_MESSAGE);
		}
	}
	// Refuse before writing anything: another club's lineup is never touched.
	for (const source of sources) {
		if (source.clubId !== slot.clubId) {
			throw new Error(SPEECH_SCHEDULED_ELSEWHERE_MESSAGE);
		}
	}
	for (const source of sources) {
		if (source.meetingStatus !== "cancelled") {
			throw new Error(SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE);
		}
	}
	if (sources.length > 0) {
		await tx
			.update(roleSlots)
			.set({ speechId: null })
			.where(
				inArray(
					roleSlots.id,
					sources.map((source) => source.id),
				),
			);
	}

	// The conditional UPDATE is the last-line guard (ADR-0005); the unique index
	// catches a concurrent link of the same speech that committed first.
	let updated: { id: string }[];
	try {
		updated = await tx
			.update(roleSlots)
			.set({ speechId: args.speechId })
			.where(
				and(
					eq(roleSlots.id, args.slotId),
					isNull(roleSlots.speechId),
					eq(roleSlots.assignedMemberId, slot.assignedMemberId),
				),
			)
			.returning({ id: roleSlots.id });
	} catch (err) {
		if (isUniqueViolation(err)) {
			throw new Error(SAVED_SPEECH_ON_ANOTHER_MEETING_MESSAGE);
		}
		throw err;
	}
	if (updated.length === 0) throw new Error(SLOT_CHANGED_RELOAD_MESSAGE);

	// Scheduled again, so no longer a shelved draft.
	if (speech.archived) {
		await tx
			.update(speeches)
			.set({ archived: false, updatedAt: new Date() })
			.where(eq(speeches.id, speech.id));
	}

	await logActivity(tx, {
		clubId: slot.clubId,
		actorMemberId: args.actorMemberId,
		action: "meeting_edit",
		targetType: "meeting",
		targetId: slot.meetingId,
		detail: {
			change: "speaker_details",
			slotId: args.slotId,
			speechId: args.speechId,
			before: { title: null, projectId: null },
			after: { title: speech.title, projectId: speech.projectId },
			reused: true,
			proof: args.proof,
			...(args.proof === "connector" ? { via: "connector" as const } : {}),
		},
	});
	return { title: speech.title };
}

export const SPEAKER_SLOT_NOT_YOURS_MESSAGE =
	"You can only set the speech details of a speaker slot you hold.";

/**
 * After a clear unlinked `speechId` (#1533): delete it when a GUEST owns it
 * (`guest_id` set; the `speeches_single_owner` check constraint makes
 * `person_id` null implied) and no slot references it. Without this the
 * cleared speech shows nowhere yet blocks `applyDeleteGuest`. A member's speech
 * is kept.
 *
 * `speechId` may be STALE: `updateSpeakerDetails` reads it before its
 * transaction, so the speech can have moved to another slot since. The unlink
 * only cleared THIS slot, and `role_slots.speech_id` is ON DELETE SET NULL, so
 * deleting a speech another slot still holds would silently blank that slot.
 * The NOT EXISTS reference check is therefore in the DELETE's WHERE, so the
 * owner and reference conditions hold in the same statement.
 */
async function deleteOrphanedGuestSpeech(
	conn: DbOrTx,
	speechId: string,
): Promise<void> {
	await conn
		.delete(speeches)
		.where(
			and(
				eq(speeches.id, speechId),
				isNotNull(speeches.guestId),
				notExists(
					conn
						.select({ one: sql`1` })
						.from(roleSlots)
						.where(eq(roleSlots.speechId, speeches.id)),
				),
			),
		);
}

/**
 * Edit the speech attached to a speaker slot (the "Edit speech" flow):
 *  - real content + slot already has a speech → update that speech in place.
 *  - real content + no speech yet → create one owned by `personId` and link it.
 *  - blank/TBA input + slot has a speech → unlink it (the speech persists, unless
 *    a guest owns it and no slot references it any more: then it is deleted, #1533).
 *  - blank/TBA input + no speech → no-op.
 * The owner is the current holder's Person, or the guest holding the slot.
 */
export async function editSlotSpeech(
	conn: DbOrTx,
	args: {
		slotId: string;
		currentSpeechId: string | null;
		input?: SpeechInput;
	} & SpeechOwner,
): Promise<void> {
	const { hasContent } = normalizeSpeech(args.input);
	if (!hasContent) {
		if (args.currentSpeechId) {
			await unlinkSlotSpeech(conn, args.slotId);
			await deleteOrphanedGuestSpeech(conn, args.currentSpeechId);
		}
		return;
	}
	await updateOrAttachSlotSpeech(conn, args);
}

/**
 * The non-blank half of `editSlotSpeech` (#1159): update the slot's existing
 * speech in place, or create one owned by `personId` and link it. It can never
 * unlink, so a caller that must not remove a speech (the speech-log edit,
 * `applySpeechLogEdit`) reaches this and not `editSlotSpeech`, and the writer
 * guard reads that out of the call graph. Blank input (no content) is the
 * caller's to refuse first: it is treated as an update of nothing here.
 */
export async function updateOrAttachSlotSpeech(
	conn: DbOrTx,
	args: {
		slotId: string;
		currentSpeechId: string | null;
		input?: SpeechInput;
	} & SpeechOwner,
): Promise<void> {
	const { content } = normalizeSpeech(args.input);
	if (args.currentSpeechId) {
		const values = await applyProjectDisplay(conn, content);
		// An introduction the caller did not SEND keeps its stored value. It is
		// member-only text that can arrive from a speech request, and a sheet that
		// cannot show it (a non-member viewer) must not null it. "" is a deliberate
		// clear and normalizes to null above.
		const { introduction, ...rest } = values;
		await conn
			.update(speeches)
			.set({
				...rest,
				...(args.input?.introduction === undefined ? {} : { introduction }),
				updatedAt: new Date(),
			})
			.where(eq(speeches.id, args.currentSpeechId));
		return;
	}
	await attachSpeechToSlot(conn, {
		slotId: args.slotId,
		...ownerOf(args),
		input: args.input,
	});
}
