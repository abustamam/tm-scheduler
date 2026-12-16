// @vitest-environment jsdom
//
// Saved results on the public `/timer` page (#1695): the storage helpers.
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	appendResult,
	buildResult,
	editResult,
	loadResults,
	MAX_RESULTS,
	NAME_ERROR,
	newestFirst,
	RESULT_GONE,
	readResults,
	saveResults,
	TIME_ERROR,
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

describe("readResults", () => {
	// protects=loading past the cap keeps the NEWEST 200 by savedAt (the rule appendResult evicts by), in storage order;
	// fails_when=the first 200 in storage order are kept instead, so a newer entry stored late is lost;
	// no_claim=the page's list order (newestFirst)
	it("keeps the newest MAX_RESULTS by savedAt, not the first in storage order", () => {
		const list = Array.from({ length: MAX_RESULTS + 2 }, (_, i) =>
			entry({ id: `r${i}`, savedAt: 1000 + i }),
		);
		// Stored out of order: the two newest sit first, the two oldest last.
		const stored = [list[201], list[200], ...list.slice(0, 200)];
		window.localStorage.setItem(KEY, JSON.stringify(stored));
		const r = readResults();
		expect(r.ok).toBe(true);
		expect(r.list).toHaveLength(MAX_RESULTS);
		const ids = new Set(r.list.map((x) => x.id));
		expect(ids.has("r201") && ids.has("r200")).toBe(true);
		expect(ids.has("r0") || ids.has("r1")).toBe(false);
		expect(r.list.slice(0, 2).map((x) => x.id)).toEqual(["r201", "r200"]);
	});

	// protects=unreadable storage is reported as a failure, not as "nothing saved";
	// fails_when=a throwing getItem or a non-list value reads as ok:true;
	// no_claim=missing key, which is an empty list
	it("reports ok:false when storage throws or holds a non-list", () => {
		expect(readResults()).toEqual({ ok: true, list: [] });
		window.localStorage.setItem(KEY, "{}");
		expect(readResults().ok).toBe(false);
		window.localStorage.setItem(KEY, "not json");
		expect(readResults().ok).toBe(false);
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		expect(readResults().ok).toBe(false);
	});
});

describe("newestFirst", () => {
	// protects=newest first by savedAt, a tie putting the later-stored entry first;
	// fails_when=storage order leaks through, or a tie reverses;
	// no_claim=stability beyond ties
	it("orders by savedAt descending with later-stored first on a tie", () => {
		const out = newestFirst([
			entry({ id: "a", savedAt: 5 }),
			entry({ id: "b", savedAt: 9 }),
			entry({ id: "c", savedAt: 5 }),
		]);
		expect(out.map((r) => r.id)).toEqual(["b", "c", "a"]);
	});
});

describe("buildResult", () => {
	const base = {
		marks: { green: 5, yellow: 6, red: 7 },
		presetLabel: "Speech",
		entered: true,
	};
	// protects=one path validates the name, then the time, and trims the name;
	// fails_when=an empty name or null time yields an entry, or the order of the messages swaps;
	// no_claim=id and savedAt values
	it("returns the name error first, then the time error, else an entry", () => {
		expect(buildResult({ ...base, name: "  ", seconds: null }).error).toBe(
			NAME_ERROR,
		);
		expect(buildResult({ ...base, name: "Ana", seconds: null }).error).toBe(
			TIME_ERROR,
		);
		const ok = buildResult({ ...base, name: " Ana ", seconds: 90 });
		expect(ok.entry).toMatchObject({ name: "Ana", elapsedSeconds: 90 });
	});
});

describe("editResult (#1878)", () => {
	const list = [
		entry({ id: "a", savedAt: 100 }),
		entry({ id: "b", name: "Ben", savedAt: 200 }),
	];

	// protects=an edit replaces name and time on ONE entry and keeps id, marks, preset label and savedAt, so the list does not reorder; fails_when=another entry changes, an identity field is rewritten, or the edit moves to the end of the list; no_claim=storage (use-timer-results)
	it("replaces name and time on the one entry and keeps its identity", () => {
		const r = editResult(list, "a", { name: " Ada ", seconds: 465 });
		expect(r.error).toBeNull();
		expect(r.list).toEqual([
			{ ...list[0], name: "Ada", elapsedSeconds: 465, entered: true },
			list[1],
		]);
	});

	// protects=entered turns true only when the time changed, and stays true once true; fails_when=a name-only edit marks the run typed, a changed time leaves it measured, or an edit back to the measured time clears typed; no_claim=the "typed" label
	it("marks the time typed only when it changed, and never un-types it", () => {
		const nameOnly = editResult(list, "a", { name: "Ada", seconds: 330 });
		expect(nameOnly.list?.[0]).toMatchObject({ name: "Ada", entered: false });
		const timeChanged = editResult(list, "a", { name: "Ana", seconds: 331 });
		expect(timeChanged.list?.[0].entered).toBe(true);
		const typedBefore = [entry({ entered: true })];
		const sameTime = editResult(typedBefore, "a", { name: "X", seconds: 330 });
		expect(sameTime.list?.[0].entered).toBe(true);
	});

	// protects=an empty name and an unparsed time are refused with the shared messages, name first; fails_when=either is accepted, or the messages differ from the save form's; no_claim=the 80 character limit
	it("refuses a bad name or time with the shared messages", () => {
		expect(editResult(list, "a", { name: "  ", seconds: null })).toEqual({
			list: null,
			error: NAME_ERROR,
		});
		expect(editResult(list, "a", { name: "Ada", seconds: null })).toEqual({
			list: null,
			error: TIME_ERROR,
		});
	});

	// protects=editing an id that is no longer stored says so instead of changing anything; fails_when=the edit resurrects the entry or returns the list unchanged with no error; no_claim=which tab removed it
	it("says the result is gone when the id is not in the list", () => {
		expect(editResult(list, "zzz", { name: "Ada", seconds: 60 })).toEqual({
			list: null,
			error: RESULT_GONE,
		});
	});

	// protects=a valid name and time on an id that is missing still reports the missing id only after validation passes; fails_when=a bad name on a missing id reports RESULT_GONE instead of the field error; no_claim=none beyond protects
	it("reports a field error before a missing id", () => {
		expect(editResult(list, "zzz", { name: "", seconds: 60 }).error).toBe(
			NAME_ERROR,
		);
	});
});
