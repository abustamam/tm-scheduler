/**
 * Recording the times the Timer measured (#730) — the write behind
 * `meeting_timings`, with its own actor ladder.
 *
 * ## Why this is a plain server fn and not the offline minutes queue
 *
 * The rest of the minutes RECORD (attendance, Table Topics speakers, awards)
 * goes through `use-offline-minutes`. This does not, for three verified
 * reasons, and the newest section of the record — action items (#529) — already
 * set the precedent by writing through a plain server fn:
 *
 *  - the queue is client-only, keyed on `meetingId`, and SEEDED from an online
 *    `getMinutes` snapshot drained from the signed-in meeting route. `/me/timer`
 *    is session-less by design, reached from a chat link, with no session and
 *    no snapshot to seed from;
 *  - `derive-minutes.ts` closes its `switch (op.type)` with `const _never: never
 *    = op`, so a new `MinutesOp` variant is a TYPECHECK failure there until it
 *    is handled — and the reducer it lives in has no timing state to reduce;
 *  - `use-offline-minutes-instance.guard.test.ts` keeps an exhaustive
 *    `toEqual` allowlist of the two files that may instantiate the hook.
 *
 * ## The ladder, and how it differs from the one it is modelled on
 *
 * `attendance-actor-logic.ts`'s `resolveActor` is the shape: officer, then this
 * meeting's TMOD, then a self-asserted arm, in that ORDER because putting self
 * first swallows the TMOD arm whole. What differs is the third arm's MEANING. A
 * planned-attendance write has a subject member, so "self" there is "the caller
 * is the subject". A timing has no subject member, so "self" here is "the
 * caller holds this meeting's Timer slot" — which is why this is its own
 * function rather than a call into that one.
 *
 * `requireClubRole(user.id, clubId, ["admin"])` is the officer arm, and it is
 * what "club admin/VPE" means in this schema: `clubRole` is `admin | member`
 * only, and the widening to an officer holding an open officer position lives
 * inside that guard rather than in a second list here.
 *
 * THE TRUST MODEL, stated because it is a widening. On the anonymous path both
 * non-officer arms are HONOUR-SYSTEM claims: `resolveWriteActor` club-scopes
 * the asserted member id, but nothing proves the caller is that person, and the
 * id is not secret — `loadMeetingDetail` publishes it as `assigneeId`. That is
 * the same basis on which a self-asserted TMOD already edits the agenda and
 * sets another member's planned attendance (#317/#576), and it is why the arm
 * is PERSISTED: a grant defended as auditable afterwards is only auditable
 * while the arm that admitted it is recorded accurately.
 *
 * ## The meeting lock does NOT apply here
 *
 * A `completed` meeting refuses every AGENDA mutation. A timing is not agenda
 * content — it is part of the minutes record, and minutes are written after the
 * meeting by definition, which is why `setAttendance`'s gates are the day check
 * and not `status` either. So a completed meeting ACCEPTS a timing write, a
 * cancelled one refuses it, and an archived club throws rather than collapsing
 * to not-found (#555). Borrowing the agenda-lock helper here would make the
 * record unwritable at exactly the moment it is meant to be written.
 *
 * ## Two things this file must discuss in PROSE rather than in code shape
 *
 * `timings-authz.guard.test.ts` reads this file RAW for its offender lists, and
 * `guard-source.ts` explains why that is right: stripping comments there could
 * only ever LOOSEN the check. The cost is that a comment quoting a forbidden
 * spelling fails the sweep. So the agenda-lock helper is named descriptively
 * above rather than by its identifier, and the inline key comparison the actor
 * ladder must not make is described rather than quoted. Same rule
 * `role-duties.ts` records for its own db-import sweep.
 *
 * This module touches `db` and must never be imported by client code.
 */
import { and, asc, eq, isNotNull, or, sql } from "drizzle-orm";
import { db } from "#/db";
import {
	clubs,
	guests,
	meetingAttendance,
	meetings,
	meetingTimings,
	members,
	roleDefinitions,
	roleSlots,
	tableTopicsSpeakers,
	type timingGrantedViaEnum,
} from "#/db/schema";
import { assertMeetingAccepts } from "#/lib/meeting-lifecycle";
import { findTimerSlot, findTmodSlot } from "#/lib/meeting-roles";
import {
	resolveTableTopicsLimits,
	TABLE_TOPICS_ROLE_KEY,
} from "#/lib/table-topics-limits";
import {
	MAX_TABLE_TOPICS_SPEAKERS,
	TABLE_TOPICS_CAP_MESSAGE,
} from "#/lib/table-topics-timer-speakers";
import { isTimeableRole, TimingNotRecordableError } from "#/lib/timeable-roles";
import { formatElapsedSeconds } from "#/lib/timer-state";
import { logActivity } from "./activity";
import { listNotComingWithNames } from "./attendance-plan-logic";
import {
	assertClubNotArchived,
	getSessionUser,
	NO_PERMISSION_MESSAGE,
	NOT_A_MEMBER_MESSAGE,
	type ResolvedMembership,
	requireClubRole,
} from "./guards";
import {
	addTableTopicsSpeaker,
	moveTableTopicsSpeaker,
	removeTableTopicsSpeaker,
} from "./minutes-logic";
import { resolveWriteActor } from "./write-actor-logic";

