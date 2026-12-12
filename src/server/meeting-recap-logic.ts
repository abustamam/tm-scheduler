// Meeting recap (#1759), the DB half: load what the post-meeting draft is built
// from, and decide who may draft one. The `createServerFn` wrapper is
// `meeting-recap.ts`; this split follows `lineup-blast-logic.ts`.
//
// Read-only, and nothing here sends: the app drafts, a human sends (ADR-0028).
//
// ## Guest names are cut to first names HERE
//
// A guest's full name never leaves the server inside `MeetingRecapData`: the
// recap is pasted into a club-wide message, so the loader applies `firstNameOf`
// to every guest-held name (slots, Table Topics, awards, and the NEXT
// meeting's slots, which cross the same boundary). The builder prints what it
// is given. The loader returns no member id, email, phone, join URL or action
// item.

import { and, asc, eq, gte, ne } from "drizzle-orm";
import { db } from "#/db";
import { clubs, meetings } from "#/db/schema";
import { appBaseUrl } from "#/lib/app-base-url";
import {
	LINEUP_BLAST_REFUSED_MESSAGE,
	type LineupSlot,
	lineupLines,
} from "#/lib/lineup-blast";
import {
	isMeetingCancelled,
	MEETING_CANCELLED_MESSAGE,
} from "#/lib/meeting-cancellation-notice";
import { meetingDatePassed } from "#/lib/meeting-lifecycle";
import {
	MEETING_NOT_COMPLETED_MESSAGE,
	MEETING_RECAP_REFUSED_MESSAGE,
	type MeetingRecapData,
	type RecapNextMeeting,
	type RecapRole,
	type RecapSpeech,
} from "#/lib/meeting-recap";
import { firstNameOf } from "#/lib/person-name";
import { isReadableClubForMeeting } from "./club-readable-logic";
import {
	type LineupBlastAccessInput,
	requirePublicLineupBlastAccess,
} from "./lineup-blast-logic";
import { McpError } from "./mcp/errors";
import { resolveMeetingNumber } from "./meeting-number-logic";
import { loadMeetingSlots, type MeetingSlot } from "./meeting-slots-logic";
import { resolveMeetingUrlKey } from "./meeting-url-key-logic";
import {
	AWARD_CATEGORIES,
	type AwardCategory,
	loadMinutes,
} from "./minutes-logic";

const AWARD_LABELS: Record<AwardCategory, string> = {
	best_speaker: "Best Speaker",
	best_evaluator: "Best Evaluator",
	best_table_topics: "Best Table Topics",
};

/** How many candidates the next-meeting query reads before the club-local
 *  "today or later" filter. Inside a two-day window, 25 outruns any realistic
 *  number of meetings. */
const NEXT_CANDIDATES = 25;
const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;

/**
 * The lineup's access rule, unchanged (ADR-0010 Toastmaster arm included), with
 * the recap's own refusal sentence. Delegates rather than re-implements, so the
 * two cannot disagree.
 */
export async function requirePublicMeetingRecapAccess(
	input: LineupBlastAccessInput,
): Promise<void> {
	try {
		await requirePublicLineupBlastAccess(input);
	} catch (err) {
		if (err instanceof Error && err.message === LINEUP_BLAST_REFUSED_MESSAGE) {
			throw new Error(MEETING_RECAP_REFUSED_MESSAGE);
		}
		throw err;
	}
}

/** A name for the message: a guest is cut to a first name. */
function shownName(name: string, isGuest: boolean): string {
	return isGuest ? firstNameOf(name) : name;
}

/** Slots as `loadPublicLineupBlastData` maps them, a guest's name cut to a
 *  first name. */
function lineupSlotsOf(slots: MeetingSlot[]): LineupSlot[] {
	return slots.map((s) => ({
		roleName: s.roleName,
		slotIndex: s.slotIndex,
		slotsUnordered: s.slotsUnordered,
		status: s.status,
		assigneeName:
			s.assigneeName != null
				? shownName(s.assigneeName, s.assigneeIsGuest)
				: null,
	}));
}

