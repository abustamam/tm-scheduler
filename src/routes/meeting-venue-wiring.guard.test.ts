/**
 * Wiring guard (#1704): the public meeting page hands `VenuePlace` its props
 * from the loader's meeting. `VenuePlace` is tested through its props, so it
 * cannot see a WRONG prop: `venueName={meeting.location}` would put the room
 * in the Directions query and stay green everywhere else.
 *
 * Reads the props from the real route source. Does NOT render the page.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = readFileSync(
	resolve(__dirname, "club.$clubId.meeting.$meetingId.tsx"),
	"utf8",
);

function venuePlaceProps(): Record<string, string> {
	const tag = /<VenuePlace\b([\s\S]*?)\/>/.exec(SRC);
	if (!tag)
		throw new Error("the meeting page no longer renders <VenuePlace />");
	const props: Record<string, string> = {};
	for (const m of tag[1]!.matchAll(/(\w+)=\{([^}]*)\}/g)) props[m[1]!] = m[2]!;
	return props;
}

describe("meeting page VenuePlace wiring (#1704)", () => {
	// protects=each VenuePlace prop reads the payload field of the same meaning;
	// fails_when=venueName reads meeting.location (the room lands in the Directions
	// query) or address reads the label; no_claim=how VenuePlace draws them.
	it("passes location, address and venueName from the matching meeting fields", () => {
		expect(venuePlaceProps()).toEqual({
			location: "meeting.location",
			address: "meeting.address",
			venueName: "meeting.venueName",
		});
	});
});
