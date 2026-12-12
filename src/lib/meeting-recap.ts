// Meeting recap (#1759, part 1 of #1744): the follow-up an officer sends the
// club AFTER a meeting. Who held which role, the speeches, Table Topics,
// awards, attendance, and what is coming next.
//
// Pure and client-safe: type-only imports from `#/server/*`. The sheet (part 2)
// and the connector tool (part 3) both build their text HERE, from the same
// `MeetingRecapData` the server loads, so the button and the connector cannot
// draft different messages. Pattern: `lineup-blast.ts`.
//
// ## The app drafts; a human sends
//
// Nothing here sends anything (ADR-0028). The output is copied by a person into
// their own WhatsApp or mail app.
//
// ## Names
//
// A guest's name is cut to a first name by the LOADER, never here: a guest's
// full name does not leave the server inside `MeetingRecapData`. The builder
// prints the names it is given.
//
// ## Excluded by design
//
// Timings, action items, business notes, vote counts, the minutes link,
// absentees, contact details and video-call links. `MeetingRecapData` has no
// field for any of them.

import { escapeHtml } from "#/lib/html-escape";
import {
	type LineupSlot,
	lineupLines,
	lineupMeetingUrl,
	mayDraftLineupBlast,
	NEEDED_STYLE,
	openRolesLine,
} from "#/lib/lineup-blast";
import { MAILTO_MAX_LENGTH, promoDate } from "#/lib/promo-template";

export interface RecapRole {
	/** "Grammarian", "Evaluator 2": numbered the way the agenda numbers it. */
	label: string;
	name: string;
}

export interface RecapSpeech {
	label: string;
	name: string;
	title: string | null;
	/** "Path · Project · Level 1", or null when none of the three is set. */
	project: string | null;
}

export interface RecapNextMeeting {
	scheduledAt: Date | string;
	theme: string | null;
	urlKey: string;
	/** Mapped exactly as `loadPublicLineupBlastData` maps them. */
	slots: LineupSlot[];
}

export interface MeetingRecapData {
	origin: string;
	club: { name: string; slug: string; timezone: string };
	meeting: {
		id: string;
		urlKey: string;
		scheduledAt: Date | string;
		theme: string | null;
		meetingNumber: number | null;
	};
	/** Filled non-speaker slots, agenda order. */
	roles: RecapRole[];
	/** Filled speaker slots, agenda order. */
	speeches: RecapSpeech[];
	/** Names in sort order. */
	tableTopics: string[];
	/** Only awards with a winner, in `AWARD_CATEGORIES` order. */
	awards: { label: string; name: string }[];
	attendance: { members: number; guests: number };
	next: RecapNextMeeting | null;
}

export interface MeetingRecap {
	subject: string;
	/** WhatsApp / plain text. */
	text: string;
	/** Rich text for an email. */
	html: string;
}

/** The recap's name for the lineup's rule: one rule, one statement. */
export function mayDraftMeetingRecap(viewer: {
	isAdmin: boolean;
	isOfficer: boolean;
	holdsToastmasterSlot: boolean;
}): boolean {
	return mayDraftLineupBlast(viewer);
}

export const MEETING_RECAP_REFUSED_MESSAGE =
	"Only club admins, officers and this meeting's Toastmaster can draft the recap.";

export const MEETING_NOT_COMPLETED_MESSAGE =
	"The recap is drafted once the meeting is completed. Complete the meeting first.";

const ALL_FILLED_LINE = "Every role is filled — see you there.";

/** "<date>[ · <theme>]". */
function whenLine(
	scheduledAt: Date | string,
	timezone: string,
	theme: string | null,
): string {
	const date = promoDate(scheduledAt, timezone);
	const t = theme?.trim();
	return t ? `${date} · ${t}` : date;
}

function speechText(s: RecapSpeech): string {
	let out = `${s.label}: ${s.name}`;
	if (s.title) out += ` — “${s.title}”`;
	if (s.project) out += ` (${s.project})`;
	return out;
}

function speechHtml(s: RecapSpeech): string {
	let out = `${escapeHtml(s.label)}: ${escapeHtml(s.name)}`;
	if (s.title) out += ` — “${escapeHtml(s.title)}”`;
	if (s.project) out += ` (${escapeHtml(s.project)})`;
	return out;
}