/** Which arm admitted the write — the pgEnum's own union, DERIVED so the two
 *  cannot drift (the mistake `logActivity`'s hand-listed action union made). */
export type TimingGrantedVia = (typeof timingGrantedViaEnum.enumValues)[number];

/** The caller holds none of the three capabilities. Its own message, distinct
 *  from `TimingNotRecordableError`: that one means "there is nothing here to
 *  record against", this one means "not you". */
export const TIMING_NOT_PERMITTED_MESSAGE =
	"Only this meeting's Timer, its Toastmaster or a club officer can record a time.";

/** A self-asserted Timer may ADD their own answer; replacing somebody else's
 *  record needs the officer or Toastmaster arm. Same floor, and the same
 *  reason, as planned attendance's. */
export const TIMING_OVERWRITE_MESSAGE =
	"Someone else already recorded a time for this segment. Ask an officer or the Toastmaster to correct it.";

export const SPEAKER_NOT_ON_MEETING_MESSAGE =
	"That speaker isn't on this meeting.";

export const SPEAKER_PAST_END_MESSAGE =
	"That position is past the end of the list.";

export const MEETING_CANCELLED_MESSAGE =
	"This meeting was cancelled, so there is nothing to record against it.";

/** Denials that legitimately mean "not an officer HERE" and so fall through to
 *  the two self-asserted arms. Anything else — a db blip, an archived club — is
 *  rethrown rather than silently demoting a real officer. */
const OFFICER_DENIALS: ReadonlySet<string> = new Set([
	NOT_A_MEMBER_MESSAGE,
	NO_PERMISSION_MESSAGE,
]);

/** One slot of the meeting, with the columns every decision below reads. */
interface MeetingSlotRow {
	slotId: string;
	roleName: string;
	roleKey: string | null;
	category: string;
	isSpeakerRole: boolean;
	assigneeId: string | null;
}

/**
 * Every slot of a meeting, ONCE.
 *
 * One query serves four decisions — who the Timer is, who the TMOD is, whether
 * the target slot belongs to this meeting at all, and whether its role is
 * timeable. Splitting them would be four round trips on a request made from a
 * phone on venue wifi, and would put the same join in four places.
 *
 * Deliberately NOT `loadTmodMemberId` from `meeting-authz-logic.ts`, even
 * though that seam exists: it returns the TMOD and nothing else, so the Timer
 * would still need this query beside it. Sharing the RESOLVERS is what matters
 * and that is what happens — `findTmodSlot` / `findTimerSlot` are the same
 * functions that seam calls, so the key-first-then-exact-name rule has exactly
 * one implementation.
 *
 * Ordered the way `loadRoleSlotAssignees` orders, and for its reason: the keyed
 * pass makes the common tie irrelevant, but two KEYLESS rows both named
 * canonically are separated by order alone, and an unordered SQL result could
 * grant a different member between two requests.
 */
