// Unscheduled-speech DB logic (ADR-0009 / #102), split out from `speeches.ts`
// (a createServerFn module the guard test forbids from exporting db-touching
// functions). Integration-testable by mocking `#/db` and passing an explicit
// connection.
//
// "Unscheduled" is DERIVED, not stored: a speech is unscheduled when it is not
// referenced by any speaker slot whose meeting is *not cancelled*. Releasing or
// reassigning a slot clears its `speech_id` (see slots-logic), so the speech
// becomes unscheduled again automatically; a cancelled meeting likewise drops
// its slots out of the "scheduled" set. `archived` is the only non-derivable
// state and hides an abandoned draft from the list by default.
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gte,
	inArray,
	isNotNull,
	isNull,
	ne,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { db } from "#/db";
import {
	guests,
	meetings,
	members,
	people,
	roleDefinitions,
	roleSlots,
	speeches,
} from "#/db/schema";
import { assertMeetingAccepts } from "#/lib/meeting-lifecycle";
import {
	PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE,
	SPEECH_SCHEDULED_ELSEWHERE_MESSAGE,
} from "#/lib/speech-messages";
import { logActivity } from "./activity";
import { closeCoverRequest } from "./cover-close";
import { PLAN_ACCEPTING_CANCELLED } from "./meeting-write-options";
import { lockMembershipsAgainstMerge } from "./membership-merge-lock";
import {
	lockMemberForAssignment,
	markComingOnSelfClaim,
	SLOT_CHANGED_RELOAD_MESSAGE,
} from "./slots-logic";

// Either the main db client or a drizzle transaction — so these helpers can run
// inside a caller's transaction and commit atomically with the slot change.
type Tx = Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];
type DbOrTx = typeof db | Tx;

export type UnscheduledSpeech = {
	id: string;
	personId: string;
	ownerName: string;
	title: string;
	introduction: string | null;
	pathwayPath: string | null;
	projectName: string | null;
	projectLevel: string | null;
	minMinutes: number | null;
	maxMinutes: number | null;
	archived: boolean;
	updatedAt: Date;
};

/** A speech owned by neither a member nor a guest of the club in question. */
export const SPEECH_NOT_IN_CLUB_MESSAGE =
	"That speech doesn't belong to this club.";

/** A guest's speech (#1046) is owned by no Person, so it has no place in a
 *  Person's reschedule pool and no membership to assign a slot to. */
export const GUEST_SPEECH_NOT_SCHEDULABLE_MESSAGE =
	"That speech belongs to a guest, not a member, so it can't be scheduled from here.";

/** `setSpeechArchived` on a past speech (#1656). */
export const PAST_SPEECH_NOT_ARCHIVABLE_MESSAGE =
	"A past speech is managed from the speech log, not archived here.";

/** The speech was given at a completed meeting, whose lineup is history. */
export const SPEECH_ON_COMPLETED_MEETING_MESSAGE =
	"That speech was given at a completed meeting, so it can't be moved.";

/**
 * List a Person's and/or a club's **unscheduled** speeches — those not
 * referenced by any active (non-cancelled) speaker slot. Derived by a NOT EXISTS
 * over `role_slots` joined to non-cancelled meetings (no stored status).
 *
 * Scope:
 *  - `personId` — restrict to one Person's speeches (the member-profile surface).
 *  - `clubId` — restrict to speeches owned by a Person who is a member of that
 *    club (the club-wide reschedule pool). A speech has no club of its own, so
 *    "a club's unscheduled speeches" = its members' unscheduled speeches.
 *  - `includeArchived` (default false) — archived drafts are hidden by default.
 *
 * Only PERSON-owned speeches (#1046): a guest's speech is never in the pool.
 *
 * Most-recently-updated first.
 */
