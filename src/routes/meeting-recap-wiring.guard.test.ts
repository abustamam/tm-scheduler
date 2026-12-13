/**
 * The Meeting recap entry (#1760) between the meeting route and what it feeds.
 * The hook and toolbar tests prove each honours what it is given; the route
 * cannot be mounted in vitest, so a wrong prop on the route is invisible to
 * them (the #319 shape). Read from source, comment-blind (`readSource`).
 */
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const ROUTE = "src/routes/club.$clubId.meeting.$meetingId.tsx";

describe("meeting recap wiring (#1760)", () => {
	// protects=the route hands the hook `completed` from the meeting's status, wires the toolbar item to setRecapOpen, and mounts the sheet behind canMeetingRecap && recapOpen; fails_when=completed is hard-coded or read from another field, the toolbar flag or handler is dropped, or the sheet mounts without the gate; no_claim=runtime behaviour, which the hook, toolbar and sheet tests cover
	it("passes completed from meeting.status and wires the toolbar and sheet", () => {
		const route = readSource(ROUTE);
		expect(route).toMatch(/completed:\s*meeting\.status\s*===\s*"completed"/);
		expect(route).toMatch(/canMeetingRecap=\{canMeetingRecap\}/);
		expect(route).toMatch(
			/onMeetingRecap=\{\(\)\s*=>\s*setRecapOpen\(true\)\}/,
		);
		expect(route).toMatch(
			/\{canMeetingRecap\s*&&\s*recapOpen\s*\?\s*\(\s*<MeetingRecapSheet/,
		);
	});
});