async function loadMeetingSlots(meetingId: string): Promise<MeetingSlotRow[]> {
	return db
		.select({
			slotId: roleSlots.id,
			roleName: roleDefinitions.name,
			roleKey: roleDefinitions.key,
			category: roleDefinitions.category,
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			assigneeId: roleSlots.assignedMemberId,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(eq(roleSlots.meetingId, meetingId))
		.orderBy(roleDefinitions.sortOrder, roleSlots.slotIndex);
}

export interface ResolvedTimingActor {
	/** Who to credit. Null only for a memberless read-write impersonation. */
	actorMemberId: string | null;
	/** Admitted as someone who RUNS this meeting, and so may correct a timing
	 *  another actor recorded. Named for the CAPABILITY, not the arm, because
	 *  two arms grant it — the same distinction `ResolvedActor.viaManager` makes
	 *  and for the same reason. */
	viaManager: boolean;
	via: TimingGrantedVia;
}

/**
 * Resolve who is recording, or throw.
 *
 * EXPORTED so the ladder is reachable from vitest. It was the privacy of
 * exactly this decision inside a `createServerFn` module that left
 * `attendance-plan`'s ladder assertable only against its own source text, and
 * left the other session-less writer that needed it shipping with no subject
 * check at all (#675).
 *
 * Arm order is load-bearing: officer, then TMOD, then Timer. A session admin
 * who also holds the Timer slot should be credited as the officer they are, and
 * putting the Timer arm first would swallow the officer arm for that person —
 * which matters, because only the manager arms may overwrite.
 */
export async function resolveTimingActor(args: {
	/** ALWAYS the meeting's OWN club, read from the meeting row by the caller —
	 *  never a club id taken off the request payload. */
	clubId: string;
	slots: MeetingSlotRow[];
	claimedActorMemberId?: string | null;
}): Promise<ResolvedTimingActor> {
	const user = await getSessionUser();
	if (user) {
		// Branch on whether the CALL succeeded, never on `membership.id` being
		// truthy: a superadmin with an active read_write session comes back as a
		// memberless effective-admin whose `id` is null (#246), and an `if (id)`
		// would push exactly that principal down into the arms below, where they
		// hold no membership, and reject the write.
		let membership: ResolvedMembership | null = null;
		try {
			membership = await requireClubRole(user.id, args.clubId, ["admin"]);
		} catch (error) {
			if (!OFFICER_DENIALS.has(error instanceof Error ? error.message : "")) {
				throw error;
			}
		}
		if (membership) {
			return { actorMemberId: membership.id, viaManager: true, via: "officer" };
		}
	}

	// Resolve the CALLER once and reuse it for both remaining arms. `?? null`
	// and never a default to some subject: this asks "who is CALLING", and there
	// is no subject member on a timing to default to anyway.
	const caller = await resolveWriteActor({
		clubId: args.clubId,
		sessionUserId: user?.id ?? null,
		claimedActorMemberId: args.claimedActorMemberId ?? null,
	});
	if (caller) {
		const tmod = findTmodSlot(args.slots)?.assigneeId ?? null;
		if (tmod && caller === tmod) {
			return { actorMemberId: caller, viaManager: true, via: "tmod" };
		}
		// `findTimerSlot`, never an inline key comparison: the key comes first and
		// the exact canonical name only backs a NULL key, so a renamed standard
		// Timer keeps the capability and a club-invented "Timer Assistant" never
		// gains it (#464/#732).
		const timer = findTimerSlot(args.slots)?.assigneeId ?? null;
		if (timer && caller === timer) {
			return { actorMemberId: caller, viaManager: false, via: "self" };
		}
	}
	throw new Error(TIMING_NOT_PERMITTED_MESSAGE);
}

/** The marks in force when the clock stopped, as the caller measured them.
 *  Optional as a whole: a CORRECTION carries none, and the stored copy must
 *  survive it untouched. */
export interface TimingMarksInput {
	green?: number | null;
	yellow?: number | null;
	red?: number | null;
}

export interface RecordTimingInput {
	meetingId: string;
	/** The subject (#1696): EXACTLY ONE of these two. An agenda slot, or a Table
	 *  Topics speaker of this meeting. The server fn validates it at the edge and
	 *  this function checks it again, because a caller other than the server fn
	 *  can reach it. */
	slotId?: string;
	tableTopicsSpeakerId?: string;
	elapsedSeconds: number;
	marks?: TimingMarksInput | null;
	/**
	 * Self-asserted roster member id. PUBLIC path, so this is an ASSERTION, not
	 * proof — `resolveWriteActor` club-scopes it and a real session wins over it.
	 *
	 * Named `claimed…` rather than `actorMemberId`, deliberately, and the name is
	 * the point: `actorMemberId` on a payload is the shape #396 was, where the
	 * client picked who the `activity_log` credits. This one is the CLAIM going
	 * IN; what comes out is `ResolvedTimingActor.actorMemberId`, and the two must
	 * not be spelled the same or the next reader will pass one for the other.
	 */
	claimedActorMemberId?: string | null;
}

export interface RecordedTiming {
	/** Null on a Table Topics speaker's row — exactly one subject (#1696). */
	slotId: string | null;
	/** OPTIONAL on the TYPE only so the component tests that mock this seam's
	 *  return value (written before #1696) keep compiling; the server always
	 *  sends all three. Absent reads as null. */
	tableTopicsSpeakerId?: string | null;
	roleName: string;
	elapsedSeconds: number;
	markGreen: number | null;
	markYellow: number | null;
	markRed: number | null;
	/** The Table Topics window in force when measured, in seconds. Set on a
	 *  Table Topics row, null on a slot row. */
	windowMinSeconds?: number | null;
	windowMaxSeconds?: number | null;
	grantedVia: TimingGrantedVia;
	recordedByMemberId: string | null;
}

type Tx = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/** The name a Table Topics timing is recorded under, where a slot's role name
 *  would otherwise go. */
export const TABLE_TOPICS_TIMING_LABEL = "Table Topics";

/**
 * Record (or correct) one measured time.
 *
 * The order of the gates is deliberate and mirrors the agenda resolvers':
 * ARCHIVE first (takedown outranks every other reason to refuse, and answering
 * "this meeting was cancelled" for an archived club both discloses state and
 * answers differently from the same club's scheduled meeting), then the meeting
 * window, then WHAT is being recorded against, then WHO. Telling a Timer they
 * are not permitted, when the real answer is that a Table Topics segment has no
 * one speaker, sends them looking for a permissions problem that does not
 * exist.
 */
export async function recordMeetingTiming(
	input: RecordTimingInput,
): Promise<RecordedTiming> {
	const [meeting] = await db
		.select({
			id: meetings.id,
			clubId: meetings.clubId,
			status: meetings.status,
		})
		.from(meetings)
		.where(eq(meetings.id, input.meetingId))
		.limit(1);
	if (!meeting) throw new Error("Meeting not found.");

	// #555: an archived club THROWS rather than resolving to not-found. Every
	// caller already has an error path, and accepting a write nobody can ever
	// read is the worse failure.
	await assertClubNotArchived(meeting.clubId);
	// A timing is part of the minutes record, so this is the `record` write
	// class (#1137): a COMPLETED meeting is fine — see the module header — and a
	// cancelled one is not, because there was no meeting and nothing was timed.
	// The sentence stays this module's own, not the policy's default.
	assertMeetingAccepts(meeting.status, "record", {
		messages: { cancelled: MEETING_CANCELLED_MESSAGE },
	});

	if (
		(input.slotId === undefined) ===
		(input.tableTopicsSpeakerId === undefined)
	) {
		throw new Error("Record a time against a segment or a speaker, not both.");
	}

	const slots = await loadMeetingSlots(meeting.id);
	// Scoped to THIS meeting by construction: `loadMeetingSlots` only returns
	// its slots, so a hand-made request naming another meeting's slot — or no
	// slot at all — finds nothing here rather than inserting a row whose
	// `meeting_id` and `slot_id` disagree.
	let slot: MeetingSlotRow | null = null;
	let speakerId: string | null = null;
	if (input.tableTopicsSpeakerId !== undefined) {
		// The speaker must belong to THIS meeting, and that is checked BEFORE the
		// actor: a Timer of meeting A naming a speaker of meeting B must not be
		// told anything about B beyond "not part of this meeting".
		const [speaker] = await db
			.select({ id: tableTopicsSpeakers.id })
			.from(tableTopicsSpeakers)
			.where(
				and(
					eq(tableTopicsSpeakers.id, input.tableTopicsSpeakerId),
					eq(tableTopicsSpeakers.meetingId, meeting.id),
				),
			)
			.limit(1);
		if (!speaker) throw new Error("That speaker isn't part of this meeting.");
		speakerId = speaker.id;
	} else {
		slot = slots.find((s) => s.slotId === input.slotId) ?? null;
		if (!slot) throw new Error("That segment isn't part of this meeting.");
		if (!isTimeableRole(slot)) {
			throw new TimingNotRecordableError(slot.roleName);
		}
	}

	const actor = await resolveTimingActor({
		clubId: meeting.clubId,
		slots,
		claimedActorMemberId: input.claimedActorMemberId ?? null,
	});

	// The club's Table Topics window, copied onto the row for the same reason
	// the marks are (#1696). Only a Table Topics row carries it, and only an
	// invalid or unstated window falls back to the default.
	let windowMin: number | null = null;
	let windowMax: number | null = null;
	if (speakerId !== null) {
		const [club] = await db
			.select({
				min: clubs.tableTopicsMinSeconds,
				max: clubs.tableTopicsMaxSeconds,
			})
			.from(clubs)
			.where(eq(clubs.id, meeting.clubId))
			.limit(1);
		// A club that has stated no usable window is judged against the standard
		// 1:00-2:00 one, the same fallback the timer card's marks use.
		const resolved = resolveTableTopicsLimits({
			minSeconds: club?.min ?? null,
			maxSeconds: club?.max ?? null,
		});
		windowMin = resolved.minSeconds;
		windowMax = resolved.maxSeconds;
	}

	// THE FLOOR, and it is a PREDICATE — nothing else.
	//
	// A self-asserted Timer may add their own answer and correct their OWN, but
	// may not replace somebody else's record: the same shape as planned
	// attendance's, and the same reason. A NULL recorder fails CLOSED, and it
	// falls out of SQL rather than out of a branch — `recorded_by_member_id` is
	// `set null` on member delete, so after a member is deleted a row cannot
	// prove whose it was, and `eq(col, <id>)` is already false for NULL.
	//
	// `undefined` on the manager arms: an officer or the Toastmaster may correct
	// anyone's row, so there is no predicate to apply to them.
	//
	// There is deliberately NO read-then-write in front of this, which is how
	// the first cut had it — and the read was worse than redundant. It could not
	// enforce anything a concurrent write could not slip past (the point of
	// `setPlanStatus`'s `demoteFrom` being a `setWhere` too), it duplicated the
	// refusal in a second place that could drift from this one, and because it
	// threw first it made every SERIAL test pass with `setWhere` deleted — so
	// the safety-critical half was left held by one race test and one source
	// grep. Dropping it costs a round trip nobody wanted and puts the ordinary
	// overwrite tests back on the real mechanism.
	const floor =
		actor.viaManager || actor.actorMemberId === null
			? undefined
			: eq(meetingTimings.recordedByMemberId, actor.actorMemberId);

	// `marks` absent means "leave the stored copy alone", which is what a
	// CORRECTION wants: an officer fixing a mistyped number must not also
	// rewrite the window that number was judged against. Present-but-null is a
	// real value (measured against no window) and is written as such.
	const marks = input.marks
		? {
				markGreen: input.marks.green ?? null,
				markYellow: input.marks.yellow ?? null,
				markRed: input.marks.red ?? null,
			}
		: null;

	const row = await db.transaction(async (tx) => {
		const [written] = await tx
			.insert(meetingTimings)
			.values({
				meetingId: meeting.id,
				slotId: slot?.slotId ?? null,
				tableTopicsSpeakerId: speakerId,
				windowMinSeconds: windowMin,
				windowMaxSeconds: windowMax,
				elapsedSeconds: input.elapsedSeconds,
				markGreen: marks?.markGreen ?? null,
				markYellow: marks?.markYellow ?? null,
				markRed: marks?.markRed ?? null,
				recordedByMemberId: actor.actorMemberId,
				grantedVia: actor.via,
			})
			// The arbiter is stated EXPLICITLY. A unique index alone only proves an
			// insert fails; naming `slot_id` as the conflict target is what makes a
			// second recording an UPDATE of the same row rather than an error the
			// Timer cannot get past.
			.onConflictDoUpdate({
				target: slot
					? meetingTimings.slotId
					: meetingTimings.tableTopicsSpeakerId,
				set: {
					elapsedSeconds: input.elapsedSeconds,
					recordedByMemberId: actor.actorMemberId,
					grantedVia: actor.via,
					updatedAt: new Date(),
					// Spread, so an omitted `marks` leaves the stored columns untouched
					// rather than nulling them — see above.
					...(marks ?? {}),
					// The window travels with the marks: a CORRECTION (no marks) leaves
					// it alone, a measurement re-states it.
					...(marks && speakerId !== null
						? { windowMinSeconds: windowMin, windowMaxSeconds: windowMax }
						: {}),
				},
				// `undefined` on the manager arms: an officer or the Toastmaster may
				// correct anyone's row, and a predicate here would floor them too.
				setWhere: floor,
			})
			.returning({
				elapsedSeconds: meetingTimings.elapsedSeconds,
				markGreen: meetingTimings.markGreen,
				markYellow: meetingTimings.markYellow,
				markRed: meetingTimings.markRed,
				windowMinSeconds: meetingTimings.windowMinSeconds,
				windowMaxSeconds: meetingTimings.windowMaxSeconds,
				grantedVia: meetingTimings.grantedVia,
				recordedByMemberId: meetingTimings.recordedByMemberId,
			});
		if (!written) {
			// Nothing came back, so the `setWhere` filtered the update out: a row
			// exists for this slot and somebody else recorded it. This is the ONLY
			// place the overwrite refusal is raised, which is what keeps the
			// message and the enforcement from drifting apart.
			//
			// With no floor there is no predicate to filter anything, so an empty
			// result would mean something has gone wrong that this function cannot
			// name — hence the second arm rather than one message for both.
			throw new Error(
				floor === undefined
					? "Failed to record the time."
					: TIMING_OVERWRITE_MESSAGE,
			);
		}
		// In the SAME transaction, so the row and its audit trail commit together.
		await logActivity(tx, {
			clubId: meeting.clubId,
			actorMemberId: actor.actorMemberId,
			action: "timing_record",
			targetType: slot ? "slot" : "meeting",
			targetId: slot ? slot.slotId : meeting.id,
			detail: {
				roleName: slot ? slot.roleName : TABLE_TOPICS_TIMING_LABEL,
				...(speakerId ? { tableTopicsSpeakerId: speakerId } : {}),
				elapsedSeconds: written.elapsedSeconds,
				grantedVia: actor.via,
			},
		});
		return written;
	});

	return {
		slotId: slot?.slotId ?? null,
		tableTopicsSpeakerId: speakerId,
		roleName: slot ? slot.roleName : TABLE_TOPICS_TIMING_LABEL,
		...row,
	};
}

/** The gates every Timer-side Table Topics call shares, in `recordMeetingTiming`'s
 *  order: the meeting exists, ARCHIVE, the meeting window, then WHO. Returns the
 *  meeting's own club, read from the row. */
export async function admitTableTopicsTimer(args: {
	meetingId: string;
	claimedActorMemberId?: string | null;
}) {
	const [meeting] = await db
		.select({
			id: meetings.id,
			clubId: meetings.clubId,
			status: meetings.status,
		})
		.from(meetings)
		.where(eq(meetings.id, args.meetingId))
		.limit(1);
	if (!meeting) throw new Error("Meeting not found.");
	await assertClubNotArchived(meeting.clubId);
	assertMeetingAccepts(meeting.status, "record", {
		messages: { cancelled: MEETING_CANCELLED_MESSAGE },
	});
	const slots = await loadMeetingSlots(meeting.id);
	const actor = await resolveTimingActor({
		clubId: meeting.clubId,
		slots,
		claimedActorMemberId: args.claimedActorMemberId ?? null,
	});
	return { meeting, actor };
}

export interface AddTimerSpeakerInput {
	meetingId: string;
	/** The speaker row's id, minted by the client so a replay is a no-op. */
	id: string;
	memberId?: string | null;
	guestId?: string | null;
	/** A brand-new guest, by NAME ONLY: no email or phone crosses this seam. */
	newGuest?: { name: string };
	/** The client-minted id of the new guest row, so a replay reuses it. */
	newGuestId?: string;
	claimedActorMemberId?: string | null;
}

/**
 * Add a Table Topics speaker from the timer page (#1696).
 *
 * A NEW session-less writer that can mint a PII row (a guest), so it is on the
 * `CLAUDE.md` "Which review" list. What bounds it: the Timer/TMOD/officer
 * ladder, a 20-speaker cap per meeting, and a name-only guest.
 *
 * The order inside the transaction is load-bearing: the meeting row lock
 * serialises concurrent adds; the REPLAY check comes before the cap and before
 * any guest is created, so a replay at capacity succeeds and never mints a
 * guest; the cap comes before the guest is created, so a refused 21st writes
 * nothing.
 */
export async function addTableTopicsSpeakerAsTimer(
	input: AddTimerSpeakerInput,
): Promise<{ id: string }> {
	const { meeting } = await admitTableTopicsTimer(input);
	const subjects = [
		input.memberId ? 1 : 0,
		input.guestId ? 1 : 0,
		input.newGuest ? 1 : 0,
	].reduce((a, b) => a + b, 0);
	if (subjects !== 1) {
		throw new Error("Pick a member, a guest, or a new guest's name.");
	}
	if (input.newGuest && !input.newGuestId) {
		throw new Error("A new guest needs an id so a retry does not add twice.");
	}

	return db.transaction(async (tx) => {
		// The gates again, UNDER the lock: a cancel or complete committed between
		// `admitTableTopicsTimer` and here must write nothing.
		const [locked] = await tx
			.select({ status: meetings.status, clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, meeting.id))
			.for("update");
		if (!locked) throw new Error("Meeting not found.");
		await assertClubNotArchived(locked.clubId, tx);
		assertMeetingAccepts(locked.status, "record", {
			messages: { cancelled: MEETING_CANCELLED_MESSAGE },
		});

		// The client id by ITSELF, on any meeting. A replay on THIS meeting returns
		// the row; an id that belongs to ANOTHER meeting is refused before anything
		// is written, or the speaker insert would conflict silently while a guest
		// row had already been minted, past the cap (#1696).
		const [existing] = await tx
			.select({
				id: tableTopicsSpeakers.id,
				meetingId: tableTopicsSpeakers.meetingId,
			})
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.id, input.id))
			.limit(1);
		if (existing) {
			if (existing.meetingId !== meeting.id) {
				throw new Error("That speaker id is already in use.");
			}
			return { id: existing.id };
		}

		const [{ n }] = await tx
			.select({ n: sql<number>`count(*)::int` })
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, meeting.id));
		if (n >= MAX_TABLE_TOPICS_SPEAKERS) {
			throw new Error(TABLE_TOPICS_CAP_MESSAGE);
		}

		if (input.guestId) {
			const [onList] = await tx
				.select({ id: meetingAttendance.id })
				.from(meetingAttendance)
				.where(
					and(
						eq(meetingAttendance.meetingId, meeting.id),
						eq(meetingAttendance.guestId, input.guestId),
					),
				)
				.limit(1);
			if (!onList) {
				throw new Error("That guest isn't on this meeting's guest list.");
			}
		}

		return addTableTopicsSpeaker(
			{
				meetingId: meeting.id,
				id: input.id,
				memberId: input.memberId ?? null,
				guestId: input.guestId ?? null,
				// Rebuilt with the name alone, never passed through: whatever else a
				// caller put on the object stops here.
				...(input.newGuest ? { newGuest: { name: input.newGuest.name } } : {}),
				newGuestId: input.newGuestId,
				// Session-less: the plan alone, never the roll (#1257).
				refuseUnavailableBy: "plan",
			},
			tx,
		);
	});
}

