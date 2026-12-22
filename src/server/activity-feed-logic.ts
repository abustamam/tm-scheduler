// Activity-feed DB logic, split out from the createServerFn wrapper in
// `activity-feed.ts` for the same reason as `members-logic.ts`: `activity-feed.ts`
// is imported by the client activity route (for `listActivity`), so a plain
// db-touching export sitting beside the server fn would drag `#/db` → `pg` →
// `Buffer` into the browser bundle. Keeping `loadActivity` here (never imported
// by client code) keeps `pg` server-side. See `members-logic.ts`.
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import {
	activityLog,
	meetings,
	members,
	roleDefinitions,
	roleSlots,
} from "#/db/schema";
import { GUEST_CROSS_CLUB_LINK_CHANGE } from "#/lib/activity-format";

export const listActivitySchema = z.object({
	clubId: z.string().uuid(),
	meetingId: z.string().uuid().optional(),
	actorMemberId: z.string().uuid().optional(),
	limit: z.number().int().positive().max(500).optional(),
});
export type ListActivityInput = z.infer<typeof listActivitySchema>;

export interface ActivityEntry {
	id: string;
	action: string;
	createdAt: Date;
	actorName: string | null;
	/**
	 * The kind of thing `targetId` points at. Kept in step with
	 * `ActivityInput["targetType"]` in `activity.ts`, which is what the WRITE side
	 * enforces, and with the vocabulary comment on `activity_log.target_type`.
	 *
	 * "scoreboard" is a `dcp_scoreboards` row (#690). It is listed because the cast
	 * below is unchecked, so a value missing here is not a type error — it is a
	 * silent lie, and a test writing a DCP entry then has to spell it "member" to
	 * compile, which is how a fixture comes to disagree with what ships.
	 *
	 * Widening this changes NO behaviour: every consumer compares with `===`
	 * against "slot" / "meeting" / "member", so a scoreboard row resolves to no
	 * role, no meeting and no link, which is the correct rendering for it.
	 *
	 * Known gap, pre-dating #690 and left alone deliberately: "club" (#495) ships
	 * today and is still absent from this union.
	 */
	targetType: "slot" | "meeting" | "member" | "scoreboard";
	roleName: string | null;
	meetingId: string | null;
	meetingScheduledAt: Date | null;
	/** claim/reassign → new assignee; member_add → added name */
	subjectName: string | null;
	/** reassign/release → displaced assignee (see slots.ts detail.fromMemberId) */
	fromName: string | null;
	/** meeting_edit → agenda-structure change (speaker_added | speaker_removed | speaker_reordered | evaluator_reordered | role_added | role_removed | template_sync | role_disabled | role_enabled | digital_voting_disabled | digital_voting_enabled); tt_speaker_remove → the deleted time as `m:ss` (absent when there was none); tt_speaker_move → "up" | "down" */
	change: string | null;
	/** plan_set → the rung set ("reached_out" | "coming" | "not_coming"), or
	 *  null when the row was cleared back to "no answer". */
	status: string | null;
	/**
	 * member_merge → the guest's name when the entry is a guest↔member LINK
	 * (#635) rather than a member↔member merge, else null.
	 *
	 * Both write `member_merge`, deliberately: the action already exists on the
	 * enum, so reusing it needs no migration. This field is what tells them
	 * apart for display — without it the feed reads "merged a duplicate member"
	 * for something that merged nothing.
	 */
	guestName: string | null;
	/**
	 * member_merge → true when this entry is a guest↔member link or its
	 * reversal. This, not `guestName`, is the discriminator: the name is
	 * display text, and branching display on display text means a blank one
	 * silently falls back to the member↔member wording.
	 */
	guestLink: boolean;
	/**
	 * member_merge → true when this entry is a cross-club guest link (#1175,
	 * `detail.change === "guest_cross_club_link"`). `guestLink` stays false for it:
	 * that is the guest↔member link of #635, a different event. Optional so a
	 * hand-built entry that predates it still type-checks; `loadActivity` always
	 * sets it.
	 */
	crossClubLink?: boolean;
	/** member_merge → set when the entry REVERSED a link (#635). */
	unlinked: boolean;
}

type LogDetail = {
	memberId?: string;
	fromMemberId?: string;
	name?: string;
	change?: string;
	status?: string | null;
	/** #635 guest↔member link: set on the link, and on its reversal. */
	guestName?: string;
	fromGuestId?: string;
	unlinkedGuestId?: string;
};

/**
 * Read + enrich the activity log for a club (newest first), optionally filtered
 * by meeting and/or actor member. Plain function (no auth, no request context)
 * so it is directly testable; `listActivity` wraps it with the VPE-only guard.
 */
