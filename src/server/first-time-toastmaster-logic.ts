// "Who is doing a role for the first time here?" (#1481, generalised in #1679).
// A pure query over `role_slots`, which is the history ("who has done what" is
// a query over slots of past meetings). In a `*-logic.ts` so integration tests
// call the real code and the client never imports it (server-bundle rule).
import { and, asc, count, eq, inArray, isNotNull, lt, ne } from "drizzle-orm";
import { db } from "#/db";
import { meetings, members, roleDefinitions, roleSlots } from "#/db/schema";
import { deriveMeetingRoleFlags, TMOD_ROLE_KEY } from "#/lib/meeting-roles";
import { greetingName } from "#/lib/person-name";
import { contactKey, loadHolderContacts } from "./meeting-contacts-logic";

/**
 * Earlier, non-cancelled meetings a club needs in the app before anyone is
 * flagged. #1495 imports no past role history, so a club that just moved over
 * would otherwise see every veteran flagged as a first-timer.
 */
export const FIRST_TIME_MIN_EARLIER_MEETINGS = 4;

export interface FirstTimeRoleHolder {
	memberId: string;
	name: string;
	/** What to greet them by; never blank. */
	preferredName: string;
	/** E.164-ish, or null. Always null for the Toastmaster (not an officer); see `firstTimeRoleHoldersFor`. */
	phone: string | null;
	/** `role_definitions.key` when set, else the definition id. */
	roleIdentity: string;
	/** The definition's key, or null for a club-made role. */
	roleKey: string | null;
	roleName: string;
	/** Wording: "first speech here" rather than "first time in a role". */
	isSpeaker: boolean;
	/** The Toastmaster keeps its script-specific draft. */
	isToastmaster: boolean;
	/** This meeting's slots of that role the member holds (the roles-list marker). */
	slotIds: string[];
}

/** A role's identity: its key when set, else its definition id. */
function roleIdentity(key: string | null, defId: string): string {
	return key ?? defId;
}

/** The (member, role) key BOTH sides of the held-before comparison use. */
function candidateId(
	memberId: string | null,
	key: string | null,
	defId: string,
): string {
	return `${memberId}|${roleIdentity(key, defId)}`;
}

/**
 * One entry per (member, role) on this meeting where the member has never held
 * that role at this club before; empty until the club has
 * `FIRST_TIME_MIN_EARLIER_MEETINGS` earlier meetings.
 *
 * "Held before" means a `role_slots` row, claimed or confirmed, with the same
 * role identity (key, else definition id) and member at a meeting of the SAME
 * club (a `members` row belongs to one club, so matching the member id IS the
 * same-club condition), scheduled EARLIER than this one and not cancelled. A
 * cancelled meeting, a later meeting and another club's meetings do not count.
 * A guest-held slot never qualifies (stored as `assigned_guest_id`). Several
 * slots of one role give one entry.
 */
