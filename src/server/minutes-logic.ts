// Meeting-minutes DB logic (ADR-0014 / #152), split out from `minutes.ts` (a
// createServerFn module the guard test forbids from exporting db-touching
// functions). Integration-testable by mocking `#/db`.
//
// Minutes are a record OVER the `meetings` row: attendance, Table Topics
// speakers, and awards. Every assignee is a member XOR a guest (mirroring
// `role_slots`), enforced by DB check constraints. All mutations here trust the
// caller's admin gate (the server fn calls `requireClubRole(..., ["admin"])`).
import { and, asc, desc, eq, isNotNull, lt, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db } from "#/db";
import {
	clubs,
	guests,
	meetingAttendance,
	meetingAwards,
	meetings,
	meetingTimings,
	members,
	people,
	roleDefinitions,
	roleSlots,
	speeches,
	tableTopicsSpeakers,
} from "#/db/schema";
import {
	type AttendanceMode,
	availableAttendanceModes,
	modeForStatus,
	ONLINE_UNAVAILABLE_MESSAGE,
} from "#/lib/attendance-mode";
import { type GuestKind, guestKindCaption } from "#/lib/guest-profile";
import {
	ATTENDANCE_BEFORE_MEETING_MESSAGE,
	meetingDateReached,
} from "#/lib/meeting-lifecycle";
import { toStoredPhone } from "#/lib/phone";
import { writeInKey, writeInNameSchema } from "#/lib/write-in-limits";
import type { MinutesActionItems } from "./action-items-logic";
import { loadActionItemsForMinutes } from "./action-items-logic";
import {
	isMemberNotComing,
	isMemberUnavailable,
	lockMemberAttendance,
} from "./attendance-plan-logic";
import {
	type ReleasedSlot,
	releaseHeldSlotsForRecord,
} from "./availability-logic";
import {
	type AwardCandidate,
	disqualificationFor,
	loadAwardCandidates,
	loadDisqualifications,
} from "./award-candidates-logic";
import { loadClubDefaultCountryCode } from "./clubs-logic";
import { keyShareGuests } from "./guest-key-share";
import { findGuestForContact } from "./guest-pipeline-logic";
import { createGuestRecord } from "./guests-logic";
import { lockMembershipsAgainstMerge } from "./membership-merge-lock";

export type AttendanceStatus = "present" | "absent" | "excused";
export type AwardCategory =
	| "best_speaker"
	| "best_evaluator"
	| "best_table_topics";

/** The award categories, in display order. */
export const AWARD_CATEGORIES = [
	"best_speaker",
	"best_evaluator",
	"best_table_topics",
] as const satisfies readonly AwardCategory[];

/** Contact fields for a brand-new club guest (name required, contact optional). */
export type NewGuestInput = {
	name: string;
	email?: string | null;
	phone?: string | null;
};

/** The member's own preferred name, else their person's (mirrors `memberGoesBy`
 *  in meeting-contacts-logic.ts; the member's own wins). */
const memberPreferredName = sql<
	string | null
>`coalesce(${members.preferredName}, ${people.preferredName})`;

export interface MinutesMemberRow {
	memberId: string;
	name: string;
	/** The member's own preferred name, else their person's, else null (#1332).
	 *  Optional: an offline snapshot saved before #1332 lacks it; the server always sends it. */
	preferredName?: string | null;
	/**
	 * The saved attendance status, or `null` when nobody has recorded one yet —
	 * "unmarked" (#218). Unmarked is the absence of a record, NOT a synonym for
	 * absent: consumers (chips, PDF, exports) must treat it as "not recorded".
	 */
	status: AttendanceStatus | null;
	/**
	 * In the room or on the call (#1049). ABSENT (or `null`) when not recorded —
	 * every row from before #1049, and any row that is not `present`;
	 * `loadMinutes` omits the key rather than writing null. OPTIONAL on the
	 * type for the reason `MinutesData.timings` is: the offline snapshot is an
	 * unversioned `MinutesData` from an earlier deploy, so absent must read as
	 * `null`, never as either value.
	 */
	mode?: AttendanceMode | null;
	/**
	 * Holds a role slot on this meeting. Informational only — it does NOT imply
	 * presence and never pre-fills attendance (#218).
	 */
	hasRole: boolean;
}

export interface MinutesGuestRow {
	guestId: string;
	name: string;
	/**
	 * Pre-listed because they TOOK PART — they hold a role slot or spoke at Table
	 * Topics (#374) — rather than being explicitly added as present. There is no
	 * attendance row behind such a guest, so the UI hides their remove button.
	 */
	fromRole: boolean;
	/** In the room or on the call (#1049); `null`/absent = not recorded. A
	 *  `fromRole` guest has no attendance row, so theirs is always `null` until
	 *  an officer sets it (which creates the row). Optional — see
	 *  `MinutesMemberRow.mode`. */
	mode?: AttendanceMode | null;
	/**
	 * The guest's kind caption (#1080) — "Visiting Toastmaster, Downtown
	 * Toastmasters" — from `guestKindCaption`, the one formatter the minutes and
	 * VP Membership share (the agenda stopped captioning in #1208), so the
	 * roll-mode Guests group and the minutes describe a guest alike. Held to
	 * ONE line here (see `oneLineGuestCaption`), so every reader gets the same
	 * string. A Visitor has no caption, and `loadMinutes` OMITS the key rather
	 * than writing null, the way it does `mode`. Optional for the reason `mode`
	 * is: the offline snapshot is an unversioned `MinutesData` from an earlier
	 * deploy, and a row without the key must render with no caption.
	 */
	caption?: string | null;
}

export interface MinutesTableTopicsRow {
	id: string;
	memberId: string | null;
	guestId: string | null;
	name: string;
	isGuest: boolean;
	sortOrder: number;
}

export interface MinutesAwardRow {
	category: AwardCategory;
	memberId: string | null;
	guestId: string | null;
	/** Resolved winner name, or null when the award is unset. */
	name: string | null;
	isGuest: boolean;
}

/**
 * One recorded time (#730), joined to what it is about.
 *
 * Carries the marks it was measured against and NOT a verdict. The verdict is
 * derived at render, through `timingVerdict` (`#/lib/timing-verdict`), so the
 * minutes screen and the minutes PDF cannot answer "did that qualify"
 * differently — and so a stored answer cannot outlive the rule that produced
 * it. See that module's header.
 */
export interface MinutesTimingRow {
	/** Null on a Table Topics speaker's row (#1696): exactly one subject. */
	slotId: string | null;
	/** The Table Topics speaker timed, null on a slot row. OPTIONAL with the two
	 *  window fields because an offline snapshot written by an earlier deploy
	 *  has none of them; absent reads as null. */
	tableTopicsSpeakerId?: string | null;
	/** The club's Table Topics window in force when measured, in seconds. Set on
	 *  a Table Topics row only. */
	windowMinSeconds?: number | null;
	windowMaxSeconds?: number | null;
	roleName: string;
	/** The slot's holder, or null for an unassigned slot somebody timed anyway. */
	assigneeName: string | null;
	isGuest: boolean;
	elapsedSeconds: number;
	markGreen: number | null;
	/** OPTIONAL: a snapshot from before #1771 has none; absent reads as null
	 *  (the pill then says "No window set"). Null on a Table Topics row. */
	markYellow?: number | null;
	markRed: number | null;
}

export interface MinutesProgramRow {
	slotId: string;
	roleName: string;
	category: string;
	assigneeName: string | null;
	isGuest: boolean;
	speechTitle: string | null;
}

/** The member/guest ids eligible to win one award category (#170). */
export interface AwardEligible {
	memberIds: string[];
	guestIds: string[];
}

