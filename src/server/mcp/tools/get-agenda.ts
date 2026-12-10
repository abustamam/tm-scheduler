/**
 * `get_agenda` — one meeting's role slots and meta (#773).
 *
 * Authorized against the club derived FROM THE MEETING
 * (`authorizeTokenForMeeting`), never a club id in the input. That is the rule
 * for every meeting-scoped tool: a caller who could pair their own club id with
 * another club's meeting would be checked against the first and act on the
 * second.
 *
 * Reads through `loadMeetingSlots` — the ONE slot loader the meeting page, the
 * print route and the agenda editor already share — rather than a narrower query
 * of its own. A second query is how two surfaces come to disagree about what a
 * slot is.
 *
 * It returns names and no contact details. `loadMeetingSlots` carries neither,
 * and nothing here reaches for `loadHolderContacts` (the gated holder-contact
 * reader the meeting page uses) — an agenda in a transcript has no use for a
 * member's phone number.
 *
 * ## The run sheet (#966)
 *
 * `runSheet` is the timed agenda: every stored row with its id, start time and
 * minutes, and the projected end against the booked slot. It is read through
 * `readAgendaSnapshot` and clocked by `agendaRunSheet`, the pipeline the
 * printed agenda runs. Its row ids are what `edit_agenda` takes.
 *
 * This read WRITES NOTHING. Unlike the editor's page load, it does not give a
 * never-edited meeting its own agenda copy: that meeting's standard agenda is
 * computed in memory with position ids (`std:<n>`, `idSource: "derived"`), and
 * only an `edit_agenda` apply stores it.
 */
import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "#/db";
import { clubs, meetings, venues } from "#/db/schema";
import { agendaRunSheet } from "#/lib/agenda-run-sheet";
import { appBaseUrl } from "#/lib/app-base-url";
import { hasMeetingGuestLink } from "#/lib/guest-book-window";
import { isMeetingLocked } from "#/lib/meeting-lifecycle";
import {
	meetingReadiness,
	showsMeetingReadiness,
} from "#/lib/meeting-readiness";
import { promoGuestBookPath } from "#/lib/promo-template";
import { venueParts } from "#/lib/venue";
import { firstTimeRoleHolders } from "#/server/first-time-toastmaster-logic";
import { readAgendaSnapshot } from "#/server/meeting-agenda-edit-logic";
import { resolveMeetingNumber } from "#/server/meeting-number-logic";
import { loadMeetingSlots } from "#/server/meeting-slots-logic";
import { resolveMeetingUrlKey } from "#/server/meeting-url-key-logic";
import {
	AWARD_CATEGORIES,
	type AwardCategory,
	type AwardWinner,
	loadAwardRows,
	loadTableTopicsList,
} from "#/server/minutes-logic";
import { joinedLocation, VENUE_JOIN_COLUMNS } from "#/server/venue-logic";
import { authorizeTokenForMeeting } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";
import { clubLocalParts } from "./list-meetings";
import { meetingEndsAt } from "./reschedule-meeting";

const inputSchema = { meetingId: z.string().uuid() };

/**
 * The meeting's three awards, always in `AWARD_CATEGORIES` order, with `winner:
 * null` for a category nobody has been recorded for (#1172). A write-in
 * winner (#582) reads `{kind: "writeIn", id: null}`: it has no row to point at.
 * A row whose member was hard-deleted names nobody, so it reads `winner: null`
 * too. Read through the same reader `set_awards` plans against.
 */
async function loadAwards(
	meetingId: string,
): Promise<{ category: AwardCategory; winner: AwardWinner | null }[]> {
	const rows = await loadAwardRows(db, meetingId);
	return AWARD_CATEGORIES.map((category) => ({
		category,
		winner: rows.get(category)?.winner ?? null,
	}));
}

