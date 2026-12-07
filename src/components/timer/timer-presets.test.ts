// @vitest-environment jsdom
//
// Saved results on the public `/timer` page (#1695): the storage helpers.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	appendResult,
	loadResults,
	MAX_RESULTS,
	saveResults,
	type TimerResult,
} from "./timer-presets";

const KEY = "gavelup:timer:results";

const entry = (over: Partial<TimerResult> = {}): TimerResult => ({
	id: "a",
	name: "Ana",
	elapsedSeconds: 330,
	marks: { green: 5, yellow: 6, red: 7 },
	presetLabel: "Speech",
	entered: false,
	savedAt: 1000,
	...over,
});

beforeEach(() => {
	window.localStorage.clear();
	vi.restoreAllMocks();
});

describe("loadResults / saveResults", () => {
	// protects=a saved list reads back unchanged, and an empty save removes the key;
	// fails_when=a field is dropped or reshaped on the round trip, or [] leaves "[]" behind;
	// no_claim=nothing about the UI or about storage that throws
	it("round-trips a valid list and removes the key when emptied", () => {
		const list = [entry(), entry({ id: "b", name: "Ben", entered: true })];
		expect(saveResults(list)).toBe(true);
		expect(loadResults()).toEqual(list);
		expect(saveResults([])).toBe(true);
		expect(window.localStorage.getItem(KEY)).toBeNull();
		expect(loadResults()).toEqual([]);
	});

	// protects=a corrupt key never throws and reads as no results;
	// fails_when=JSON.parse or a non-array value escapes loadResults;
	// no_claim=that the corrupt value is repaired or removed
	it.each([
		"not json {",
		'{"id":"a"}',
		"null",
		"42",
	])("reads %s as an empty list", (raw) => {
		window.localStorage.setItem(KEY, raw);
		expect(loadResults()).toEqual([]);
	});

	// protects=one bad entry costs only itself, and each validation rule bites;
	// fails_when=any listed defect survives, or a good neighbour is dropped with it;
	// no_claim=the order of the surviving entries beyond file order
	it("drops each malformed entry and keeps the good ones", () => {
		const good = entry({ id: "good" });
		const bad: unknown[] = [
			{ ...entry({ id: "1" }), name: "" },
			{ ...entry({ id: "2" }), name: "x".repeat(81) },
			{ ...entry({ id: "3" }), elapsedSeconds: 1.5 },
			{ ...entry({ id: "4" }), elapsedSeconds: -1 },
			{ ...entry({ id: "5" }), marks: { green: 5, yellow: 5, red: 7 } },
			{ ...entry({ id: "6" }), marks: { green: 0, yellow: 6, red: 7 } },
			{ ...entry({ id: "7" }), marks: { green: "5", yellow: 6, red: 7 } },
			{ ...entry({ id: "8" }), presetLabel: "" },
			{ ...entry({ id: "9" }), entered: "no" },
			{ ...entry({ id: "10" }), savedAt: Number.POSITIVE_INFINITY },
			{ ...entry({ id: "" }) },
			"a string",
			null,
		];
		const dup = entry({ id: "good", name: "Second" });
		window.localStorage.setItem(KEY, JSON.stringify([...bad, good, dup]));
		expect(loadResults()).toEqual([good]);
	});

	// protects=a refused write is reported, not thrown;
	// fails_when=saveResults lets setItem's exception out or returns true;
	// no_claim=what the page shows on failure
	it("returns false when storage refuses the write", () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("quota");
		});
		expect(saveResults([entry()])).toBe(false);
	});
});

describe("appendResult", () => {
	// protects=the 201st result evicts the one with the smallest savedAt, wherever it sits;
	// fails_when=the cap is not enforced, or the newest or first-in-array is dropped instead;
	// no_claim=the page's notice text
	it("evicts the oldest by savedAt at the cap", () => {
		const full = Array.from({ length: MAX_RESULTS }, (_, i) =>
			entry({ id: `r${i}`, savedAt: 1000 + (i === 7 ? -500 : i) }),
		);
		const { list, evicted } = appendResult(
			full,
			entry({ id: "new", savedAt: 9000 }),
		);
		expect(evicted).toBe(true);
		expect(list).toHaveLength(MAX_RESULTS);
		expect(list.some((r) => r.id === "r7")).toBe(false);
		expect(list.some((r) => r.id === "new")).toBe(true);
	});

	// protects=below the cap nothing is evicted;
	// fails_when=appendResult drops an entry early;
	// no_claim=ordering
	it("keeps everything below the cap", () => {
		const { list, evicted } = appendResult([entry()], entry({ id: "b" }));
		expect(evicted).toBe(false);
		expect(list).toHaveLength(2);
	});
});
