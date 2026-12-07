// The meeting route's wiring of "Copy guest link" (#1690).
//
// The two surfaces (`MeetingToolbar`, `MeetingAttendancePanel`) take their gate
// as a prop and the component tests prove each honours it, but nothing there can
// see the ROUTE hand them the right one. A source check is the weaker tool and is
// used because mounting the whole meeting route needs its full loader; each
// assertion names the exact expression so a swap fails here.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = readFileSync(
	resolve(__dirname, "club.$clubId.meeting.$meetingId.tsx"),
	"utf8",
);
const flat = src.replace(/\s+/g, " ");

describe("meeting route -> guest link gates (#1690)", () => {
	it("derives the path from the NORMALIZED join URL and a not-cancelled meeting", () => {
		// protects=one "has a link" rule shared with the header and #1680's online offer, and no link on a cancelled meeting
		// fails_when=the check reverts to the raw column (meeting.joinUrl / hasJoinLink) or drops the cancelled term
		// no_claim=a text check: it proves the expression is present, not that the page renders the item
		expect(flat).toContain(
			'const guestBookPath = joinUrl !== null && meeting.status !== "cancelled" ? promoGuestBookPath(clubId, urlKey) : null;',
		);
	});

	it("hands the panel the path only for a viewer who can manage, and the toolbar the same fact", () => {
		// protects=a previewing-as-member officer and a plain member never get the panel button
		// fails_when=the panel prop loses `effectiveCanManage ?` (bare canManage ignores preview-as-member) or the toolbar prop is fed another source
		// no_claim=the toolbar adds its own canManage && !cancelled gate (component-tested)
		expect(flat).toContain(
			"guestBookPath={effectiveCanManage ? guestBookPath : null}",
		);
		expect(flat).toContain("hasJoinUrl={guestBookPath !== null}");
	});
});
