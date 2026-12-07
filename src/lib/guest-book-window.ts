// src/lib/guest-book-window.ts
//
// When a guest-book signature counts as ATTENDANCE at a meeting, rather than as
// an advance "planning to visit" sign-up (#319).
//
// The numbers live here, not beside the query in `guest-pipeline-logic.ts`,
// because that module imports `#/db` at load — a unit test importing it throws
// `DATABASE_URL is not set`, which makes any constant defined there
// unassertable. Same rule as `speaker-limits.ts` / `minutes-render-caps.ts`.

import type { MeetingStatus } from "./meeting-lifecycle";
import { normalizePresentationUrl } from "./presentation-url";

/**
 * How early a signature still counts as "at the meeting".
 *
 * The VP-Membership officer opens the guest book to set up before the meeting
 * starts, and guests arrive early — the #374 comment cites "the VPM opens VP
 * Membership at 18:45 for a 19:00 meeting". 90 minutes covers setup and early
 * arrivals without reaching back to a previous day's meeting.
 */
export const GUEST_BOOK_GRACE_BEFORE_MS = 90 * 60 * 1000;

/**
 * How late a signature still counts. Guests mingle after the close, and the
 * officer may not circulate the QR code until the end.
 *
 * Deliberately shorter than the before-grace: a signature hours after the room
 * emptied is far more likely to be someone who followed the "Planning a visit?"
 * link from the public club page than someone still standing there.
 */
export const GUEST_BOOK_GRACE_AFTER_MS = 60 * 60 * 1000;

/**
 * Is `now` inside the window where a signature means "I am here"?
 *
 * An ABSOLUTE-time window, deliberately, rather than the club-local calendar-day
 * comparison this replaced. That comparison was wrong in both directions:
 *
 *  - It dropped real visits. `clubs.timezone` defaults to `America/Chicago` and
 *    had NO writer when this was written (`onboarding-logic.ts` inserts a club
 *    with name/slug/clubNumber only), so a Pacific club's 19:00 meeting and a
 *    guest signing at 22:10 local fell on different Chicago dates — no
 *    attendance row at all, and VP-Membership then shows "No recorded visits"
 *    for someone who was in the room. #547 gave the column a writer (Club
 *    settings → Time zone), which fixes that particular club but not the
 *    mechanism: a zone that is merely WRONG, or changed mid-season, reproduces
 *    it exactly.
 *  - It still recorded absent people. A date-key match ignores the clock, so a
 *    guest following the public CTA at 21:35 was stamped `present` at a meeting
 *    that ended at 21:00 — the same minutes pollution the gate exists to stop.
 *
 * A window keyed on the meeting's own start and length depends on neither the
 * club's timezone nor the calendar, so both failure modes disappear.
 */
export function isAtMeetingNow(
	scheduledAt: Date,
	lengthMinutes: number,
	now: Date,
): boolean {
	const start = scheduledAt.getTime();
	const end = start + lengthMinutes * 60 * 1000;
	const t = now.getTime();
	return (
		t >= start - GUEST_BOOK_GRACE_BEFORE_MS &&
		t <= end + GUEST_BOOK_GRACE_AFTER_MS
	);
}

/**
 * Does this meeting have a per-meeting guest-book link to hand out (#1690)? ONE
 * definition, used by the meeting route, `get_agenda`, the promo values and the
 * guest-invite values: the meeting has a video-call link (as the meeting page
 * reads it, through `normalizePresentationUrl`, so a junk value counts as none)
 * and is not cancelled. The link is for guests on the call, so no call, no link.
 *
 * Takes the raw stored link and the status, never the link's value onward.
 */
export function hasMeetingGuestLink(
	link: string | null | undefined,
	status: string,
): boolean {
	return normalizePresentationUrl(link) !== null && status !== "cancelled";
}

/** What a guest is told once the meeting's guest book has closed: the server's
 *  refusal copy and the page's heading, one string. */
export const GUEST_BOOK_ENDED_MESSAGE = "This meeting has ended.";

/** The toast both officer surfaces show after copying the link (#1690). */
export const GUEST_LINK_COPIED_MESSAGE = "Guest link copied";

export type MeetingGuestBookPhase = "early" | "open" | "ended" | "cancelled";

/** When the per-meeting guest book opens: the start of the signature window. */
export function meetingGuestBookOpensAt(scheduledAt: Date): Date {
	return new Date(scheduledAt.getTime() - GUEST_BOOK_GRACE_BEFORE_MS);
}

/**
 * Where a per-meeting guest-book link (#1690) is in its life. The window is
 * `isAtMeetingNow`'s, exactly: one definition of "I am here", so the club guest
 * book and this link can never disagree about it. A cancelled meeting is
 * "cancelled" whatever the clock says.
 */
export function meetingGuestBookPhase(
	m: { scheduledAt: Date; lengthMinutes: number; status: MeetingStatus },
	now: Date,
): MeetingGuestBookPhase {
	if (m.status === "cancelled") return "cancelled";
	if (now.getTime() < meetingGuestBookOpensAt(m.scheduledAt).getTime())
		return "early";
	return isAtMeetingNow(m.scheduledAt, m.lengthMinutes, now) ? "open" : "ended";
}

/**
 * "1h 12m", "3d 4h", "12m", "under a minute": how long until the guest book
 * opens, for the early page's countdown (#1690). Rounds the sub-unit DOWN, so
 * the page never claims it is open before the pure phase function agrees.
 */
export function formatOpensIn(ms: number): string {
	const totalMinutes = Math.floor(Math.max(0, ms) / 60_000);
	if (totalMinutes < 1) return "under a minute";
	const days = Math.floor(totalMinutes / 1440);
	const hours = Math.floor((totalMinutes % 1440) / 60);
	const minutes = totalMinutes % 60;
	if (days > 0) return `${days}d ${hours}h`;
	if (hours > 0) return `${hours}h ${minutes}m`;
	return `${minutes}m`;
}