export interface MinutesData {
	meetingId: string;
	clubId: string;
	members: MinutesMemberRow[];
	guests: MinutesGuestRow[];
	tableTopicsSpeakers: MinutesTableTopicsRow[];
	awards: MinutesAwardRow[];
	/**
	 * Per-award eligible participants (#170): who actually took that role this
	 * meeting — Best Speaker → speaker-slot holders, Best Evaluator →
	 * evaluator-slot holders, Best Table Topics → the Table Topics speakers. The
	 * award pickers scope to these; empty sets mean "no in-app participants
	 * recorded" and the UI falls back to the full roster.
	 */
	awardEligible: Record<AwardCategory, AwardEligible>;
	/**
	 * Club action items as of THIS meeting (#529) — open at the meeting instant,
	 * plus what closed since the previous one. Reconstructed from timestamps, so
	 * a past meeting's minutes render identically however long afterwards they
	 * are generated. Never reaches an anonymous visitor: the whole `MinutesData`
	 * is null unless the loader ran behind the shell gate.
	 */
	actionItems: MinutesActionItems;
	/**
	 * The times the Timer measured (#730), in agenda order. Empty when the club
	 * did not use the stopwatch, which is the common case and the reason the
	 * PDF's section is OMITTED rather than rendered empty.
	 *
	 * OPTIONAL on the type, and that is not laziness. The offline minutes
	 * snapshot in IndexedDB is an unversioned `MinutesData` written by a PREVIOUS
	 * deploy and handed back by `readSnapshot` with no shape check, so the first
	 * offline load after this release has no `timings` key at all. `actionItems`
	 * learned that the hard way — a missing key there white-screened the whole
	 * minutes page for the secretary who had just lost signal mid-meeting, which
	 * is the one case the offline queue exists for. Every consumer must treat
	 * absent as empty.
	 */
	timings?: MinutesTimingRow[];
	counts: {
		present: number;
		absent: number;
		excused: number;
		/** Members with no saved attendance record (#218) — not recorded, not absent. */
		unmarked: number;
		guests: number;
	};
}

/**
 * Whether this meeting offers "online" (#1680): the one read of `join_url` the
 * server writers and the connector share, through `availableAttendanceModes`.
 * Throws when the meeting is gone.
 */
export async function meetingOnlineAvailable(
	database: DbOrTx,
	meetingId: string,
): Promise<boolean> {
	const [row] = await database
		.select({ joinUrl: meetings.joinUrl })
		.from(meetings)
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (!row) throw new Error("Meeting not found.");
	return availableAttendanceModes(row).includes("online");
}

/**
 * Refuse a write of `mode: "online"` for a meeting with no video link (#1680):
 * the roll menu never offers it, and this is the one place the server enforces
 * the same rule (`availableAttendanceModes`). Only a NEW "online" is refused; a
 * stored one on a meeting that lost its link is never touched. Reads nothing
 * for any other mode.
 */
export async function assertModeAvailable(
	meetingId: string,
	mode: AttendanceMode | null | undefined,
	database: DbOrTx = db,
): Promise<void> {
	if (mode !== "online") return;
	if (!(await meetingOnlineAvailable(database, meetingId))) {
		throw new Error(ONLINE_UNAVAILABLE_MESSAGE);
	}
}

/** Resolve the club that owns a meeting (throws when the meeting is gone). */
export async function getMeetingClubId(
	meetingId: string,
	/** A caller's transaction, so the read does not take a second pool
	 *  connection while that transaction holds one (#1256). */
	database: DbOrTx = db,
): Promise<string> {
	const [row] = await database
		.select({ clubId: meetings.clubId })
		.from(meetings)
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (!row) throw new Error("Meeting not found.");
	return row.clubId;
}

/**
 * Reject an attendance write before the meeting's club-local DAY has arrived.
 *
 * Attendance is the RECORD of who was in the room. Nothing about a meeting that
 * has not happened can produce one, and the row is not inert: `meeting_attendance`
 * feeds the minutes PDF, the minutes email and the reporting derivations, so a
 * future-dated row is a false fact that propagates. Who is EXPECTED is the
 * separate planned-attendance question (CONTEXT.md), reached through its own
 * seam — deliberately not named here, so this module stays out of that store's
 * offender list.
 *
 * `meetingDateReached`, NOT `isMeetingOver`. Over is `meetingDatePassed` —
 * strictly BEFORE today — which would block roll call at the meeting itself,
 * i.e. exactly when it is taken. Day granularity in the club's timezone is also
 * what already decides whether a meeting can be completed at all ("a future
 * meeting cannot be locked"), so recording the record and closing it now sit on
 * one axis instead of two.
 *
 * The guest path already held this rule (`guest-pipeline-logic.ts` records a
 * visit only while a meeting is in progress, "so a future-dated attendance row
 * is" impossible). The officer path never got it: `gateAdmin` checks who you
 * are and says nothing about when. This closes that asymmetry.
 */
export async function assertAttendanceRecordable(
	meetingId: string,
): Promise<void> {
	const [row] = await db
		.select({
			scheduledAt: meetings.scheduledAt,
			timezone: clubs.timezone,
		})
		.from(meetings)
		.innerJoin(clubs, eq(clubs.id, meetings.clubId))
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (!row) throw new Error("Meeting not found.");
	if (!meetingDateReached(row.scheduledAt, row.timezone)) {
		throw new Error(ATTENDANCE_BEFORE_MEETING_MESSAGE);
	}
}

/** The meeting's lifecycle status — drives member read-only visibility. */
export async function getMeetingStatus(
	meetingId: string,
): Promise<"scheduled" | "cancelled" | "completed"> {
	const [row] = await db
		.select({ status: meetings.status })
		.from(meetings)
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (!row) throw new Error("Meeting not found.");
	return row.status;
}

/**
 * `MinutesGuestRow.caption` (#1080): `guestKindCaption` held to one line.
 *
 * NOT a second formatter — the words are `guestKindCaption`'s, and only the
 * whitespace is touched. A home club is free text and may carry line breaks
 * (#1081), and this string sits inside a badge that is one line by design.
 * Done HERE, where the row is built, so the rail, the offline snapshot and
 * anything else reading the row get the identical string. Null for a Visitor,
 * and for a caption that collapses to nothing.
 */
function oneLineGuestCaption(
	kind: GuestKind | null,
	homeClub: string | null,
): string | null {
	if (kind == null) return null;
	const caption = guestKindCaption(kind, homeClub)?.replace(/\s+/g, " ").trim();
	return caption || null;
}

/** The award rows with their display name resolved. ONE derivation for the
 *  minutes and the in-room reveal (#1654), so the coalesce below cannot drift. */
async function selectAwardRows(meetingId: string) {
	const awMember = alias(members, "aw_member");
	const awGuest = alias(guests, "aw_guest");
	return await db
		.select({
			category: meetingAwards.category,
			memberId: meetingAwards.memberId,
			guestId: meetingAwards.guestId,
			writeInName: meetingAwards.writeInName,
			// The write-in name is part of the COALESCE, not a field the callers
			// have to know about (#582). A write-in winner has neither join row, so
			// without it `name` comes back null and the award renders blank on the
			// minutes, the emailed minutes, the minutes PDF and the printed awards
			// beat — all four read this one derivation, which is why fixing it here
			// covers them and why leaving it would have been silent on all four.
			name: sql<
				string | null
			>`coalesce(${awMember.name}, ${awGuest.name}, ${meetingAwards.writeInName})`,
		})
		.from(meetingAwards)
		.leftJoin(awMember, eq(awMember.id, meetingAwards.memberId))
		.leftJoin(awGuest, eq(awGuest.id, meetingAwards.guestId))
		.where(eq(meetingAwards.meetingId, meetingId));
}

/** Each confirmed award's category and display name (member, guest or write-in
 *  name; null when none resolves). The reveal (#1654) reads this too. */
export async function selectAwardWinners(
	meetingId: string,
): Promise<{ category: AwardCategory; name: string | null }[]> {
	const rows = await selectAwardRows(meetingId);
	return rows.map((r) => ({ category: r.category, name: r.name }));
}