/**
 * The speaker a remove or move names, looked up by id ALONE, on any meeting, so
 * that another meeting's speaker is told apart from one that is already gone.
 * Another meeting's is refused; a missing one is null.
 */
async function findTimerSpeaker(
	tx: Tx,
	meetingId: string,
	id: string,
): Promise<{ name: string } | null> {
	const [row] = await tx
		.select({
			meetingId: tableTopicsSpeakers.meetingId,
			memberName: members.name,
			guestName: guests.name,
		})
		.from(tableTopicsSpeakers)
		.leftJoin(members, eq(members.id, tableTopicsSpeakers.memberId))
		.leftJoin(guests, eq(guests.id, tableTopicsSpeakers.guestId))
		.where(eq(tableTopicsSpeakers.id, id))
		.limit(1);
	if (!row) return null;
	if (row.meetingId !== meetingId) {
		throw new Error(SPEAKER_NOT_ON_MEETING_MESSAGE);
	}
	return { name: row.memberName ?? row.guestName ?? "Speaker" };
}

/**
 * Remove a Table Topics speaker from the timer page (#1899).
 *
 * A session-less write that DELETES rows (the speaker, and by cascade their
 * recorded time), so it is on the `CLAUDE.md` "Which review" list. What bounds
 * it: the Timer/TMOD/officer ladder, this meeting's own speakers only, and an
 * audit row carrying the deleted time and the name of who had recorded it
 * (`timeRecordedByName`, null for nobody): a claimed Timer may delete a time
 * someone else recorded, so the log says whose it was. The NAME, because a
 * membership merge re-points only `memberId` / `fromMemberId` in details and
 * deletes the absorbed member, which would orphan any other id.
 *
 * A speaker that is already gone is a success that writes nothing: a replay of
 * this remove and an earlier remove from the minutes leave the same state.
 */
