// Lineup blast (#1024): one message listing the filled role slots on a meeting
// in agenda order (confirmed or only claimed), then ONE line naming every open
// role (#1719).
//
// Pure and client-safe: no `#/db`. The meeting page's Lineup blast sheet and
// the `get_lineup_blast` MCP tool both build their text HERE, from the same
// `LineupBlastData` the server loads (footer origin included), so the button and the connector cannot
// draft different messages.
//
// ## The app drafts; a human sends
//
// Nothing here sends anything (`nudge.ts`). The output is copied by a person
// and pasted into their own WhatsApp or mail app. This is NOT the automatic
// open-role broadcast rejected in #273 / #7.
//
// ## The video-call link is never in the draft
//
// `LineupBlastData` has no field for it, by construction. The footer links
// the PUBLIC meeting page (`promoMeetingPath`), which is where that link lives
// (#731/#754). `lineup-blast.test.ts` sweeps this file and the sheet raw, so
// neither may even NAME the field, comments included.

import type { slotStatusEnum } from "#/db/schema";
import { buildRoleCounts, slotLabel } from "#/lib/agenda";
import { escapeHtml } from "#/lib/html-escape";
import {
	MAILTO_MAX_LENGTH,
	promoDate,
	promoMeetingPath,
	promoTime,
	rsvpPageUrl,
} from "#/lib/promo-template";

/**
 * Who may draft a lineup blast (#1024 decision "Who"): a club admin, an
 * officer (an open officer term), or the holder of THIS meeting's Toastmaster
 * slot. Nobody else, and no guest.
 *
 * The ONE statement of that rule. The server fns decide through it
 * (`lineup-blast-logic.ts`), and the meeting page shows the button only on
 * their answer. `get_lineup_blast` is NARROWER: `authorizeTokenForMeeting`
 * admits admins and officers only, so a Toastmaster who is neither has no
 * connector access. It cites this rule, but its gate is the token check.
 */
export function mayDraftLineupBlast(viewer: {
	isAdmin: boolean;
	isOfficer: boolean;
	holdsToastmasterSlot: boolean;
}): boolean {
	return viewer.isAdmin || viewer.isOfficer || viewer.holdsToastmasterSlot;
}

export const LINEUP_BLAST_REFUSED_MESSAGE =
	"Only club admins, officers and this meeting's Toastmaster can draft the lineup.";

/** A slot's state, as `slot_status` stores it. A type-only import, erased at
 *  build, so this module stays client-safe. */
export type LineupSlotStatus = (typeof slotStatusEnum.enumValues)[number];

/** One role slot, as the draft needs it — and nothing else (no contact). */
export interface LineupSlot {
	roleName: string;
	slotIndex: number;
	slotsUnordered?: boolean;
	status: LineupSlotStatus;
	assigneeName: string | null;
}

/** Everything a lineup draft is built from. Loaded by
 *  `loadPublicLineupBlastData`. */
export interface LineupBlastData {
	/**
	 * The app's own base URL (`appBaseUrl()`), chosen by the SERVER so the
	 * button and `get_lineup_blast` link the same page whatever host the
	 * browser happened to load from.
	 */
	origin: string;
	club: { name: string; slug: string; timezone: string };
	meeting: {
		id: string;
		/** The canonical public URL key (`resolveMeetingUrlKey`). */
		urlKey: string;
		scheduledAt: Date | string;
	};
	/** In agenda order: role sort order, then slot index. */
	slots: LineupSlot[];
}

export type LineupLineState = "confirmed" | "claimed" | "open";

export interface LineupLine {
	/** "Speaker 2", numbered the way the agenda numbers it (`slotLabel`). */
	label: string;
	/** The role without its number ("Speaker"), what the open line groups by. */
	roleName: string;
	state: LineupLineState;
	/** Null for an open slot. */
	name: string | null;
	/**
	 * What follows the name: `CONFIRMED_MARK` for a confirmed line, "" for a
	 * claimed one (the missing mark is the prompt to confirm) and "" for an
	 * open one, which is never printed on its own line (`openRolesLine`). The
	 * text, the HTML and the sheet's preview all print THIS, so no surface
	 * decides a line's wording for itself.
	 */
	mark: string;
}

export interface LineupBlast {
	subject: string;
	/** WhatsApp / plain text: emoji markers stand in for colour. */
	text: string;
	/** Rich text for an email: the open roles in red. */
	html: string;
	lines: LineupLine[];
	openCount: number;
	/** "🙋 Still open (3): Speaker ×2, Timer", or null when nothing is open. */
	openLine: string | null;
}

export const CONFIRMED_MARK = "✅";
export const OPEN_MARK = "🙋";
/** A readable red, as an inline style: a mail client drops a `<style>` block
 *  on paste, never an inline one. */
export const NEEDED_STYLE = "color:#d00000";