/**
 * Load a meeting's minutes: the active-member roster each with a presence
 * status (the saved attendance row, or `null` — "unmarked" — when none exists;
 * holding a role slot never infers presence, #218), the present guests
 * (explicitly added, or pre-listed because they took part — a role slot or a
 * Table Topics turn, #374), the ordered Table Topics speakers, and the three
 * awards. Members who went inactive after being recorded still appear (the
 * saved row is a snapshot).
 */
export async function loadMinutes(meetingId: string): Promise<MinutesData> {
	const clubId = await getMeetingClubId(meetingId);

	// Active roster (the editable attendance list).
	const activeMembers = await db
		.select({
			id: members.id,
			name: members.name,
			preferredName: memberPreferredName,
		})
		.from(members)
		.innerJoin(people, eq(people.id, members.personId))
		.where(and(eq(members.clubId, clubId), eq(members.status, "active")))
		.orderBy(asc(members.name));

	// Saved member attendance rows (a snapshot — may reference an inactive member).
	const savedMemberRows = await db
		.select({
			memberId: meetingAttendance.memberId,
			status: meetingAttendance.status,
			mode: meetingAttendance.mode,
			name: members.name,
			preferredName: memberPreferredName,
		})
		.from(meetingAttendance)
		.innerJoin(members, eq(members.id, meetingAttendance.memberId))
		.innerJoin(people, eq(people.id, members.personId))
		.where(
			and(
				eq(meetingAttendance.meetingId, meetingId),
				isNotNull(meetingAttendance.memberId),
			),
		);
	const savedByMember = new Map(
		savedMemberRows.map((r) => [r.memberId as string, r]),
	);

	// Role-slot holders on this meeting (member + guest), for the informational
	// `hasRole` flag, the pre-listed guests, and the award eligibility sets (via
	// the role's category — speaker/evaluator). Holding a slot never sets
	// attendance (#218).
	const slotRows = await db
		.select({
			memberId: roleSlots.assignedMemberId,
			guestId: roleSlots.assignedGuestId,
			guestName: guests.name,
			// A guest holder's kind and home club (#1046), read only to build
			// the row's `caption` (#1080) and never carried on it.
			guestKind: guests.kind,
			guestHomeClub: guests.homeClub,
			category: roleDefinitions.category,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.leftJoin(guests, eq(guests.id, roleSlots.assignedGuestId))
		.where(eq(roleSlots.meetingId, meetingId));
	const roleMemberIds = new Set(
		slotRows.map((r) => r.memberId).filter((x): x is string => x != null),
	);
	const roleGuests = new Map<
		string,
		{ name: string; caption: string | null }
	>();
	for (const r of slotRows) {
		if (r.guestId)
			roleGuests.set(r.guestId, {
				name: r.guestName ?? "Guest",
				caption: oneLineGuestCaption(r.guestKind, r.guestHomeClub),
			});
	}

	// Build the member attendance list: active roster ∪ any snapshotted member.
	const memberRows = new Map<string, MinutesMemberRow>();
	for (const m of activeMembers) {
		const saved = savedByMember.get(m.id);
		memberRows.set(m.id, {
			memberId: m.id,
			name: m.name,
			preferredName: m.preferredName,
			// No saved record ⇒ unmarked (null). Never inferred from a role slot (#218).
			status: saved?.status ?? null,
			// Read as stored, and carried only when recorded: NULL is ABSENT on
			// the row, never guessed (#1049).
			...(saved?.mode ? { mode: saved.mode } : {}),
			hasRole: roleMemberIds.has(m.id),
		});
	}
	for (const r of savedMemberRows) {
		const id = r.memberId as string;
		if (!memberRows.has(id)) {
			memberRows.set(id, {
				memberId: id,
				name: r.name,
				preferredName: r.preferredName,
				status: r.status,
				...(r.mode ? { mode: r.mode } : {}),
				hasRole: roleMemberIds.has(id),
			});
		}
	}
	const memberList = [...memberRows.values()].sort((a, b) =>
		a.name.localeCompare(b.name),
	);

	// Saved guest attendance rows — the explicitly-present guests.
	const savedGuestRows = await db
		.select({
			guestId: meetingAttendance.guestId,
			name: guests.name,
			mode: meetingAttendance.mode,
			// Read only to build `caption` (#1080); not carried on the row.
			kind: guests.kind,
			homeClub: guests.homeClub,
		})
		.from(meetingAttendance)
		.innerJoin(guests, eq(guests.id, meetingAttendance.guestId))
		.where(
			and(
				eq(meetingAttendance.meetingId, meetingId),
				isNotNull(meetingAttendance.guestId),
			),
		);

	// Table Topics speakers (ordered) with resolved member/guest names.
	const ttMember = alias(members, "tt_member");
	const ttGuest = alias(guests, "tt_guest");
	const ttRows = await db
		.select({
			id: tableTopicsSpeakers.id,
			memberId: tableTopicsSpeakers.memberId,
			guestId: tableTopicsSpeakers.guestId,
			name: sql<string | null>`coalesce(${ttMember.name}, ${ttGuest.name})`,
			sortOrder: tableTopicsSpeakers.sortOrder,
			// A guest's kind and home club, read only for the Guests
			// group's `caption` (#1080); `MinutesTableTopicsRow` does not carry them.
			guestKind: ttGuest.kind,
			guestHomeClub: ttGuest.homeClub,
		})
		.from(tableTopicsSpeakers)
		.leftJoin(ttMember, eq(ttMember.id, tableTopicsSpeakers.memberId))
		.leftJoin(ttGuest, eq(ttGuest.id, tableTopicsSpeakers.guestId))
		.where(eq(tableTopicsSpeakers.meetingId, meetingId))
		.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));
	const ttList: MinutesTableTopicsRow[] = ttRows.map((r) => ({
		id: r.id,
		memberId: r.memberId,
		guestId: r.guestId,
		name: r.name ?? "Unknown",
		isGuest: r.guestId != null,
		sortOrder: r.sortOrder,
	}));
	const ttGuestCaptions = new Map<string, string | null>();
	for (const r of ttRows) {
		if (r.guestId)
			ttGuestCaptions.set(
				r.guestId,
				oneLineGuestCaption(r.guestKind, r.guestHomeClub),
			);
	}

	// Present guests: saved attendance rows ∪ guests who TOOK PART — holding a
	// role slot, or speaking at Table Topics (#374). A guest who only spoke at
	// Table Topics was previously missing from this list entirely. Participation
	// is flagged `fromRole` (the UI hides the remove button: the slot/topics row
	// is what lists them, so there is no attendance row to remove) and an explicit
	// attendance row always wins.
	//
	// `caption` (#1080) is carried only when the guest HAS one — a Visitor's key
	// is absent, never null — the way `mode` is, so a row for a Visitor is
	// byte-identical to the one this emitted before the field existed.
	const guestRows = new Map<string, MinutesGuestRow>();
	for (const g of savedGuestRows) {
		const caption = oneLineGuestCaption(g.kind, g.homeClub);
		guestRows.set(g.guestId as string, {
			guestId: g.guestId as string,
			name: g.name,
			fromRole: false,
			...(g.mode ? { mode: g.mode } : {}),
			...(caption ? { caption } : {}),
		});
	}
	for (const [guestId, { name, caption }] of roleGuests) {
		if (!guestRows.has(guestId)) {
			guestRows.set(guestId, {
				guestId,
				name,
				fromRole: true,
				...(caption ? { caption } : {}),
			});
		}
	}
	for (const t of ttList) {
		if (t.guestId && !guestRows.has(t.guestId)) {
			const caption = ttGuestCaptions.get(t.guestId) ?? null;
			guestRows.set(t.guestId, {
				guestId: t.guestId,
				name: t.name,
				fromRole: true,
				...(caption ? { caption } : {}),
			});
		}
	}
	const guestList = [...guestRows.values()].sort((a, b) =>
		a.name.localeCompare(b.name),
	);

	// Awards — always return all three categories, unset ones with name: null.
	const awRows = await selectAwardRows(meetingId);
	const awByCategory = new Map(awRows.map((r) => [r.category, r]));
	const awardList: MinutesAwardRow[] = AWARD_CATEGORIES.map((category) => {
		const row = awByCategory.get(category);
		return {
			category,
			memberId: row?.memberId ?? null,
			guestId: row?.guestId ?? null,
			name: row?.name ?? null,
			isGuest: row?.guestId != null,
		};
	});

	// Award eligibility (#170) now comes from the ONE derivation the public
	// ballot also reads (#510), so the two can't drift. Mapped back to the id-only
	// shape this payload has always exposed.
	const candidates = await loadAwardCandidates(meetingId);
	const toEligible = (list: AwardCandidate[]): AwardEligible => ({
		memberIds: list.filter((c) => c.kind === "member").map((c) => c.id),
		guestIds: list.filter((c) => c.kind === "guest").map((c) => c.id),
	});
	const awardEligible: Record<AwardCategory, AwardEligible> = {
		best_speaker: toEligible(candidates.best_speaker),
		best_evaluator: toEligible(candidates.best_evaluator),
		best_table_topics: toEligible(candidates.best_table_topics),
	};

	let present = 0;
	let absent = 0;
	let excused = 0;
	let unmarked = 0;
	for (const m of memberList) {
		if (m.status === "present") present++;
		else if (m.status === "excused") excused++;
		else if (m.status === "absent") absent++;
		else unmarked++;
	}

	// Action items pinned to this meeting's instant (#529). `previousMeetingAt`
	// bounds the "closed since we last met" list; null for a club's first
	// minutes, which opens that window at the beginning of time.
	const [thisMeeting] = await db
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(eq(meetings.id, meetingId))
		.limit(1);
	// Throw rather than defaulting. `new Date()` here would silently turn the
	// pinned reconstruction back into the live query this feature exists to
	// remove — a past meeting would render today's open list — and it would do it
	// without any test noticing. Unreachable today (`scheduled_at` is NOT NULL and
	// `getMeetingClubId` already resolved this row), which is exactly why the
	// failure mode has to be loud if a refactor ever makes it reachable.
	if (!thisMeeting) throw new Error("Meeting not found.");
	const meetingAt = thisMeeting.scheduledAt;
	const [previous] = await db
		.select({ scheduledAt: meetings.scheduledAt })
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, clubId),
				ne(meetings.status, "cancelled"),
				lt(meetings.scheduledAt, meetingAt),
			),
		)
		.orderBy(desc(meetings.scheduledAt))
		.limit(1);
	const actionItems = await loadActionItemsForMinutes({
		clubId,
		meetingAt,
		previousMeetingAt: previous?.scheduledAt ?? null,
	});

	// The Timer's measured times (#730). Read HERE rather than through a helper
	// in `timings-logic.ts`: that module owns the WRITE and the ladder that
	// admits it, and a read with no rule in it belongs beside the other minutes
	// reads. Ordered the way the Program section is, so the two sections of the
	// same document list the same meeting in the same order.
	const timingAssignee = alias(members, "timing_member");
	const timingGuest = alias(guests, "timing_guest");
	const timingRows = await db
		.select({
			slotId: meetingTimings.slotId,
			elapsedSeconds: meetingTimings.elapsedSeconds,
			markGreen: meetingTimings.markGreen,
			markYellow: meetingTimings.markYellow,
			markRed: meetingTimings.markRed,
			roleName: roleDefinitions.name,
			assigneeName: sql<
				string | null
			>`coalesce(${timingAssignee.name}, ${timingGuest.name})`,
			guestId: timingGuest.id,
		})
		.from(meetingTimings)
		.innerJoin(roleSlots, eq(roleSlots.id, meetingTimings.slotId))
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.leftJoin(timingAssignee, eq(timingAssignee.id, roleSlots.assignedMemberId))
		.leftJoin(timingGuest, eq(timingGuest.id, roleSlots.assignedGuestId))
		.where(eq(meetingTimings.meetingId, meetingId))
		.orderBy(asc(roleDefinitions.sortOrder), asc(roleSlots.slotIndex));
	// The Table Topics speakers' times (#1696), a SECOND query because their
	// subject is a speaker row, not a slot: the inner join above drops them by
	// construction. Listed AFTER the program rows, in the speakers' own order.
	const ttTimingMember = alias(members, "tt_timing_member");
	const ttTimingGuest = alias(guests, "tt_timing_guest");
	const ttTimingRows = await db
		.select({
			tableTopicsSpeakerId: meetingTimings.tableTopicsSpeakerId,
			elapsedSeconds: meetingTimings.elapsedSeconds,
			windowMinSeconds: meetingTimings.windowMinSeconds,
			windowMaxSeconds: meetingTimings.windowMaxSeconds,
			assigneeName: sql<
				string | null
			>`coalesce(${ttTimingMember.name}, ${ttTimingGuest.name})`,
			guestId: ttTimingGuest.id,
		})
		.from(meetingTimings)
		.innerJoin(
			tableTopicsSpeakers,
			eq(tableTopicsSpeakers.id, meetingTimings.tableTopicsSpeakerId),
		)
		.leftJoin(
			ttTimingMember,
			eq(ttTimingMember.id, tableTopicsSpeakers.memberId),
		)
		.leftJoin(ttTimingGuest, eq(ttTimingGuest.id, tableTopicsSpeakers.guestId))
		.where(eq(meetingTimings.meetingId, meetingId))
		.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));
	const timings: MinutesTimingRow[] = [
		...timingRows.map((r) => ({
			slotId: r.slotId,
			tableTopicsSpeakerId: null,
			windowMinSeconds: null,
			windowMaxSeconds: null,
			roleName: r.roleName,
			assigneeName: r.assigneeName,
			isGuest: r.guestId != null,
			elapsedSeconds: r.elapsedSeconds,
			markGreen: r.markGreen,
			markYellow: r.markYellow,
			markRed: r.markRed,
		})),
		...ttTimingRows.map((r) => ({
			slotId: null,
			tableTopicsSpeakerId: r.tableTopicsSpeakerId,
			windowMinSeconds: r.windowMinSeconds,
			windowMaxSeconds: r.windowMaxSeconds,
			// The label the minutes and PDF print: "Table Topics: <name>".
			roleName: "Table Topics",
			assigneeName: r.assigneeName,
			isGuest: r.guestId != null,
			elapsedSeconds: r.elapsedSeconds,
			// A speaker's verdict reads the WINDOW, never marks.
			markGreen: null,
			markYellow: null,
			markRed: null,
		})),
	];

	return {
		meetingId,
		clubId,
		actionItems,
		members: memberList,
		guests: guestList,
		tableTopicsSpeakers: ttList,
		awards: awardList,
		awardEligible,
		timings,
		counts: { present, absent, excused, unmarked, guests: guestList.length },
	};
}