export async function listUnscheduledSpeeches(
	conn: DbOrTx,
	filter: { clubId?: string; personId?: string; includeArchived?: boolean },
): Promise<UnscheduledSpeech[]> {
	// A speech is "scheduled" iff some slot references it whose meeting is not
	// cancelled. NOT EXISTS of that = unscheduled.
	const scheduled = conn
		.select({ one: sql`1` })
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(
			and(
				eq(roleSlots.speechId, speeches.id),
				ne(meetings.status, "cancelled"),
			),
		);

	// A past speech (#1656) was given outside any meeting and is never offered
	// for scheduling.
	const conditions = [
		notExists(scheduled),
		isNotNull(speeches.personId),
		eq(speeches.deliveredOffSchedule, false),
	];
	if (!filter.includeArchived) {
		conditions.push(eq(speeches.archived, false));
	}
	if (filter.personId) {
		conditions.push(eq(speeches.personId, filter.personId));
	}
	if (filter.clubId) {
		// The owning Person must have a membership in this club.
		const inClub = conn
			.select({ one: sql`1` })
			.from(members)
			.where(
				and(
					eq(members.personId, speeches.personId),
					eq(members.clubId, filter.clubId),
				),
			);
		conditions.push(exists(inClub));
	}

	const rows = await conn
		.select({
			id: speeches.id,
			personId: speeches.personId,
			ownerName: people.name,
			title: speeches.title,
			introduction: speeches.introduction,
			pathwayPath: speeches.pathwayPath,
			projectName: speeches.projectName,
			projectLevel: speeches.projectLevel,
			minMinutes: speeches.minMinutes,
			maxMinutes: speeches.maxMinutes,
			archived: speeches.archived,
			updatedAt: speeches.updatedAt,
		})
		.from(speeches)
		.innerJoin(people, eq(people.id, speeches.personId))
		.where(and(...conditions))
		.orderBy(desc(speeches.updatedAt));
	// The SQL already excludes NULL owners; this narrows the type to match.
	return rows.flatMap(({ personId, ...r }) =>
		personId === null ? [] : [{ ...r, personId }],
	);
}

export type OpenSpeakerSlot = {
	slotId: string;
	meetingId: string;
	scheduledAt: Date;
	roleName: string;
};

/**
 * Open speaker slots a speech can be attached to (the reschedule targets): a
 * speaker-role slot with no assignee and no speech, on an upcoming, non-cancelled
 * meeting of the club. Earliest meeting first.
 */