/**
 * A slot's state. An assignee is required for anything but open: a `claimed`
 * row whose holder was deleted has no name to print, so it reads as open
 * rather than as "Timer – –".
 */
function lineState(slot: LineupSlot): LineupLineState {
	const name = slot.assigneeName?.trim();
	if (!name || slot.status === "open") return "open";
	return slot.status === "confirmed" ? "confirmed" : "claimed";
}

export function lineupLines(slots: readonly LineupSlot[]): LineupLine[] {
	const counts = buildRoleCounts([...slots]);
	return slots.map((slot) => {
		const state = lineState(slot);
		return {
			label: slotLabel(slot, counts),
			roleName: slot.roleName,
			state,
			name: state === "open" ? null : (slot.assigneeName?.trim() ?? null),
			mark: state === "confirmed" ? CONFIRMED_MARK : "",
		};
	});
}

/**
 * The ONE open-roles line (#1719): each role once by its unnumbered name, in
 * the agenda order of its first open slot, with ` ×n` when it has more than
 * one open slot. Null when nothing is open.
 */
export function openRolesLine(lines: readonly LineupLine[]): string | null {
	const counts = new Map<string, number>();
	let total = 0;
	for (const line of lines) {
		if (line.state !== "open") continue;
		counts.set(line.roleName, (counts.get(line.roleName) ?? 0) + 1);
		total += 1;
	}
	if (total === 0) return null;
	const list = [...counts].map(([role, n]) => (n > 1 ? `${role} ×${n}` : role));
	return `${OPEN_MARK} Still open (${total}): ${list.join(", ")}`;
}

/** The public meeting page. Guests can open it signed out, and it is where a
 *  role is claimed or confirmed. */
export function lineupMeetingUrl(
	data: Pick<LineupBlastData, "origin"> & {
		club: { slug: string };
		meeting: { urlKey: string };
	},
): string {
	return `${data.origin}${promoMeetingPath(data.club.slug, data.meeting.urlKey)}`;
}

// `rsvpPageUrl` is defined in `promo-template.ts` (#1535) and re-exported so the
// two route callers and the wiring guard keep importing it from here.
export { rsvpPageUrl };

/** One FILLED line as plain text. A claimed line carries no mark: the missing
 *  ✅ is the prompt to confirm (#1719, superseding the 2026-09-28 decision of
 *  #1024 to end it on a bare dash). */
function lineText(line: LineupLine): string {
	return line.mark
		? `${line.label} – ${line.name} ${line.mark}`
		: `${line.label} – ${line.name}`;
}

function lineHtml(line: LineupLine): string {
	const head = `${escapeHtml(line.label)} – ${escapeHtml(line.name ?? "")}`;
	return line.mark ? `${head} ${escapeHtml(line.mark)}` : head;
}

/** Build the draft. Everything it prints, the footer link included, comes
 *  from `data`, so two callers handed the same data draft the same bytes. */
export function buildLineupBlast(data: LineupBlastData): LineupBlast {
	const tz = data.club.timezone;
	const date = promoDate(data.meeting.scheduledAt, tz);
	const time = promoTime(data.meeting.scheduledAt, tz);
	const lines = lineupLines(data.slots);
	const openCount = lines.filter((l) => l.state === "open").length;
	const openLine = openRolesLine(lines);
	const filled = lines.filter((l) => l.state !== "open");
	const url = lineupMeetingUrl(data);

	const heading = `🎤 ${data.club.name} lineup`;
	const when = `📅 ${date}, ${time}`;
	const subject = `${data.club.name} lineup: ${date}`;

	const text = [
		`*${heading}*\n${when}`,
		filled.map(lineText).join("\n"),
		openLine ?? "",
		`Grab a role or RSVP: ${url}`,
	]
		.filter(Boolean)
		.join("\n\n");

	const html = [
		`<p><strong>${escapeHtml(heading)}</strong><br>${escapeHtml(when)}</p>`,
		filled.length > 0 ? `<p>${filled.map(lineHtml).join("<br>")}</p>` : "",
		openLine
			? `<p><span style="${NEEDED_STYLE}">${escapeHtml(openLine)}</span></p>`
			: "",
		`<p>Grab a role or RSVP: <a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>`,
	]
		.filter(Boolean)
		.join("\n");

	return { subject, text, html, lines, openCount, openLine };
}

/**
 * The `mailto:` fallback, carrying the plain text. No recipient: the person
 * sending picks their own list. Null when the draft is too long for a
 * `mailto:` URL, where copying is the only honest option.
 */
export function lineupMailtoHref(blast: LineupBlast): string | null {
	const href = `mailto:?subject=${encodeURIComponent(blast.subject)}&body=${encodeURIComponent(blast.text)}`;
	return href.length <= MAILTO_MAX_LENGTH ? href : null;
}