/** The compact program (roles + speeches, summary-level) for the PDF. */
export async function loadMinutesProgram(
	meetingId: string,
): Promise<MinutesProgramRow[]> {
	const assignee = alias(members, "program_member");
	const guestAssignee = alias(guests, "program_guest");
	const rows = await db
		.select({
			slotId: roleSlots.id,
			roleName: roleDefinitions.name,
			category: roleDefinitions.category,
			assigneeName: sql<
				string | null
			>`coalesce(${assignee.name}, ${guestAssignee.name})`,
			guestId: guestAssignee.id,
			speechTitle: speeches.title,
			sortOrder: roleDefinitions.sortOrder,
			slotIndex: roleSlots.slotIndex,
		})
		.from(roleSlots)
		.innerJoin(
			roleDefinitions,
			eq(roleDefinitions.id, roleSlots.roleDefinitionId),
		)
		.leftJoin(assignee, eq(assignee.id, roleSlots.assignedMemberId))
		.leftJoin(guestAssignee, eq(guestAssignee.id, roleSlots.assignedGuestId))
		.leftJoin(speeches, eq(speeches.id, roleSlots.speechId))
		.where(eq(roleSlots.meetingId, meetingId))
		.orderBy(asc(roleDefinitions.sortOrder), asc(roleSlots.slotIndex));
	return rows.map((r) => ({
		slotId: r.slotId,
		roleName: r.roleName,
		category: r.category,
		assigneeName: r.assigneeName,
		isGuest: r.guestId != null,
		speechTitle: r.speechTitle,
	}));
}