export async function loadActivity(
	input: ListActivityInput,
): Promise<ActivityEntry[]> {
	const where = [eq(activityLog.clubId, input.clubId)];
	if (input.actorMemberId) {
		where.push(eq(activityLog.actorMemberId, input.actorMemberId));
	}
	if (input.meetingId) {
		// A meeting's activity = the meeting itself (availability actions) plus
		// its slots (slot actions). member_add etc. (no meeting) are excluded.
		const slotIds = (
			await db
				.select({ id: roleSlots.id })
				.from(roleSlots)
				.where(eq(roleSlots.meetingId, input.meetingId))
		).map((s) => s.id);
		where.push(inArray(activityLog.targetId, [input.meetingId, ...slotIds]));
	}

	const rows = await db
		.select()
		.from(activityLog)
		.where(and(...where))
		.orderBy(desc(activityLog.createdAt))
		.limit(input.limit ?? 200);

	// Batch-resolve every id the rows reference.
	const memberIds = new Set<string>();
	const slotIds = new Set<string>();
	const meetingIds = new Set<string>();
	for (const r of rows) {
		if (r.actorMemberId) memberIds.add(r.actorMemberId);
		const d = (r.detail ?? {}) as LogDetail;
		if (d.memberId) memberIds.add(d.memberId);
		if (d.fromMemberId) memberIds.add(d.fromMemberId);
		if (r.targetType === "slot" && r.targetId) slotIds.add(r.targetId);
		if (r.targetType === "member" && r.targetId) memberIds.add(r.targetId);
		if (r.targetType === "meeting" && r.targetId) meetingIds.add(r.targetId);
	}

	// Every enrichment lookup below is scoped to THIS club (#396). A row's
	// `target_id` / `detail` ids are just numbers on a row: a legacy row (or a
	// direct insert) in club A's feed can name club B's slot, meeting or member,
	// and an unscoped lookup would render B's role name, B's meeting date or B's
	// member name to A's officers, who have no business seeing any of it.
	// Anything out of club resolves to null, which the UI renders as "Someone" /
	// no role / no date — the honest answer.
	const slotRows = slotIds.size
		? await db
				.select({
					id: roleSlots.id,
					meetingId: roleSlots.meetingId,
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
						eq(meetings.clubId, input.clubId),
						inArray(roleSlots.id, [...slotIds]),
					),
				)
		: [];
	// Safe to widen the meeting set with these: they came back club-scoped.
	for (const s of slotRows) meetingIds.add(s.meetingId);

	const memberRows = memberIds.size
		? await db
				.select({ id: members.id, name: members.name })
				.from(members)
				.where(
					and(
						eq(members.clubId, input.clubId),
						inArray(members.id, [...memberIds]),
					),
				)
		: [];
	const meetingRows = meetingIds.size
		? await db
				.select({ id: meetings.id, scheduledAt: meetings.scheduledAt })
				.from(meetings)
				.where(
					and(
						eq(meetings.clubId, input.clubId),
						inArray(meetings.id, [...meetingIds]),
					),
				)
		: [];

	const memberName = new Map(memberRows.map((m) => [m.id, m.name]));
	const slotInfo = new Map(slotRows.map((s) => [s.id, s]));
	const meetingAt = new Map(meetingRows.map((m) => [m.id, m.scheduledAt]));

	return rows.map((r): ActivityEntry => {
		const d = (r.detail ?? {}) as LogDetail;
		const slot =
			r.targetType === "slot" && r.targetId
				? slotInfo.get(r.targetId)
				: undefined;
		const meetingId =
			slot?.meetingId ?? (r.targetType === "meeting" ? r.targetId : null);
		return {
			id: r.id,
			action: r.action,
			createdAt: r.createdAt,
			actorName: r.actorMemberId
				? (memberName.get(r.actorMemberId) ?? null)
				: null,
			targetType: r.targetType as ActivityEntry["targetType"],
			roleName: slot?.roleName ?? null,
			meetingId: meetingId ?? null,
			meetingScheduledAt: meetingId ? (meetingAt.get(meetingId) ?? null) : null,
			subjectName: d.memberId
				? (memberName.get(d.memberId) ?? null)
				: (d.name ?? null),
			fromName: d.fromMemberId
				? (memberName.get(d.fromMemberId) ?? null)
				: null,
			change: d.change ?? null,
			status: d.status ?? null,
			guestName: d.guestName ?? null,
			guestLink: Boolean(d.fromGuestId || d.unlinkedGuestId),
			crossClubLink: d.change === GUEST_CROSS_CLUB_LINK_CHANGE,
			unlinked: Boolean(d.unlinkedGuestId),
		};
	});
}
