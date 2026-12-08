import { describe, expect, it } from "vitest";
import {
	effectiveVenue,
	separateAddress,
	venueFull,
	venueLabel,
	venueParts,
	venueShort,
} from "./venue";

const hall = { name: "Community Hall", address: "1 Main St" };

// protects=the label a place is shown by; fails_when=the address wins over the name or a blank name hides the address; no_claim=nothing about rooms or the database
describe("venueLabel", () => {
	it("prefers the name", () => {
		expect(venueLabel(hall)).toBe("Community Hall");
	});
	it("falls back to the address when the name is blank or null", () => {
		expect(venueLabel({ name: null, address: "1 Main St" })).toBe("1 Main St");
		expect(venueLabel({ name: "  ", address: "1 Main St" })).toBe("1 Main St");
	});
});

// protects=the one-line string every existing reader shows; fails_when=a room shows without a venue, or the separator or order changes; no_claim=the address is never in the short form
describe("venueShort", () => {
	it("is null with no venue, even with a room", () => {
		expect(venueShort(null, null)).toBeNull();
		expect(venueShort(null, "100")).toBeNull();
	});
	it("is the label alone with no room", () => {
		expect(venueShort(hall, null)).toBe("Community Hall");
		expect(venueShort(hall, " ")).toBe("Community Hall");
	});
	it("joins the label and the room", () => {
		expect(venueShort(hall, "Room B")).toBe("Community Hall · Room B");
	});
});

// protects=the full rendering #1704 builds on; fails_when=the address is dropped, or an address-only venue repeats its address; no_claim=how a surface lays the two out
describe("venueFull", () => {
	it("returns the short line and the address", () => {
		expect(venueFull(hall, "Room B")).toEqual({
			line: "Community Hall · Room B",
			address: "1 Main St",
		});
	});
	it("has a null address when the venue has none, and nothing without a venue", () => {
		expect(venueFull({ name: "Zoom", address: null }, null).address).toBeNull();
		expect(venueFull(null, null)).toEqual({ line: null, address: null });
	});
});

// protects=the inherit rule for top-up, the agenda plan and the form prefill; fails_when=the pair is mixed (club room under a rule venue) or the rule is ignored; no_claim=nothing about which side is newer
describe("effectiveVenue", () => {
	const club = { venueId: "club-v", room: "Club room" };
	it("uses the rule's pair when the rule has a venue", () => {
		expect(effectiveVenue({ venueId: "rule-v", room: "100" }, club)).toEqual({
			venueId: "rule-v",
			room: "100",
		});
	});
	it("does not borrow the club's room for a rule with a venue and no room", () => {
		expect(effectiveVenue({ venueId: "rule-v", room: null }, club)).toEqual({
			venueId: "rule-v",
			room: null,
		});
	});
	it("uses the club's pair when the rule has no venue, whatever its room", () => {
		expect(effectiveVenue({ venueId: null, room: null }, club)).toEqual(club);
		expect(effectiveVenue(null, club)).toEqual(club);
	});
	it("is the empty pair when neither has a venue", () => {
		expect(effectiveVenue(null, { venueId: null, room: null })).toEqual({
			venueId: null,
			room: null,
		});
	});
});

describe("separateAddress (#1704)", () => {
	// protects=AC3: an address-only venue's label IS its address, so no second line;
	// fails_when=the address shows twice, bare or with a room.
	it("omits the address line when the label already is the address", () => {
		expect(separateAddress("9 Elm St", "9 Elm St")).toBeNull();
		expect(separateAddress("9 Elm St · Room 2", "9 Elm St")).toBeNull();
	});

	// protects=AC1: a named venue gets its address line;
	// fails_when=a blank address draws an empty line, or a named venue loses it.
	it("returns the address under a named venue's label", () => {
		expect(separateAddress("Hall · Room 2", "9 Elm St")).toBe("9 Elm St");
		expect(separateAddress("Hall", " ")).toBeNull();
		expect(separateAddress("Hall", null)).toBeNull();
	});
});

describe("venueParts (#1704)", () => {
	// protects=one blank-is-null rule for every payload; fails_when=a blank name or address comes back as "" or untrimmed
	it("returns the trimmed address and bare name, never the room", () => {
		expect(
			venueParts({ name: " Hall ", address: " 9 Elm St " }, "Room 2"),
		).toEqual({
			address: "9 Elm St",
			venueName: "Hall",
		});
	});
	it("maps blank or missing to null", () => {
		expect(venueParts({ name: "  ", address: "\t" }, "Room 2")).toEqual({
			address: null,
			venueName: null,
		});
		expect(venueParts({ name: null, address: "9 Elm St" }, null)).toEqual({
			address: "9 Elm St",
			venueName: null,
		});
		expect(venueParts(null, "Room 2")).toEqual({
			address: null,
			venueName: null,
		});
	});
});