export async function removeTableTopicsSpeakerAsTimer(input: {
	meetingId: string;
	/** `table_topics_speakers.id`. */
	id: string;
	claimedActorMemberId?: string | null;
}): Promise<{ ok: true }> {
	const { meeting, actor } = await admitTableTopicsTimer(input);
	return db.transaction(async (tx) => {
		// The gates again, UNDER the lock, as in the add.
		const [locked] = await tx
			.select({ status: meetings.status, clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, meeting.id))
			.for("update");
		if (!locked) throw new Error("Meeting not found.");
		await assertClubNotArchived(locked.clubId, tx);
		assertMeetingAccepts(locked.status, "record", {
			messages: { cancelled: MEETING_CANCELLED_MESSAGE },
		});

		const speaker = await findTimerSpeaker(tx, meeting.id, input.id);
		if (!speaker) return { ok: true as const };

		// Read before the delete cascades it away. A time saved by another device
		// between this read and the commit is deleted too and not named here.
		const [timing] = await tx
			.select({
				elapsedSeconds: meetingTimings.elapsedSeconds,
				recordedByName: members.name,
			})
			.from(meetingTimings)
			.leftJoin(members, eq(members.id, meetingTimings.recordedByMemberId))
			.where(eq(meetingTimings.tableTopicsSpeakerId, input.id))
			.limit(1);
		const elapsedSeconds = timing?.elapsedSeconds ?? null;

		await removeTableTopicsSpeaker({ meetingId: meeting.id, id: input.id }, tx);
		await logActivity(tx, {
			clubId: locked.clubId,
			actorMemberId: actor.actorMemberId,
			action: "tt_speaker_remove",
			targetType: "meeting",
			targetId: meeting.id,
			detail: {
				tableTopicsSpeakerId: input.id,
				name: speaker.name,
				grantedVia: actor.via,
				...(elapsedSeconds === null
					? {}
					: {
							elapsedSeconds,
							timeRecordedByName: timing?.recordedByName ?? null,
							// What the feed words (`activity-format.ts`).
							change: formatElapsedSeconds(elapsedSeconds),
						}),
			},
		});
		return { ok: true as const };
	});
}