// ---------------------------------------------------------------------------
// Mutations. Each trusts the caller's admin gate; they only validate that the
// referenced member/guest is scoped to the meeting's club.
// ---------------------------------------------------------------------------

// Accepts either the main db client or a drizzle transaction (mirrors activity.ts).
type DbOrTx =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/**
 * Resolve or create a guest scoped to `clubId` (mirrors guests-logic).
 *
 * `newGuestId` (optional, #176 slices 2 + 5) lets a caller supply the primary key
 * for the NEW guest row so an offline create can be replayed idempotently: the
 * insert uses that id with `onConflictDoNothing`, and a conflict (row already
 * created by a prior replay) returns the same id instead of throwing. It is passed
 * as an EXPLICIT 4th arg by every create that mints a guest — `addGuestPresent`
 * (from its `input.id`), and `addTableTopicsSpeaker` / `setAward` (from their
 * `input.newGuestId`) — and is deliberately kept OUT of the shared `input` so a
 * caller's own row id (e.g. a Table Topics speaker's `id`) can never leak into the
 * guest's id.
 */
async function resolveGuestId(
	tx: DbOrTx,
	clubId: string,
	input: { guestId?: string | null; newGuest?: NewGuestInput },
	newGuestId?: string,
): Promise<string> {
	if (input.newGuest) {
		const name = input.newGuest.name.trim();
		if (!name) throw new Error("A guest name is required.");
		// Standardize the guest phone to E.164 on write (#295).
		const cc = await loadClubDefaultCountryCode(clubId, tx);
		const email = input.newGuest.email?.trim() || null;
		const phone = toStoredPhone(input.newGuest.phone, cc);

		// #773. `onConflictDoNothing({ target: guests.id })` below is an ID
		// conflict and nothing else, so before this check an officer adding a
		// RETURNING visitor to a past meeting minted a second `guests` row every
		// time — silently, because the minutes rendered the right name either
		// way, while the club's guest list grew a duplicate and the visitor's
		// history split across two rows each showing "1 visit".
		//
		// The rule is the public guest book's, shared rather than re-derived
		// (#488): email first, then a phone whose name also agrees. An
		// `ambiguous` outcome resolves to "no match" here and creates a second
		// prospect, which is what that rule says a shared number under a
		// disagreeing name means.
		//
		// This runs BEFORE the insert, so the client-supplied `newGuestId`
		// idempotency is unaffected: a replay whose first attempt created the row
		// now MATCHES that row and returns the same id it would have returned
		// through the id conflict.
		const existing = await findGuestForContact(tx, clubId, {
			name,
			email,
			phone,
		});
		if (existing) return existing.id;

		// A conflict on the client-supplied id means the guest already exists from
		// a prior replay; the create is idempotent and returns that same id, and
		// `createGuestRecord` takes back the Person it minted for the replay.
		const created = await createGuestRecord(tx, {
			...(newGuestId ? { id: newGuestId } : {}),
			clubId,
			name,
			email,
			phone,
		});
		return created.id;
	}
	if (input.guestId) {
		const [existing] = await tx
			.select({ id: guests.id })
			.from(guests)
			.where(and(eq(guests.id, input.guestId), eq(guests.clubId, clubId)))
			.limit(1);
		if (!existing) throw new Error("Guest not found in this club.");
		return existing.id;
	}
	throw new Error("Provide a guest to add.");
}

/** Throws unless `memberId` is on `clubId`'s roster. Exported for the voting
 *  logic (#510), which must scope voters the same way awards scope winners. */
export async function requireMemberInMeetingClub(
	memberId: string,
	clubId: string,
	/** As `getMeetingClubId`'s: a caller's transaction, never a second pool
	 *  connection beside it (#1256). */
	database: DbOrTx = db,
) {
	const [row] = await database
		.select({ id: members.id })
		.from(members)
		.where(and(eq(members.id, memberId), eq(members.clubId, clubId)))
		.limit(1);
	if (!row) throw new Error("Member not found in this club.");
}

/**
 * Set (upsert) a member's presence for a meeting.
 *
 * `mode` (#1049) is what roll mode's toggle showed when the officer recorded
 * them present, or what they flipped it to. The stored value follows
 * `modeForStatus`: anything but `present` CLEARS it to NULL, and a `present`
 * write with no `mode` leaves the stored one alone — so a queued op from a
 * client older than #1049 cannot erase a recorded mode on replay. Nothing here
 * ever supplies a default: an omitted mode on a new row is NULL.
 */
export async function setMemberPresence(
	input: {
		meetingId: string;
		memberId: string;
		status: AttendanceStatus;
		mode?: AttendanceMode;
	},
	/** The caller's transaction, when the upsert must commit with something else
	 *  (#1256: the Absent release). Omitted ⇒ the pool, one statement, as ever.
	 *  With it, the club and membership reads run ON the transaction: never
	 *  skipped (the cross-club check is this writer's own, whoever calls it), and
	 *  never on the pool beside a held connection. */
	tx?: DbOrTx,
): Promise<void> {
	const database = tx ?? db;
	const clubId = await getMeetingClubId(input.meetingId, database);
	await requireMemberInMeetingClub(input.memberId, clubId, database);
	const mode = modeForStatus(input.status, input.mode);
	await assertModeAvailable(input.meetingId, mode, database);
	await (tx ?? db)
		.insert(meetingAttendance)
		.values({
			meetingId: input.meetingId,
			memberId: input.memberId,
			status: input.status,
			mode: mode ?? null,
		})
		.onConflictDoUpdate({
			target: [meetingAttendance.meetingId, meetingAttendance.memberId],
			set: {
				status: input.status,
				// `null` (a clear) is written; only `undefined` leaves it alone.
				...(mode === undefined ? {} : { mode }),
				updatedAt: new Date(),
			},
		});
}

/**
 * Record a member ABSENT and free every role they hold in the meeting, in ONE
 * transaction (#1256). The minutes record what happened, not who was first
 * scheduled, so an officer marking someone not there frees their roles whenever
 * they do it: before, during or after the meeting (write class `record`, which
 * accepts a completed meeting).
 *
 * The attendance lock comes FIRST and covers both writes. A claim that takes
 * `lockMemberAttendance` (the asserted and connector arms) waits behind it, so
 * with the upsert and the release under it a claim either committed before (and
 * its slot is released only when its id is among the confirmed `releaseSlotIds`)
 * or runs after the release. An asserted claim reads the plan only, not the
 * roll, so this lock is what orders it against this write.
 * Taking it only for the release would leave a gap between the upsert
 * committing and the lock being taken in which a claim re-takes a role that is
 * then freed under it.
 * The membership merge lock goes before it, as in every other writer that takes
 * both (#1217).
 *
 * The planned answer is NOT touched: "said Coming, recorded Absent" stays
 * visible. The caller has already passed the admin gate and the record-window
 * checks; `proof` is "session" because that gate is a session.
 */