export async function listOpenSpeakerSlots(
	conn: DbOrTx,
	clubId: string,
): Promise<OpenSpeakerSlot[]> {
	return conn
		.select({
			slotId: roleSlots.id,
			meetingId: meetings.id,
			scheduledAt: meetings.scheduledAt,
			roleName: roleDefinitions.name,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(
			and(
				eq(meetings.clubId, clubId),
				ne(meetings.status, "cancelled"),
				gte(meetings.scheduledAt, new Date()),
				eq(roleDefinitions.isSpeakerRole, true),
				isNull(roleSlots.assignedMemberId),
				isNull(roleSlots.speechId),
			),
		)
		.orderBy(asc(meetings.scheduledAt));
}

/**
 * Archive or unarchive a speech. Validates the speech is owned by a member or
 * a guest of `clubId` so a club surface can't toggle another club's speeches. Bumps
 * `updatedAt` so the row keeps its place in the recency ordering.
 */
export async function setSpeechArchived(
	conn: DbOrTx,
	args: { speechId: string; clubId: string; archived: boolean },
): Promise<void> {
	const [speech] = await conn
		.select({
			personId: speeches.personId,
			guestId: speeches.guestId,
			deliveredOffSchedule: speeches.deliveredOffSchedule,
		})
		.from(speeches)
		.where(eq(speeches.id, args.speechId))
		.limit(1);
	if (!speech) throw new Error("Speech not found.");
	// A past speech (#1656) belongs to the club that recorded it and to its
	// speaker; it is managed through `editPastSpeech` / `deletePastSpeech`, so
	// no other club's member may flip its archived flag here.
	if (speech.deliveredOffSchedule) {
		throw new Error(PAST_SPEECH_NOT_ARCHIVABLE_MESSAGE);
	}

	// Exactly one owner (#1046). A guest's speech belongs to the club the guest
	// row does; a Person's speech to any club the Person is a member of.
	let owner: { id: string } | undefined;
	if (speech.personId !== null) {
		[owner] = await conn
			.select({ id: members.id })
			.from(members)
			.where(
				and(
					eq(members.personId, speech.personId),
					eq(members.clubId, args.clubId),
				),
			)
			.limit(1);
	} else if (speech.guestId !== null) {
		[owner] = await conn
			.select({ id: guests.id })
			.from(guests)
			.where(and(eq(guests.id, speech.guestId), eq(guests.clubId, args.clubId)))
			.limit(1);
	} else {
		// `speeches_single_owner` makes this unreachable; fail closed if it isn't.
		throw new Error("That speech has no owner.");
	}
	if (!owner) {
		throw new Error(SPEECH_NOT_IN_CLUB_MESSAGE);
	}

	await conn
		.update(speeches)
		.set({ archived: args.archived, updatedAt: new Date() })
		.where(eq(speeches.id, args.speechId));
}

/**
 * The reschedule flow: attach an existing (unscheduled) Person-owned speech to
 * an open speaker slot. Points the slot at the speech and assigns the slot to
 * the speech owner's active membership in the slot's club (open → claimed).
 *
 * Honors the one-active-slot-per-speech invariant (ADR-0009): any slot still
 * referencing this speech (e.g. a slot on a cancelled meeting) is unlinked
 * first, so the move never trips the `role_slots_speech_unique` index. The
 * speech row itself is never destroyed.
 *
 * The caller should wrap this in a transaction (as the server fn does) so the
 * unlink + relink + activity log commit atomically.
 */
export async function attachSpeechToOpenSlot(
	conn: DbOrTx,
	args: { speechId: string; slotId: string; actorMemberId: string | null },
): Promise<{ clubId: string; assignedMemberId: string }> {
	const [speech] = await conn
		.select({
			id: speeches.id,
			personId: speeches.personId,
			deliveredOffSchedule: speeches.deliveredOffSchedule,
		})
		.from(speeches)
		.where(eq(speeches.id, args.speechId))
		.limit(1);
	if (!speech) throw new Error("Speech not found.");
	if (speech.deliveredOffSchedule)
		throw new Error(PAST_SPEECH_NOT_SCHEDULABLE_MESSAGE);
	if (speech.personId === null) {
		throw new Error(GUEST_SPEECH_NOT_SCHEDULABLE_MESSAGE);
	}

	const [slot] = await conn
		.select({
			id: roleSlots.id,
			meetingId: roleSlots.meetingId,
			status: roleSlots.status,
			assignedMemberId: roleSlots.assignedMemberId,
			speechId: roleSlots.speechId,
			isSpeakerRole: roleDefinitions.isSpeakerRole,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.id, args.slotId))
		.limit(1);
	if (!slot) throw new Error("Speaker slot not found.");
	if (!slot.isSpeakerRole) {
		throw new Error("Only a speaker slot can host a speech.");
	}
	// A RECORD write (#1135): putting a speech given in an open slot onto the
	// meeting after it happened is history, so a completed meeting accepts it and
	// only a cancelled one, which never happened, refuses. It keeps the sentence
	// it has always said rather than the shared `MEETING_CANCELLED_MESSAGE`.
	assertMeetingAccepts(slot.meetingStatus, "record", {
		messages: { cancelled: "That meeting is cancelled." },
	});
	if (slot.speechId) {
		throw new Error("That slot already has a speech attached.");
	}
	if (slot.assignedMemberId) {
		throw new Error("That speaker slot is already taken.");
	}

	// The speech is Person-owned; the slot needs a membership to assign it to.
	const [membership] = await conn
		.select({ id: members.id })
		.from(members)
		.where(
			and(
				eq(members.personId, speech.personId),
				eq(members.clubId, slot.clubId),
				eq(members.status, "active"),
			),
		)
		.limit(1);
	if (!membership) {
		throw new Error("The speaker isn't an active member of this club.");
	}

	// Lock the speaker's membership and refuse one who is no longer active
	// (#1327). The `active` filter above read a snapshot: an End that committed
	// after it released this member's roles, and the UPDATE below would give a
	// former member a slot again. Merge lock, member row, then the slot
	// rows below: `lockMemberForAssignment` has the order. A member whose End is
	// still in flight makes this wait, and then refuses. Every caller runs in a
	// transaction (the cast), or the row locks would not outlive the statement.
	await lockMembershipsAgainstMerge(conn as Tx, [membership.id]);
	await lockMemberForAssignment(conn as Tx, membership.id);

	// Meetings first (#1715), in ascending id, then the slots. Restoring or
	// completing a cancelled meeting takes only that meeting's row lock, so a
	// source meeting's status read below was a race: the restore could commit
	// between the read and the unlink and leave a live meeting with its speaker
	// slot emptied. Same mode and shape as `linkSavedSpeechToHeldSlot`. The
	// sources' status is read here, BEFORE the lock, so the sources check below
	// can tell a status that changed while this call waited.
	const preSources = await conn
		.select({ meetingId: roleSlots.meetingId, status: meetings.status })
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.speechId, args.speechId));
	const preStatus = new Map(preSources.map((s) => [s.meetingId, s.status]));
	const lockedMeetingIds = [
		...new Set([slot.meetingId, ...preSources.map((s) => s.meetingId)]),
	].sort();
	const lockedMeetings = await conn
		.select({ id: meetings.id, status: meetings.status })
		.from(meetings)
		.where(inArray(meetings.id, lockedMeetingIds))
		.orderBy(asc(meetings.id))
		.for("no key update");
	const targetMeeting = lockedMeetings.find((m) => m.id === slot.meetingId);
	if (!targetMeeting) throw new Error("Meeting not found.");
	// The target's status read at the top is a snapshot; judge the locked row.
	assertMeetingAccepts(targetMeeting.status, "record", {
		messages: { cancelled: "That meeting is cancelled." },
	});

	// Take the slot rows this writes, the target and every slot still holding
	// the speech, `FOR UPDATE` in ASCENDING id, before writing either (#1641).
	// The unlink below writes the source and the UPDATE after it writes the
	// target, in whatever id order the speech happens to sit; `edit_speaker_slots`
	// locks a meeting's whole lineup in id order, so a relink from a higher id to
	// a lower one would hold the source and wait on the target while the tool
	// holds the target and waits on the source (40P01). One ordered statement:
	// the sort runs before the row locks, so they are taken in id order.
	//
	// Since #1715 the meeting rows above are held first, and the lineup-locking
	// tools take the meeting row before the slots, so this ordering is a second
	// line of defence rather than the only one. A slot that gained the speech
	// while this waited is SEEN by the sources read below, but it sits on a
	// meeting that was not locked, and that read refuses it (reload) before any
	// write. The lock also covers a source in another club or a completed
	// meeting, which the checks below go on to refuse, so a relink can wait on
	// that row's writer before it is refused.
	await conn
		.select({ id: roleSlots.id })
		.from(roleSlots)
		.where(
			or(eq(roleSlots.id, args.slotId), eq(roleSlots.speechId, args.speechId)),
		)
		.orderBy(asc(roleSlots.id))
		.for("update");

	// Invariant guard: unlink any slot still pointing at this speech before we
	// relink, so setting the new slot's speech_id can't violate the unique index.
	// The unlink is scoped to the slot's club and refuses a completed source
	// meeting (#1135): the speech is Person-owned and a Person can belong to
	// several clubs, so "every slot that points at it" is wider than this club's
	// lineup, and a completed meeting's lineup is history. The documented case is
	// a slot on a CANCELLED meeting, which is accepted: the speech leaves it.
	const sources = await conn
		.select({
			id: roleSlots.id,
			meetingId: roleSlots.meetingId,
			clubId: meetings.clubId,
			meetingStatus: meetings.status,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.where(eq(roleSlots.speechId, args.speechId));
	for (const source of sources) {
		if (source.clubId !== slot.clubId) {
			throw new Error(SPEECH_SCHEDULED_ELSEWHERE_MESSAGE);
		}
		assertMeetingAccepts(source.meetingStatus, "plan", {
			...PLAN_ACCEPTING_CANCELLED,
			messages: { completed: SPEECH_ON_COMPLETED_MEETING_MESSAGE },
		});
		// A source meeting whose status changed while this waited on the lock (a
		// restore, say) was judged on a stale read: moving the speech now would
		// empty a slot on a meeting that is live again. A speech that moved onto a
		// meeting this did not lock has no pre-lock status, so it differs too and
		// is refused here as well. Nothing is written.
		if (preStatus.get(source.meetingId) !== source.meetingStatus) {
			throw new Error(SLOT_CHANGED_RELOAD_MESSAGE);
		}
	}
	if (sources.length > 0) {
		await conn
			.update(roleSlots)
			.set({ speechId: null })
			.where(
				inArray(
					roleSlots.id,
					sources.map((source) => source.id),
				),
			);
	}

	// Conditional UPDATE is the last-line race guard (ADR-0005): only one writer
	// can flip an open, unassigned, speech-free slot. A concurrent attach/claim
	// that already took the slot leaves zero rows here → we reject rather than
	// silently clobbering the winner.
	const updated = await conn
		.update(roleSlots)
		.set({
			assignedMemberId: membership.id,
			status: "claimed",
			claimedAt: new Date(),
			speechId: args.speechId,
		})
		.where(
			and(
				eq(roleSlots.id, args.slotId),
				eq(roleSlots.status, "open"),
				isNull(roleSlots.assignedMemberId),
				isNull(roleSlots.speechId),
			),
		)
		.returning({ id: roleSlots.id });
	if (updated.length === 0) {
		throw new Error("That speaker slot was just claimed by someone else.");
	}

	await closeCoverRequest(conn, args.slotId, { memberId: membership.id });

	// Same self-only rule as claimSlot/reassignSlotCore (#212): scheduling a
	// speech into an open slot for YOURSELF (actor === the speech owner's
	// membership in this club) records you as coming; an admin scheduling
	// someone else's speech must not speak for that member.
	await markComingOnSelfClaim(conn, {
		memberId: membership.id,
		actorMemberId: args.actorMemberId,
		meetingId: slot.meetingId,
		clubId: slot.clubId,
	});

	await logActivity(conn, {
		clubId: slot.clubId,
		actorMemberId: args.actorMemberId,
		action: "claim",
		targetType: "slot",
		targetId: args.slotId,
		detail: { memberId: membership.id, speechId: args.speechId },
	});

	return { clubId: slot.clubId, assignedMemberId: membership.id };
}
