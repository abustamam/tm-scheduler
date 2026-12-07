// The meeting route's wiring of "Copy guest link" (#1690).
//
// The two surfaces (`MeetingToolbar`, `MeetingAttendancePanel`) take their gate
// as a prop and the component tests prove each honours it, but nothing there can
// see the ROUTE hand them the right one. A source check is the weaker tool and is
// used because mounting the whole meeting route needs its full loader; each
// assertion names the exact expression so a swap fails here.
//
// COMMENT-BLIND (`readSource`): every assertion is "must BE present", so a
// comment quoting the expression must not satisfy it after the code is gone.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const ROUTE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"club.$clubId.meeting.$meetingId.tsx",
);

const flat = readSource(ROUTE).replace(/\s+/g, " ");

/** The props of one JSX element, from its opening tag to the first `/>`. */
function tagProps(tag: string): string {
	const at = flat.indexOf(tag);
	expect(at, `${tag} not found in the meeting route`).toBeGreaterThan(-1);
	return flat.slice(at, flat.indexOf("/>", at));
}

describe("meeting route -> guest link gates (#1690)", () => {
	it("derives the path from the shared 'has a guest link' predicate", () => {
		// protects=one "has a guest link" rule (a normalized video link, not cancelled) shared with get_agenda, the promo and the invite
		// fails_when=the check reverts to a hand-rolled test (raw meeting.joinUrl, a dropped cancelled term) instead of hasMeetingGuestLink
		// no_claim=a text check: it proves the expression is present, not that the page renders the item
		expect(flat).toContain(
			"const guestBookPath = hasMeetingGuestLink(meeting.joinUrl, meeting.status) ? promoGuestBookPath(clubId, urlKey) : null;",
		);
	});

	it("hands the panel the path only for a viewer who can manage the roll", () => {
		// protects=a previewing-as-member officer and a plain member never get the panel button
		// fails_when=the panel prop loses `effectiveCanManage ?` (bare canManage ignores preview-as-member) or is fed an ungated path
		// no_claim=the panel renders the button only when given a path (component-tested)
		expect(tagProps("<MeetingAttendancePanel")).toContain(
			"guestBookPath={effectiveCanManage ? guestBookPath : null}",
		);
	});

	it("hands the toolbar the computed path, which gates itself on canEdit", () => {
		// protects=the toolbar's menu item reads the same computed path as the panel, so the two cannot disagree about a link
		// fails_when=the toolbar prop is dropped or fed another source (a recomputed or hand-built path)
		// no_claim=the toolbar's own `canEdit && guestBookPath` gate is component-tested (guest-link-copy.test.tsx), not asserted here
		expect(tagProps("<MeetingToolbar")).toContain(
			"guestBookPath={guestBookPath}",
		);
	});
});
