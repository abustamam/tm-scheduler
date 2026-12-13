import { describe, expect, it } from "vitest";
import { plural } from "./plural";

describe("plural", () => {
	// protects=a count and its noun agree: 1 is singular, 0 and 2 are plural;
	// fails_when=1 gets an "s", or 0 or 2 lose it;
	// no_claim=any non-English rule (the app is en-US, #670).
	it.each([
		[0, "0 days"],
		[1, "1 day"],
		[2, "2 days"],
	])("plural(%i, 'day') is %s", (n, out) => {
		expect(plural(n, "day")).toBe(out);
	});

	// protects=an irregular plural is taken from the third argument;
	// fails_when=it is ignored and "speechs" comes out;
	// no_claim=a default for irregular nouns.
	it.each([
		[1, "1 speech"],
		[2, "2 speeches"],
	])("plural(%i, 'speech', 'speeches') is %s", (n, out) => {
		expect(plural(n, "speech", "speeches")).toBe(out);
	});
});