async function loadNextMeeting(
	clubId: string,
	current: { id: string; scheduledAt: Date },
	timezone: string,
	now: Date,
): Promise<RecapNextMeeting | null> {
	const earliest = new Date(
		Math.max(current.scheduledAt.getTime(), now.getTime() - TWO_DAYS_MS),
	);
	const candidates = await db
		.select({
			id: meetings.id,
			scheduledAt: meetings.scheduledAt,
			theme: meetings.theme,
		})
		.from(meetings)
		.where(
			and(
				eq(meetings.clubId, clubId),
				ne(meetings.status, "cancelled"),
				ne(meetings.id, current.id),
				gte(meetings.scheduledAt, earliest),
			),
		)
		.orderBy(asc(meetings.scheduledAt))
		.limit(NEXT_CANDIDATES);
	// The SQL bound only narrows; the club-local day decision is
	// `meetingDatePassed`'s (today counts as not passed).
	const next = candidates.find(
		(c) => !meetingDatePassed(c.scheduledAt, timezone, now),
	);
	if (!next) return null;
	const [urlKey, slots] = await Promise.all([
		resolveMeetingUrlKey(clubId, next.scheduledAt, timezone),
		loadMeetingSlots(next.id),
	]);
	return {
		scheduledAt: next.scheduledAt,
		theme: next.theme,
		urlKey,
		slots: lineupSlotsOf(slots),
	};
}

/**
 * What the recap is built from, for one meeting, or null for an unknown meeting
 * or an archived club (one not-found shape for both). A cancelled meeting throws
 * `McpError("LOCKED", MEETING_CANCELLED_MESSAGE)`, and a meeting that is not
 * yet completed throws `McpError("VALIDATION", MEETING_NOT_COMPLETED_MESSAGE)`.
 *
 * Not an authorization check: every caller gates first
 * (`requirePublicMeetingRecapAccess`).
 */
export async function loadPublicMeetingRecapData(
	meetingId: string,
	now: Date = new Date(),
): Promise<MeetingRecapData | null> {
	if (!(await isReadableClubForMeeting(meetingId))) return null;
	const [row] = await db
		.select({
			id: meetings.id,
			clubId: meetings.clubId,
			scheduledAt: meetings.scheduledAt,
			status: meetings.status,
			theme: meetings.theme,
			meetingNumber: meetings.meetingNumber,
			clubName: clubs.name,
			slug: clubs.slug,
			timezone: clubs.timezone,
		})
		.from(meetings)
		.innerJoin(clubs, eq(clubs.id, meetings.clubId))
		.where(eq(meetings.id, meetingId))
		.limit(1);
	if (!row) return null;
	if (isMeetingCancelled(row.status)) {
		throw new McpError("LOCKED", MEETING_CANCELLED_MESSAGE);
	}
	if (row.status !== "completed") {
		throw new McpError("VALIDATION", MEETING_NOT_COMPLETED_MESSAGE);
	}

	const [urlKey, slots, minutes, meetingNumber, next] = await Promise.all([
		resolveMeetingUrlKey(row.clubId, row.scheduledAt, row.timezone),
		loadMeetingSlots(meetingId),
		loadMinutes(meetingId),
		row.meetingNumber != null
			? Promise.resolve(row.meetingNumber)
			: resolveMeetingNumber(meetingId),
		loadNextMeeting(
			row.clubId,
			{ id: row.id, scheduledAt: row.scheduledAt },
			row.timezone,
			now,
		),
	]);

	// Numbered over ALL slots, so "Evaluator 2" matches the agenda even when
	// slot 1 is open.
	const lines = lineupLines(lineupSlotsOf(slots));
	const roles: RecapRole[] = [];
	const speeches: RecapSpeech[] = [];
	slots.forEach((slot, i) => {
		const line = lines[i];
		if (!line || line.state === "open" || line.name == null) return;
		if (slot.isSpeakerRole) {
			speeches.push({
				label: line.label,
				name: line.name,
				title: slot.speechTitle?.trim() || null,
				project:
					[slot.pathwayPath, slot.projectName, slot.projectLevel]
						.filter(Boolean)
						.join(" · ") || null,
			});
		} else {
			roles.push({ label: line.label, name: line.name });
		}
	});

	const awards: MeetingRecapData["awards"] = [];
	for (const category of AWARD_CATEGORIES) {
		const award = minutes.awards.find((a) => a.category === category);
		if (award?.name) {
			awards.push({
				label: AWARD_LABELS[category],
				name: shownName(award.name, award.isGuest),
			});
		}
	}

	return {
		origin: appBaseUrl(),
		club: { name: row.clubName, slug: row.slug, timezone: row.timezone },
		meeting: {
			id: row.id,
			urlKey,
			scheduledAt: row.scheduledAt,
			theme: row.theme,
			meetingNumber,
		},
		roles,
		speeches,
		tableTopics: [...minutes.tableTopicsSpeakers]
			.sort((a, b) => a.sortOrder - b.sortOrder)
			.map((t) => shownName(t.name, t.isGuest)),
		awards,
		attendance: {
			members: minutes.counts.present,
			guests: minutes.counts.guests,
		},
		next,
	};
}