/**
 * Move a Table Topics speaker from the timer page (#1899), to an ABSOLUTE
 * 0-based position so a replayed request lands in the same place.
 *
 * `moveTableTopicsSpeaker` silently returns for an out-of-range or unchanged
 * target, so both are decided here, under the lock, before it is called.
 */
export async function moveTableTopicsSpeakerAsTimer(input: {
	meetingId: string;
	/** `table_topics_speakers.id`. */
	id: string;
	toIndex: number;
	claimedActorMemberId?: string | null;
}): Promise<{ ok: true }> {
	const { meeting, actor } = await admitTableTopicsTimer(input);
	return db.transaction(async (tx) => {
		// The gates again, UNDER the lock, as in the add.
		const [locked] = await tx
			.select({ status: meetings.status, clubId: meetings.clubId })
			.from(meetings)
			.where(eq(meetings.id, meeting.id))
			.for("update");
		if (!locked) throw new Error("Meeting not found.");
		await assertClubNotArchived(locked.clubId, tx);
		assertMeetingAccepts(locked.status, "record", {
			messages: { cancelled: MEETING_CANCELLED_MESSAGE },
		});

		const speaker = await findTimerSpeaker(tx, meeting.id, input.id);
		if (!speaker) throw new Error(SPEAKER_NOT_ON_MEETING_MESSAGE);

		// Ordered exactly as `moveTableTopicsSpeaker` orders.
		const ordered = await tx
			.select({ id: tableTopicsSpeakers.id })
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, meeting.id))
			.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));
		const fromIndex = ordered.findIndex((r) => r.id === input.id);
		const { toIndex } = input;
		if (toIndex >= ordered.length) throw new Error(SPEAKER_PAST_END_MESSAGE);
		// The replay: already there, so no write and no activity row.
		if (toIndex === fromIndex) return { ok: true as const };
		const direction = toIndex < fromIndex ? "up" : "down";

		await moveTableTopicsSpeaker(
			{ meetingId: meeting.id, id: input.id, toIndex, direction },
			tx,
		);
		await logActivity(tx, {
			clubId: locked.clubId,
			actorMemberId: actor.actorMemberId,
			action: "tt_speaker_move",
			targetType: "meeting",
			targetId: meeting.id,
			detail: {
				tableTopicsSpeakerId: input.id,
				name: speaker.name,
				grantedVia: actor.via,
				fromIndex,
				toIndex,
				// What the feed words (`activity-format.ts`).
				change: direction,
			},
		});
		return { ok: true as const };
	});
}

