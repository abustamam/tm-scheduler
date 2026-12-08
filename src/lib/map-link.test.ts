import { describe, expect, it } from "vitest";
import { directionsLink, mapLink, separateAddress } from "#/lib/map-link";

describe("mapLink", () => {
	/*
	 * protects: a street address gets a maps search link with the address encoded.
	 * fails_when: the query is not URI-encoded, or the API base changes.
	 * no_claim: says nothing about whether Google finds the address.
	 */
	it("links a street address", () => {
		expect(mapLink("12 Main St, Springfield")).toBe(
			"https://www.google.com/maps/search/?api=1&query=12%20Main%20St%2C%20Springfield",
		);
	});

	// protects=AC2: no link for a URL location, in any of its common spellings.
	// fails_when=a pasted meeting URL is sent to a map search.
	it("omits the link for a URL", () => {
		expect(mapLink("https://zoom.us/j/123")).toBeNull();
		expect(mapLink("HTTP://meet.example/abc")).toBeNull();
		expect(mapLink("  www.example.com/room ")).toBeNull();
	});

	// protects=blank and missing locations produce no link.
	it("omits the link for nothing", () => {
		expect(mapLink(null)).toBeNull();
		expect(mapLink(undefined)).toBeNull();
		expect(mapLink("   ")).toBeNull();
	});

	// protects=a room name that merely contains "http" is still an address.
	it("keeps a place whose name starts like a word, not a scheme", () => {
		expect(mapLink("Httpville Library")).not.toBeNull();
	});
});

describe("directionsLink (#1704)", () => {
	// protects=AC1: the query is the address, not the venue name;
	// fails_when=the name wins over the address.
	it("queries the address when there is one", () => {
		expect(directionsLink("9 Elm St", "Hall")).toBe(
			"https://www.google.com/maps/search/?api=1&query=9%20Elm%20St",
		);
	});

	// protects=AC2: a migrated venue (name only) keeps today's link;
	// fails_when=the fallback is dropped, or a blank address counts as an address.
	it("falls back to the venue name, also for a blank address", () => {
		const hall = "https://www.google.com/maps/search/?api=1&query=Hall";
		expect(directionsLink(null, "Hall")).toBe(hall);
		expect(directionsLink("  ", "Hall")).toBe(hall);
	});

	// protects=AC2: neither, or a URL, gives no link;
	// fails_when=a pasted meeting URL is sent to a map search.
	it("gives no link with neither, or for a URL", () => {
		expect(directionsLink(null, null)).toBeNull();
		expect(directionsLink(undefined, "https://zoom.us/j/1")).toBeNull();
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