export async function setMemberAbsentReleasingRoles(
	input: {
		meetingId: string;
		memberId: string;
		/** The slots the officer was shown and confirmed (#1256). The ceiling of
		 *  the release: a role given to the member since is not in it. */
		releaseSlotIds: readonly string[];
	},
	actorMemberId: string | null,
): Promise<ReleasedSlot[]> {
	const clubId = await getMeetingClubId(input.meetingId);
	await requireMemberInMeetingClub(input.memberId, clubId);
	return db.transaction(async (tx) => {
		await lockMembershipsAgainstMerge(tx, [input.memberId]);
		await lockMemberAttendance(tx, input.meetingId, input.memberId);
		await setMemberPresence(
			{
				meetingId: input.meetingId,
				memberId: input.memberId,
				status: "absent",
			},
			tx,
		);
		return releaseHeldSlotsForRecord(tx, {
			meetingId: input.meetingId,
			memberId: input.memberId,
			slotIds: input.releaseSlotIds,
			proof: "session",
			cause: "absent",
			clubId,
			actorMemberId,
		});
	});
}

/**
 * Add a present guest (existing club guest or a new one). Idempotent per guest.
 *
 * `mode` (#1049) is written ONLY WHEN THIS CALL INSERTS THE ROW — adding a
 * guest records them present with the meeting's default. When the guest is
 * already present (re-picked by id, or a re-typed returning visitor whom
 * `resolveGuestId` dedupes onto the same guest), the existing row is left
 * exactly as it was: the default never overwrites a recorded mode (decision 1).
 *
 * `replaceMode: true` is the guest TOGGLE, and the only path that changes an
 * existing row's mode. It still inserts for a `fromRole` guest, who has no row
 * yet (decision 3).
 *
 * `id` (optional, #176 slice 2) is the client-supplied primary key for a NEW
 * guest row (the new-guest path only — ignored when an existing `guestId` is
 * passed). It makes a replayed offline create a stable no-op: the guest insert is
 * `onConflictDoNothing` and the attendance insert already is, so re-running the
 * whole op returns the same `guestId` without duplicating either row.
 */
export async function addGuestPresent(
	input: {
		meetingId: string;
		id?: string;
		guestId?: string | null;
		newGuest?: NewGuestInput;
		mode?: AttendanceMode;
		replaceMode?: boolean;
	},
	/** The caller's transaction (#1573: the connector's roll commits as one).
	 *  Omitted ⇒ this opens its own, as ever. */
	tx?: DbOrTx,
): Promise<{ guestId: string }> {
	const clubId = await getMeetingClubId(input.meetingId, tx ?? db);
	const run = async (conn: DbOrTx) => {
		const guestId = await resolveGuestId(conn, clubId, input, input.id);
		// The mode is written when the row is new or `replaceMode` replaces it, so
		// only then must it be available: re-listing an already-present guest with
		// an unavailable mode writes nothing and is not refused (#1680).
		const [existing] = await conn
			.select({ id: meetingAttendance.id })
			.from(meetingAttendance)
			.where(
				and(
					eq(meetingAttendance.meetingId, input.meetingId),
					eq(meetingAttendance.guestId, guestId),
				),
			)
			.limit(1);
		const writesMode =
			!existing || (input.replaceMode === true && input.mode !== undefined);
		if (writesMode)
			await assertModeAvailable(input.meetingId, input.mode, conn);
		// #1623: key-share the guest BEFORE the insert writes its (meeting, guest)
		// unique-index entry (`keyShareGuests` has the argument). Attendance rows
		// are not pre-locked by the merge, so there is no row to take first.
		await keyShareGuests(conn, [guestId]);
		const insert = conn.insert(meetingAttendance).values({
			meetingId: input.meetingId,
			guestId,
			status: "present",
			mode: input.mode ?? null,
		});
		const target = [meetingAttendance.meetingId, meetingAttendance.guestId];
		if (input.replaceMode && input.mode !== undefined) {
			await insert.onConflictDoUpdate({
				target,
				set: { mode: input.mode, updatedAt: new Date() },
			});
		} else {
			await insert.onConflictDoNothing({ target });
		}
		return { guestId };
	};
	return tx ? run(tx) : db.transaction(run);
}

/** Remove a present guest's attendance row (does not delete the club guest). */
export async function removeGuestPresent(
	input: {
		meetingId: string;
		guestId: string;
	},
	/** The caller's transaction, when the delete must commit with other writes. */
	tx?: DbOrTx,
): Promise<void> {
	await (tx ?? db)
		.delete(meetingAttendance)
		.where(
			and(
				eq(meetingAttendance.meetingId, input.meetingId),
				eq(meetingAttendance.guestId, input.guestId),
			),
		);
}

/**
 * Append a Table Topics speaker (member or guest).
 *
 * `id` (optional, #176 slice 2) is the client-supplied primary key for the new
 * `table_topics_speakers` row — the stable target that later `remove`/`move` ops
 * reference. The insert uses it with `onConflictDoNothing`, so replaying the same
 * offline create is a no-op that still returns the same id (no duplicate row, no
 * throw).
 *
 * `newGuestId` (optional, #176 slice 5) is the client-supplied primary key for an
 * INLINE new guest (`newGuest` present) — DISTINCT from `id` (the speaker row).
 * Threaded to `resolveGuestId` so a lost-ack replay reuses the same guest row
 * (`onConflictDoNothing` on the guest PK) instead of minting an orphan guest.
 * The online path never passes it, so it keeps the fresh-random-id behaviour.
 */
export async function addTableTopicsSpeaker(
	input: {
		meetingId: string;
		id?: string;
		newGuestId?: string;
		memberId?: string | null;
		guestId?: string | null;
		newGuest?: NewGuestInput;
		/**
		 * Which "cannot take part" check a MEMBER add refuses by. `"roll"` (the
		 * default) is `isMemberUnavailable`: a Not-coming plan OR an Absent roll
		 * mark, for the officer-gated callers. `"plan"` is `isMemberNotComing`,
		 * the plan alone, for a session-less caller (the Timer, #1696), which
		 * must not learn the roll through a refusal (#1257).
		 */
		refuseUnavailableBy?: "roll" | "plan";
	},
	tx?: DbOrTx,
): Promise<{ id: string }> {
	const clubId = await getMeetingClubId(input.meetingId, tx ?? db);
	const run = async (conn: DbOrTx): Promise<{ id: string }> => {
		let memberId: string | null = null;
		let guestId: string | null = null;
		if (input.memberId) {
			await requireMemberInMeetingClub(input.memberId, clubId, conn);
			memberId = input.memberId;
			// Idempotency first (#1319): a replay whose speaker row already exists
			// returns it, so a speaker added before the member was marked Absent is
			// not turned into an error on replay.
			if (input.id) {
				const [existing] = await conn
					.select({ id: tableTopicsSpeakers.id })
					.from(tableTopicsSpeakers)
					.where(
						and(
							eq(tableTopicsSpeakers.id, input.id),
							eq(tableTopicsSpeakers.meetingId, input.meetingId),
						),
					)
					.limit(1);
				if (existing) return { id: existing.id };
			}
			// Insert path only: the same rule the pickers hide by (#1257), so a stale
			// tab or a queued offline add cannot add an unavailable member.
			const cannotTakePart =
				input.refuseUnavailableBy === "plan"
					? isMemberNotComing
					: isMemberUnavailable;
			if (
				await cannotTakePart(conn, {
					memberId: input.memberId,
					meetingId: input.meetingId,
				})
			) {
				const [person] = await conn
					.select({ name: members.name })
					.from(members)
					.where(eq(members.id, input.memberId))
					.limit(1);
				throw new Error(
					`${person?.name ?? "That member"} is not available for this meeting.`,
				);
			}
		} else if (input.guestId || input.newGuest) {
			guestId = await resolveGuestId(conn, clubId, input, input.newGuestId);
		} else {
			throw new Error("Provide a member or guest speaker.");
		}
		const [{ next } = { next: 0 }] = await conn
			.select({
				next: sql<number>`coalesce(max(${tableTopicsSpeakers.sortOrder}) + 1, 0)`,
			})
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, input.meetingId));
		const [created] = await conn
			.insert(tableTopicsSpeakers)
			.values({
				...(input.id ? { id: input.id } : {}),
				meetingId: input.meetingId,
				memberId,
				guestId,
				sortOrder: next,
			})
			.onConflictDoNothing({ target: tableTopicsSpeakers.id })
			.returning({ id: tableTopicsSpeakers.id });
		if (created) return { id: created.id };
		// Conflict on the client-supplied id → the speaker row already exists from
		// a prior replay; the create is idempotent, so return that same id.
		if (input.id) return { id: input.id };
		throw new Error("Failed to add speaker.");
	};
	// A caller's own transaction (the connector tool's preview and apply) runs
	// the body on it; the web writers pass none and keep their own.
	return tx ? run(tx) : db.transaction(run);
}