export const getAgendaTool: McpToolDefinition = {
	name: "get_agenda",
	audience: "officer",
	annotations: { readOnlyHint: true },
	config: {
		title: "Get agenda",
		description:
			"One meeting's agenda: length in minutes, club-local end time, theme, Word of the Day, whether it is locked, " +
			"the location (`location`, with `venueId`, `room` and the venue's `address`), " +
			"and every role slot with its assignee or `open`. Slot ids from here " +
			"are what role assignment takes. `runSheet` is the timed agenda: each " +
			"row's id, kind, label, minutes, start time and flex range, and when " +
			"it ends against the booked slot (`overByMinutes`, positive is over). " +
			"Row ids from there are what edit_agenda takes. A `status` of " +
			'"cancelled" means every write tool refuses this meeting until ' +
			"restore_meeting puts it back. `awards` is the three ribbon winners " +
			"(best_speaker, best_evaluator, best_table_topics), each a member, " +
			"guest or write-in name, or null when none is recorded. " +
			"`tableTopicsSpeakers` is who spoke in table topics, in order, each " +
			"with the id record_table_topics takes. `readiness` lists what is still " +
			"missing before an upcoming meeting (open or unconfirmed roles, " +
			"theme, Word of the Day, Table Topics, speech details); it is null " +
			"once the meeting is completed, cancelled or past. " +
			"`firstTimeRoles` lists who holds a role at this club for the first time " +
			"(empty until the club has four earlier meetings in the app). " +
			"`guestBookUrl` is the link to paste in the call chat so online guests add themselves to this meeting's guest list.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club } = await authorizeTokenForMeeting(ctx, args.meetingId);

		const [meeting] = await db
			.select({
				id: meetings.id,
				scheduledAt: meetings.scheduledAt,
				lengthMinutes: meetings.lengthMinutes,
				status: meetings.status,
				theme: meetings.theme,
				wordOfTheDay: meetings.wordOfTheDay,
				// Read for `readiness` only; it is not in the output below.
				tableTopicsNotes: meetings.tableTopicsNotes,
				wodDefinition: meetings.wodDefinition,
				wodExample: meetings.wodExample,
				venueId: meetings.venueId,
				room: meetings.room,
				...VENUE_JOIN_COLUMNS,
				// Read ONLY to decide whether the meeting has a call link, through
				// `normalizePresentationUrl` like the meeting page does; the value is
				// never returned.
				joinUrl: meetings.joinUrl,
				clubSlug: clubs.slug,
			})
			.from(meetings)
			.innerJoin(clubs, eq(clubs.id, meetings.clubId))
			.leftJoin(venues, eq(venues.id, meetings.venueId))
			.where(eq(meetings.id, args.meetingId))
			.limit(1);
		// Unreachable: authorization above resolved this meeting's club. Fail
		// closed rather than rendering an agenda for nothing.
		if (!meeting) throw new McpError("NOT_FOUND", "Meeting not found.");

		const [slots, draft, awards, tableTopicsSpeakers] = await Promise.all([
			loadMeetingSlots(meeting.id),
			readAgendaSnapshot(meeting.id),
			loadAwards(meeting.id),
			loadTableTopicsList(db, meeting.id),
		]);
		const { date, time, weekday } = clubLocalParts(
			meeting.scheduledAt,
			club.timezone,
		);

		return {
			meetingId: meeting.id,
			clubId: club.clubId,
			date,
			weekday,
			time,
			lengthMinutes: meeting.lengthMinutes,
			// Club-local ISO with offset: start + length.
			endsAt: meetingEndsAt(
				meeting.scheduledAt,
				meeting.lengthMinutes,
				club.timezone,
			),
			timezone: club.timezone,
			meetingNumber: await resolveMeetingNumber(meeting.id),
			status: meeting.status,
			// A completed meeting rejects every agenda edit (#150 / ADR-0012), so
			// say so up front rather than letting a caller plan changes that the
			// write tools will refuse.
			locked: isMeetingLocked(meeting.status),
			theme: meeting.theme,
			location: joinedLocation(meeting),
			// The pick behind `location` (#1705): the ids and the address, so a
			// caller can tell which venue it is and set the room without re-typing.
			venueId: meeting.venueId,
			room: meeting.room,
			address: venueParts(
				{ name: meeting.venueName, address: meeting.venueAddress },
				meeting.room,
			).address,
			// The page to paste in the call chat (#1690). Null when there is no call
			// to paste it in, or the meeting is cancelled.
			guestBookUrl: hasMeetingGuestLink(meeting.joinUrl, meeting.status)
				? appBaseUrl() +
					promoGuestBookPath(
						meeting.clubSlug,
						await resolveMeetingUrlKey(
							club.clubId,
							meeting.scheduledAt,
							club.timezone,
						),
					)
				: null,
			wordOfTheDay: meeting.wordOfTheDay,
			wodDefinition: meeting.wodDefinition,
			wodExample: meeting.wodExample,
			slots: slots.map((s) => ({
				slotId: s.id,
				role: s.roleName,
				roleKey: s.roleKey,
				slotIndex: s.slotIndex,
				assignee: s.assigneeName
					? {
							kind: s.assigneeIsGuest
								? ("guest" as const)
								: ("member" as const),
							id: s.assigneeIsGuest ? s.assigneeGuestId : s.assigneeId,
							name: s.assigneeName,
						}
					: null,
				// Which speaker slot this evaluator is paired with, so a caller can
				// keep the pairing intact when it moves people around.
				evaluatesSlotId: s.evaluatesSlotId,
				// Present only when a speech is linked to the slot. Speakers fill in
				// their own details; an empty speaker slot is the normal state.
				speechTitle: s.speechTitle,
			})),
			runSheet: draft ? agendaRunSheet(draft) : null,
			// The recorded ribbon winners (#1172), so an assistant can tell whether
			// they are already entered before it calls `set_awards`.
			awards,
			// Who spoke in table topics (#1575), in order, with the row ids
			// `record_table_topics` removes and moves by. Roll-derived, like
			// `awards`: this tool is an OFFICER tool, so a signed-out reader, a
			// non-member and a plain member are refused before any of it is read
			// (#1259); a test pins that.
			tableTopicsSpeakers,
			// Who is in a role for the first time at this club (#1679), so "who is
			// doing a role for the first time on Thursday?" answers from plain
			// language. Officer audience, like the rest of this tool; names and
			// roles only, no contact details. Empty until the club has 4 earlier
			// meetings in the app (an imported history has none to compare).
			// Never the caller's own entry: an officer sees nothing about themself.
			firstTimeRoles: (await firstTimeRoleHolders(meeting.id))
				.filter((h) => h.memberId !== club.membershipId)
				.map((h) => ({
					memberId: h.memberId,
					name: h.name,
					role: h.roleName,
					isSpeaker: h.isSpeaker,
				})),
			// What is still missing before an upcoming meeting (#963), derived by the
			// function the meeting page's "Before the meeting" panel reads, from the
			// SAME slot rows, so the two cannot disagree. Gaps carry a slot label and
			// a display name, never contact details. Null once there is nothing left
			// to prepare: cancelled, completed, or past in the club's own calendar.
			readiness: showsMeetingReadiness({
				status: meeting.status,
				scheduledAt: meeting.scheduledAt,
				timezone: club.timezone,
				now: new Date(),
			})
				? meetingReadiness({ meeting, slots })
				: null,
		};
	},
};