export interface TimerSpeakers {
	speakers: {
		id: string;
		name: string;
		/** Who the row is, so a chip can be matched against it (#1898). Row ids
		 *  only; never a contact column. */
		memberId: string | null;
		guestId: string | null;
		/** The window is the one STORED on the row when it was measured (#1771),
		 *  never the club's current limits. Optional on the type only: an older
		 *  cached response has none, and absent reads as null. */
		timing: {
			elapsedSeconds: number;
			windowMinSeconds?: number | null;
			windowMaxSeconds?: number | null;
		} | null;
	}[];
	candidates: {
		/** `roleTonight` is the first role this member holds at this meeting by
		 *  slot order, else null (#1898). */
		members: { id: string; name: string; roleTonight: string | null }[];
		guests: { id: string; name: string }[];
	};
}

/**
 * The Timer's Table Topics view (#1696): this meeting's speakers with their
 * times, and who can be added. NAMES ONLY — no email, phone or any other
 * contact field crosses this seam.
 */
export async function listTableTopicsSpeakersForTimer(args: {
	meetingId: string;
	claimedActorMemberId?: string | null;
}): Promise<TimerSpeakers> {
	const { meeting } = await admitTableTopicsTimer(args);

	const speakerRows = await db
		.select({
			id: tableTopicsSpeakers.id,
			memberId: tableTopicsSpeakers.memberId,
			guestId: tableTopicsSpeakers.guestId,
			memberName: members.name,
			guestName: guests.name,
			elapsedSeconds: meetingTimings.elapsedSeconds,
			windowMinSeconds: meetingTimings.windowMinSeconds,
			windowMaxSeconds: meetingTimings.windowMaxSeconds,
		})
		.from(tableTopicsSpeakers)
		.leftJoin(members, eq(members.id, tableTopicsSpeakers.memberId))
		.leftJoin(guests, eq(guests.id, tableTopicsSpeakers.guestId))
		.leftJoin(
			meetingTimings,
			eq(meetingTimings.tableTopicsSpeakerId, tableTopicsSpeakers.id),
		)
		.where(eq(tableTopicsSpeakers.meetingId, meeting.id))
		.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));

	const unavailable = new Set(
		(await listNotComingWithNames(db, meeting.id)).map((m) => m.id),
	);
	const memberRows = await db
		.select({ id: members.id, name: members.name })
		.from(members)
		.where(
			and(eq(members.clubId, meeting.clubId), eq(members.status, "active")),
		)
		.orderBy(asc(members.name));
	// Role assignments are public on the meeting page, so this is not the roll
	// (#1257). Ordered as `loadMeetingSlots` orders, so "first role" agrees.
	const heldRows = await db
		.select({
			memberId: roleSlots.assignedMemberId,
			guestId: roleSlots.assignedGuestId,
			roleName: roleDefinitions.name,
			roleKey: roleDefinitions.key,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				eq(roleSlots.meetingId, meeting.id),
				or(
					isNotNull(roleSlots.assignedMemberId),
					isNotNull(roleSlots.assignedGuestId),
				),
			),
		)
		.orderBy(
			asc(roleDefinitions.sortOrder),
			asc(roleDefinitions.id),
			asc(roleSlots.slotIndex),
			asc(roleSlots.id),
		);
	const roleByMember = new Map<string, string>();
	const ttmMembers = new Set<string>();
	const ttmGuests = new Set<string>();
	for (const h of heldRows) {
		const isMaster = h.roleKey === TABLE_TOPICS_ROLE_KEY;
		if (isMaster && h.guestId !== null) ttmGuests.add(h.guestId);
		if (h.memberId === null) continue;
		if (isMaster) ttmMembers.add(h.memberId);
		if (!roleByMember.has(h.memberId)) roleByMember.set(h.memberId, h.roleName);
	}
	const guestRows = await db
		.select({ id: guests.id, name: guests.name })
		.from(meetingAttendance)
		.innerJoin(guests, eq(guests.id, meetingAttendance.guestId))
		.where(
			and(
				eq(meetingAttendance.meetingId, meeting.id),
				isNotNull(meetingAttendance.guestId),
				eq(guests.clubId, meeting.clubId),
			),
		)
		.orderBy(asc(guests.name));

	return {
		speakers: speakerRows.map((r) => ({
			id: r.id,
			name: r.memberName ?? r.guestName ?? "Speaker",
			memberId: r.memberId,
			guestId: r.guestId,
			timing:
				r.elapsedSeconds === null
					? null
					: {
							elapsedSeconds: r.elapsedSeconds,
							windowMinSeconds: r.windowMinSeconds,
							windowMaxSeconds: r.windowMaxSeconds,
						},
		})),
		candidates: {
			members: memberRows
				.filter((m) => !unavailable.has(m.id) && !ttmMembers.has(m.id))
				.map((m) => ({
					id: m.id,
					name: m.name,
					roleTonight: roleByMember.get(m.id) ?? null,
				})),
			guests: guestRows.filter((g) => !ttmGuests.has(g.id)),
		},
	};
}

// The READS live where their consumers do, deliberately, rather than being
// re-exported from here: `loadMinutes` (`minutes-logic.ts`) selects the rows
// for the minutes screen and the PDF, and `loadPublicPersonalMeetingView`
// (`personal-meeting-logic.ts`) left-joins the table onto the slot query it
// already runs, so the duty tick costs no extra round trip. There is no store
// guard on `meeting_timings` and this comment is not pretending otherwise —
// what belongs HERE is the write and the decision that admits it, which is the
// part with a rule in it.