/** Remove a Table Topics speaker by id (scoped to the meeting). */
export async function removeTableTopicsSpeaker(
	input: {
		meetingId: string;
		id: string;
	},
	tx?: DbOrTx,
): Promise<void> {
	await (tx ?? db)
		.delete(tableTopicsSpeakers)
		.where(
			and(
				eq(tableTopicsSpeakers.id, input.id),
				eq(tableTopicsSpeakers.meetingId, input.meetingId),
			),
		);
}

/**
 * Move a Table Topics speaker to a position, then renumber `sortOrder` to match.
 *
 * `toIndex` is an ABSOLUTE destination (0-based, in `(sortOrder asc, id asc)`
 * order) and it is what makes this op REPLAY-SAFE. Without it the operation is a
 * relative step, and a relative step is not idempotent: the offline write
 * deadline (`offline-write-deadline.ts`) abandons a request WITHOUT cancelling
 * it, so a write that times out may still land and then get replayed by the
 * drain. With `[A,B,C,D]` and one slow "move B down" that gave server →
 * `[A,C,B,D]`, op queued, drain replays → `[A,C,D,B]`: the Table Topics speaking
 * order in the saved minutes, the PDF and the emailed minutes silently wrong. An
 * absolute target CONVERGES instead — the row is already there, so the replay is
 * a no-op — and re-asserting a position is also the right answer when another
 * device reordered in between, which matches `setAttendance`/`setAward`'s
 * last-write-wins.
 *
 * `direction` stays REQUIRED and is the fallback when `toIndex` is absent, which
 * covers two live callers: the Ballot Counter console
 * (`club.$clubId.meeting.$meetingId.tsx`), which writes straight through with no
 * queue behind it, and ops already sitting in a device's IndexedDB from before
 * `toIndex` existed. Those keep the old relative semantics, replay hazard
 * included — the same back-compat shape as `newGuestId` (#176 slice 5).
 *
 * The two agree by construction for an ADJACENT target, which is the only kind
 * `direction` can name: placing a row at `idx ± 1` and reindexing produces the
 * same ORDER as swapping the pair's positional indices. Renumbering the whole
 * list rather than two rows is the deliberate difference — it leaves
 * `sortOrder` dense and distinct, so the `id` tie-break stops mattering and the
 * client mirror in `derive-minutes.ts` cannot diverge on it. The per-row skip
 * keeps an adjacent move to the same two UPDATEs it always cost.
 */
export async function moveTableTopicsSpeaker(
	input: {
		meetingId: string;
		id: string;
		direction: "up" | "down";
		/** Absolute 0-based destination. Preferred — see above. */
		toIndex?: number;
	},
	tx?: DbOrTx,
): Promise<void> {
	const run = async (conn: DbOrTx): Promise<void> => {
		const ordered = await conn
			.select({
				id: tableTopicsSpeakers.id,
				sortOrder: tableTopicsSpeakers.sortOrder,
			})
			.from(tableTopicsSpeakers)
			.where(eq(tableTopicsSpeakers.meetingId, input.meetingId))
			.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));
		const idx = ordered.findIndex((r) => r.id === input.id);
		if (idx === -1) throw new Error("Speaker not found.");
		const target =
			input.toIndex ?? (input.direction === "up" ? idx - 1 : idx + 1);
		if (target < 0 || target >= ordered.length) return; // at the edge — no-op
		// Already where the op asks for it: the REPLAY case, and the whole point of
		// carrying an absolute target. Returning here is what makes a re-dispatch
		// converge instead of stepping the row a second position.
		if (target === idx) return;
		const placed = ordered.filter((r) => r.id !== input.id);
		placed.splice(target, 0, ordered[idx]);
		for (let i = 0; i < placed.length; i++) {
			// Already correct — skip the write. An adjacent move therefore costs the
			// same two UPDATEs the swap did.
			if (placed[i].sortOrder === i) continue;
			await conn
				.update(tableTopicsSpeakers)
				.set({ sortOrder: i })
				.where(eq(tableTopicsSpeakers.id, placed[i].id));
		}
	};
	return tx ? run(tx) : db.transaction(run);
}

/** One Table Topics speaker as the connector reads it: 1-based `position` in the
 *  speaking order, exactly one of `memberId` / `guestId`, and the resolved name. */
export interface TableTopicsListRow {
	id: string;
	position: number;
	memberId: string | null;
	guestId: string | null;
	name: string;
}

/** A meeting's Table Topics speakers in speaking order, read through `conn`
 *  (the main client, or a transaction so a preview sees its own steps). */
export async function loadTableTopicsList(
	conn: DbOrTx,
	meetingId: string,
): Promise<TableTopicsListRow[]> {
	const ttMember = alias(members, "tt_list_member");
	const ttGuest = alias(guests, "tt_list_guest");
	const rows = await conn
		.select({
			id: tableTopicsSpeakers.id,
			memberId: tableTopicsSpeakers.memberId,
			guestId: tableTopicsSpeakers.guestId,
			name: sql<string | null>`coalesce(${ttMember.name}, ${ttGuest.name})`,
		})
		.from(tableTopicsSpeakers)
		.leftJoin(ttMember, eq(ttMember.id, tableTopicsSpeakers.memberId))
		.leftJoin(ttGuest, eq(ttGuest.id, tableTopicsSpeakers.guestId))
		.where(eq(tableTopicsSpeakers.meetingId, meetingId))
		.orderBy(asc(tableTopicsSpeakers.sortOrder), asc(tableTopicsSpeakers.id));
	return rows.map((r, i) => ({
		id: r.id,
		position: i + 1,
		memberId: r.memberId,
		guestId: r.guestId,
		name: r.name ?? "Unknown",
	}));
}

/**
 * Set (upsert) an award winner (member or guest) for a category.
 *
 * `newGuestId` (optional, #176 slice 5) is the client-supplied primary key for an
 * INLINE new guest (`newGuest` present). Threaded to `resolveGuestId` so a
 * lost-ack offline replay reuses the same guest row instead of minting an orphan.
 * The online path never passes it, so it keeps the fresh-random-id behaviour.
 *
 * DISQUALIFICATION is enforced here (#786), and this is its third enforcement
 * point rather than a courtesy: #723 hides a ruled-out name on the ballot and
 * refuses a vote for one in `castVote`, but confirming the WINNER is a separate
 * human tap, and until this check a request naming a ruled-out candidate wrote
 * `meeting_awards` — which the minutes, the emailed minutes and the public
 * minutes PDF all render as the club's official result. A stale console is
 * enough to produce one: the ballot polls every 5s, so a ruling made seconds
 * ago leaves a tappable winner button on someone else's screen.
 */