function attendanceLine(a: { members: number; guests: number }): string {
	const members = `${a.members} ${a.members === 1 ? "member" : "members"}`;
	if (a.guests <= 0) return `${members} attended.`;
	const guests = `${a.guests} ${a.guests === 1 ? "guest" : "guests"}`;
	return `${members} and ${guests} attended — welcome to our ${a.guests === 1 ? "guest" : "guests"}!`;
}

export function buildMeetingRecap(data: MeetingRecapData): MeetingRecap {
	const tz = data.club.timezone;
	const club = data.club.name;
	const n = data.meeting.meetingNumber;
	const recapName = n == null ? "Meeting recap" : `Meeting #${n} recap`;
	const date = promoDate(data.meeting.scheduledAt, tz);
	const when = whenLine(data.meeting.scheduledAt, tz, data.meeting.theme);
	const heading = `🎤 ${club} — ${recapName}`;
	const subject = `${club} — ${recapName}, ${date}`;
	const meetingUrl = lineupMeetingUrl(data);

	// Each block is a heading (or none) plus its lines, in text and HTML.
	interface Block {
		head: string | null;
		text: string[];
		html: string[];
	}
	const blocks: Block[] = [];
	const section = (
		head: string,
		items: string[],
		htmlItems: string[] = items.map(escapeHtml),
	) => {
		if (items.length === 0) return;
		blocks.push({ head, text: items, html: htmlItems });
	};

	blocks.push({
		head: null,
		text: [`*${heading}*`, `📅 ${when}`],
		html: [`<strong>${escapeHtml(heading)}</strong>`, escapeHtml(`📅 ${when}`)],
	});
	section(
		"Roles",
		data.roles.map((r) => `${r.label}: ${r.name}`),
	);
	section(
		"Speeches",
		data.speeches.map(speechText),
		data.speeches.map(speechHtml),
	);
	if (data.tableTopics.length > 0) {
		section(
			"Table Topics",
			[data.tableTopics.join(", ")],
			[escapeHtml(data.tableTopics.join(", "))],
		);
	}
	section(
		"Awards",
		data.awards.map((a) => `🏆 ${a.label}: ${a.name}`),
	);
	const attendance = attendanceLine(data.attendance);
	blocks.push({
		head: null,
		text: [attendance],
		html: [escapeHtml(attendance)],
	});

	if (data.next) {
		const next = data.next;
		const nextWhen = whenLine(next.scheduledAt, tz, next.theme);
		const nextUrl = lineupMeetingUrl({
			origin: data.origin,
			club: data.club,
			meeting: { urlKey: next.urlKey },
		});
		const open = openRolesLine(lineupLines(next.slots));
		const openText = open ?? ALL_FILLED_LINE;
		const openHtml = open
			? `<span style="${NEEDED_STYLE}">${escapeHtml(open)}</span>`
			: escapeHtml(ALL_FILLED_LINE);
		blocks.push({
			head: null,
			text: [
				`*Next meeting*: ${nextWhen}`,
				openText,
				`Grab a role or RSVP: ${nextUrl}`,
			],
			html: [
				`<strong>Next meeting</strong>: ${escapeHtml(nextWhen)}`,
				openHtml,
				`Grab a role or RSVP: <a href="${escapeHtml(nextUrl)}">${escapeHtml(nextUrl)}</a>`,
			],
		});
	}

	blocks.push({
		head: null,
		text: [`Meeting page: ${meetingUrl}`],
		html: [
			`Meeting page: <a href="${escapeHtml(meetingUrl)}">${escapeHtml(meetingUrl)}</a>`,
		],
	});

	const text = blocks
		.map((b) => (b.head ? [`*${b.head}*`, ...b.text] : b.text).join("\n"))
		.join("\n\n");
	const html = blocks
		.map(
			(b) =>
				`<p>${(b.head ? [`<strong>${escapeHtml(b.head)}</strong>`, ...b.html] : b.html).join("<br>")}</p>`,
		)
		.join("\n");

	return { subject, text, html };
}

/** The `mailto:` fallback; null when the draft is too long for one. */
export function meetingRecapMailtoHref(recap: MeetingRecap): string | null {
	const href = `mailto:?subject=${encodeURIComponent(recap.subject)}&body=${encodeURIComponent(recap.text)}`;
	return href.length <= MAILTO_MAX_LENGTH ? href : null;
}
