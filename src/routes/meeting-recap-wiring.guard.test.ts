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
	// protects=the route destructures canMeetingRecap and the recap open state from the useMeetingOutreach result, hands that call `completed` from the meeting's status, gives <MeetingToolbar> the hook's flag and the open handler, and mounts the sheet behind canMeetingRecap && recapOpen; fails_when=the flag is a local constant, completed is dropped or hard-coded, the prop sits outside the toolbar element, or the sheet mounts without the gate; no_claim=runtime behaviour, which the hook, toolbar and sheet tests cover
	const route = readSource(ROUTE);
	const hookCall =
		route.match(
			/const\s*\{[^}]*\}\s*=\s*useMeetingOutreach\(\{[\s\S]*?\n\t\}\);/,
		)?.[0] ?? "";
	const toolbar = route.match(/<MeetingToolbar[\s\S]*?\n\t{4}\/>/)?.[0] ?? "";

	it("finds the hook call and the toolbar element", () => {
		expect(
			hookCall.length,
			"no useMeetingOutreach({ … }) found",
		).toBeGreaterThan(0);
		expect(toolbar.length, "no <MeetingToolbar … /> found").toBeGreaterThan(0);
	});

	it("takes canMeetingRecap and the open state from the hook's result", () => {
		for (const name of ["canMeetingRecap", "recapOpen", "setRecapOpen"]) {
			expect(hookCall, name).toMatch(new RegExp(`\\b${name},`));
		}
		expect(route).not.toMatch(/const\s+canMeetingRecap\b/);
	});

	it("passes completed from meeting.status inside the hook call", () => {
		expect(hookCall).toMatch(
			/completed:\s*meeting\.status\s*===\s*"completed"/,
		);
	});

	it("wires the toolbar item to the flag and setRecapOpen inside <MeetingToolbar>", () => {
		expect(toolbar).toMatch(/canMeetingRecap=\{canMeetingRecap\}/);
		expect(toolbar).toMatch(
			/onMeetingRecap=\{\(\)\s*=>\s*setRecapOpen\(true\)\}/,
		);
	});

	it("mounts the sheet behind canMeetingRecap && recapOpen", () => {
		expect(route).toMatch(
			/\{canMeetingRecap\s*&&\s*recapOpen\s*\?\s*\(\s*<MeetingRecapSheet/,
		);
	});
});