export async function setAward(input: {
	meetingId: string;
	category: AwardCategory;
	newGuestId?: string;
	memberId?: string | null;
	guestId?: string | null;
	newGuest?: NewGuestInput;
	/** A write-in winner (#582) — someone with no member or guest row, whose
	 *  name a voter typed on the public ballot. */
	writeInName?: string | null;
}): Promise<void> {
	const clubId = await getMeetingClubId(input.meetingId);
	// Read through the module that owns disqualification, so this gate and the
	// ballot's own filter cannot drift: `disqualificationFor` is THE reader of
	// the `kind:id` key, and `writeInKey` below is the same fold the ballot
	// matches by.
	//
	// This is a CHECK-THEN-WRITE, and CODING_STANDARDS ("Put the predicate in
	// the STATEMENT") says what that costs: a ruling committed between this read
	// and the insert is missed, and the award lands. Moving the read inside the
	// transaction would not close it — under READ COMMITTED a statement there
	// sees the same thing — so the only close is a conditional insert, which
	// cannot report WHICH ruling refused the write. The reason string is what
	// the acceptance criteria ask the officer to be told, and both sides of the
	// window are human taps on a console, so the trade is taken knowingly rather
	// than by placement. The read is out here because it needs nothing from the
	// transaction.
	const disqualified = await loadDisqualifications(input.meetingId);
	await db.transaction(async (tx) => {
		let memberId: string | null = null;
		let guestId: string | null = null;
		let writeInName: string | null = null;
		// The resolved candidate, carried alongside the three columns so ONE
		// check below covers all three arms. It has to be the RESOLVED one: an
		// inline `newGuest` does not always mint a row — since #773 it matches a
		// returning visitor by contact first — so a check over the raw input
		// would see nothing to check and let a ruled-out guest through.
		let candidate: { kind: "member" | "guest" | "writeIn"; id: string };
		if (input.memberId) {
			await requireMemberInMeetingClub(input.memberId, clubId);
			// The membership merge lock (#1035), SHARED, before the first row lock
			// and after the check above (which locks nothing, and says its own
			// sentence for an id that was never a member): a merge absorbing this
			// member must not `on delete set null` the award this is about to
			// record, which would leave a row naming nobody under a success. A
			// member absorbed while this waited is refused with `CLUB_BUSY_MESSAGE`.
			// The guest and write-in arms reference no membership.
			await lockMembershipsAgainstMerge(tx, [input.memberId]);
			memberId = input.memberId;
			candidate = { kind: "member", id: memberId };
		} else if (input.guestId || input.newGuest) {
			guestId = await resolveGuestId(tx, clubId, input, input.newGuestId);
			candidate = { kind: "guest", id: guestId };
		} else if (input.writeInName) {
			// Re-validated here rather than trusted from the caller: this is the
			// same string class the public ballot accepts, and it lands in the
			// table the minutes PDF renders.
			writeInName = writeInNameSchema.parse(input.writeInName);
			candidate = { kind: "writeIn", id: writeInKey(writeInName) };
		} else {
			throw new Error("Provide a member or guest for the award.");
		}
		const ruledOut = disqualificationFor(
			disqualified,
			input.category,
			candidate,
		);
		// Thrown, not silently dropped: the officer holding the tally needs to
		// know WHY the name they tapped was refused. The vote-counter console
		// renders this verbatim in a toast; the minutes panel's offline path has
		// no toast on a DRAIN and surfaces it as the sync error instead, which
		// stops the drain and offers Retry — so the message has to stand alone in
		// both. Throwing inside the transaction also rolls back a guest the
		// inline arm may just have created.
		//
		// "Ruled out" rather than "disqualified" deliberately: `voting-logic`
		// already says "That candidate is already disqualified in this award."
		// on the same console for a DIFFERENT thing (a second ruling on one
		// candidate), and two messages one word apart meaning different things is
		// how an officer mid-meeting reads the wrong one.
		if (ruledOut) {
			throw new Error(
				`That candidate was ruled out of this award: ${ruledOut.reason}`,
			);
		}
		await upsertAwardRow(tx, {
			meetingId: input.meetingId,
			category: input.category,
			memberId,
			guestId,
			writeInName,
		});
	});
}

/**
 * What a `meeting_awards` row names, for display and for comparing by identity.
 * A guest is a name only, never a contact. A write-in (#582) has no row to
 * point at, so its `id` is null.
 */
export type AwardWinner =
	| { kind: "member" | "guest"; id: string; name: string }
	| { kind: "writeIn"; id: null; name: string };

/**
 * Every category's `meeting_awards` row, read through `conn`: ONE reader for
 * `get_agenda` and `set_awards` (#1172), which used to carry a copy each.
 *
 * Row EXISTENCE is reported apart from the winner, because the two differ: a
 * member hard-deleted while an award names them leaves the row with all three
 * winner columns null (`member_id` is `ON DELETE SET NULL`). That row has no
 * winner to show (`winner: null`) but is still a row, and a clear has to be
 * able to delete it. A category with no row is absent from the map.
 *
 * Presence is decided by the id columns, not by the joined name, so a winner
 * whose name is the empty string is still a winner.
 */
export async function loadAwardRows(
	conn: AwardConn,
	meetingId: string,
): Promise<Map<AwardCategory, { winner: AwardWinner | null }>> {
	const awMember = alias(members, "aw_member");
	const awGuest = alias(guests, "aw_guest");
	const rows = await conn
		.select({
			category: meetingAwards.category,
			memberId: meetingAwards.memberId,
			guestId: meetingAwards.guestId,
			writeInName: meetingAwards.writeInName,
			memberName: awMember.name,
			guestName: awGuest.name,
		})
		.from(meetingAwards)
		.leftJoin(awMember, eq(awMember.id, meetingAwards.memberId))
		.leftJoin(awGuest, eq(awGuest.id, meetingAwards.guestId))
		.where(eq(meetingAwards.meetingId, meetingId));
	const out = new Map<AwardCategory, { winner: AwardWinner | null }>();
	for (const r of rows) {
		let winner: AwardWinner | null = null;
		if (r.memberId !== null) {
			winner = { kind: "member", id: r.memberId, name: r.memberName ?? "" };
		} else if (r.guestId !== null) {
			winner = { kind: "guest", id: r.guestId, name: r.guestName ?? "" };
		} else if (r.writeInName !== null) {
			winner = { kind: "writeIn", id: null, name: r.writeInName };
		}
		out.set(r.category, { winner });
	}
	return out;
}

/** Clear an award category for a meeting. */
export async function clearAward(input: {
	meetingId: string;
	category: AwardCategory;
}): Promise<void> {
	await deleteAwardRow(db, input);
}

/** Either the main db client or a drizzle transaction. */
type AwardConn =
	| typeof db
	| Parameters<Parameters<(typeof db)["transaction"]>[0]>[0];

/**
 * The `meeting_awards` upsert, shared by the minutes writer (`setAward`) and
 * the MCP `set_awards` tool (#1172), so both write the row the same way. It
 * checks nothing: the caller has resolved the winner and run the
 * disqualification and membership checks that suit its own surface.
 */
export async function upsertAwardRow(
	conn: AwardConn,
	row: {
		meetingId: string;
		category: AwardCategory;
		memberId: string | null;
		guestId: string | null;
		writeInName: string | null;
	},
): Promise<void> {
	const { memberId, guestId, writeInName } = row;
	await conn
		.insert(meetingAwards)
		.values({
			meetingId: row.meetingId,
			category: row.category,
			memberId,
			guestId,
			writeInName,
		})
		.onConflictDoUpdate({
			target: [meetingAwards.meetingId, meetingAwards.category],
			// All three set every time, so switching a winner from a write-in to
			// a roster name cannot leave both columns populated.
			set: { memberId, guestId, writeInName, updatedAt: new Date() },
		});
}

/** The `meeting_awards` delete behind `clearAward`, shared with `set_awards`. */
export async function deleteAwardRow(
	conn: AwardConn,
	input: { meetingId: string; category: AwardCategory },
): Promise<void> {
	await conn
		.delete(meetingAwards)
		.where(
			and(
				eq(meetingAwards.meetingId, input.meetingId),
				eq(meetingAwards.category, input.category),
			),
		);
}