export async function firstTimeRoleHolders(
	meetingId: string,
): Promise<FirstTimeRoleHolder[]> {
	const meeting = await db.query.meetings.findFirst({
		where: eq(meetings.id, meetingId),
		columns: { clubId: true, scheduledAt: true, status: true },
	});
	if (!meeting || meeting.status === "cancelled") return [];

	const [earlierMeetings] = await db
		.select({ n: count() })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, meeting.clubId),
				lt(meetings.scheduledAt, meeting.scheduledAt),
				ne(meetings.status, "cancelled"),
			),
		);
	if ((earlierMeetings?.n ?? 0) < FIRST_TIME_MIN_EARLIER_MEETINGS) return [];

	const here = await db
		.select({
			slotId: roleSlots.id,
			memberId: roleSlots.assignedMemberId,
			defId: roleDefinitions.id,
			key: roleDefinitions.key,
			roleName: roleDefinitions.name,
			isSpeaker: roleDefinitions.isSpeakerRole,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				eq(roleSlots.meetingId, meetingId),
				isNotNull(roleSlots.assignedMemberId),
			),
		)
		.orderBy(asc(roleDefinitions.sortOrder), asc(roleSlots.slotIndex));

	const candidates = new Map<
		string,
		{
			memberId: string;
			identity: string;
			key: string | null;
			roleName: string;
			isSpeaker: boolean;
			slotIds: string[];
		}
	>();
	for (const r of here) {
		if (!r.memberId) continue;
		const identity = roleIdentity(r.key, r.defId);
		const id = candidateId(r.memberId, r.key, r.defId);
		const found = candidates.get(id);
		if (found) found.slotIds.push(r.slotId);
		else
			candidates.set(id, {
				memberId: r.memberId,
				identity,
				key: r.key,
				roleName: r.roleName,
				isSpeaker: r.isSpeaker,
				slotIds: [r.slotId],
			});
	}

	const memberIds = [
		...new Set([...candidates.values()].map((c) => c.memberId)),
	];
	const past = await db
		.select({
			memberId: roleSlots.assignedMemberId,
			defId: roleDefinitions.id,
			key: roleDefinitions.key,
		})
		.from(roleSlots)
		.innerJoin(meetings, eq(meetings.id, roleSlots.meetingId))
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.where(
			and(
				inArray(roleSlots.assignedMemberId, memberIds),
				lt(meetings.scheduledAt, meeting.scheduledAt),
				ne(meetings.status, "cancelled"),
			),
		);
	const held = new Set(
		past.map((p) => candidateId(p.memberId, p.key, p.defId)),
	);
	const firsts = [...candidates.entries()]
		.filter(([id]) => !held.has(id))
		.map(([, c]) => c);

	// `members.name`, the same column the roster and `loadHolderContacts` read,
	// so one page cannot show this person under two names.
	const people = await db
		.select({ id: members.id, name: members.name })
		.from(members)
		.where(
			and(inArray(members.id, memberIds), eq(members.clubId, meeting.clubId)),
		);
	const nameById = new Map(people.map((p) => [p.id, p.name]));
	const contacts = await loadHolderContacts(meeting.clubId, memberIds, []);

	const out: FirstTimeRoleHolder[] = [];
	for (const c of firsts) {
		const name = nameById.get(c.memberId);
		if (name === undefined) continue;
		const contact = contacts.get(contactKey("member", c.memberId));
		out.push({
			memberId: c.memberId,
			name,
			preferredName: greetingName({
				name,
				preferredName: contact?.preferredName,
			}),
			phone: contact?.phone ?? null,
			roleIdentity: c.identity,
			roleKey: c.key,
			roleName: c.roleName,
			isSpeaker: c.isSpeaker,
			isToastmaster: c.key === TMOD_ROLE_KEY,
			slotIds: c.slotIds,
		});
	}
	return out;
}

/**
 * The payload's field, and the ONE policy for who gets it (#1481, #1679,
 * #1686):
 *  - a viewer who manages the club gets the whole list, phone included;
 *  - an active member (not an officer) who holds THIS meeting's Toastmaster
 *    slot gets it without their own entry and with every phone set to null
 *    here, so the payload never carries a contact field for them;
 *  - everyone else (plain member, guest, signed out) gets null, and the query
 *    does not run.
 * `nonOfficerMemberId` is the viewer's active member row in this club, read
 * only on the non-officer path (null for an officer, a guest, signed out).
 */
export async function firstTimeRoleHoldersFor(
	meetingId: string,
	canManage: boolean,
	nonOfficerMemberId: string | null,
	slots: Parameters<typeof deriveMeetingRoleFlags>[0],
): Promise<FirstTimeRoleHolder[] | null> {
	if (canManage) return firstTimeRoleHolders(meetingId);
	if (
		nonOfficerMemberId === null ||
		!deriveMeetingRoleFlags(slots, nonOfficerMemberId).isTmod
	)
		return null;
	return (await firstTimeRoleHolders(meetingId))
		.filter((h) => h.memberId !== nonOfficerMemberId)
		.map((h) => ({ ...h, phone: null }));
}
