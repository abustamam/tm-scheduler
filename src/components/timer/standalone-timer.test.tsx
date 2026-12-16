// @vitest-environment jsdom
//
// The public `/timer` page (#1248), rendered as a visitor sees it, against a
// fake wall clock. `timerSignal` is NOT mocked: the transitions asserted here
// are the shared helper's, reached through the page.
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StandaloneTimer } from "./standalone-timer";
import { parseMark, validateMarks } from "./timer-presets";

const T0 = new Date("2026-10-19T12:00:00Z").getTime();
let clock = T0;

const click = async (el: HTMLElement) => {
	await act(async () => {
		fireEvent.click(el);
	});
};
const type = async (label: RegExp, value: string) => {
	await act(async () => {
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	});
};
/** Move the wall clock to `ms` after the start and let one repaint tick fire. */
async function at(ms: number) {
	clock = T0 + ms;
	await act(async () => {
		vi.setSystemTime(new Date(clock - 200));
		await vi.advanceTimersByTimeAsync(200);
	});
}
// The clock's band, never a saved result row's (rows carry data-band too).
const band = () =>
	[...document.querySelectorAll("[data-band]")]
		.find((el) => !el.closest("section[aria-labelledby=results]"))
		?.getAttribute("data-band");
const typeIn = async (form: string, label: RegExp, value: string) => {
	await act(async () => {
		fireEvent.change(
			within(screen.getByRole("form", { name: form })).getByLabelText(label),
			{ target: { value } },
		);
	});
};
const field = (label: RegExp) =>
	(screen.getByLabelText(label) as HTMLInputElement).value;
const preset = (name: string) => screen.getByRole("button", { name });

// jsdom may not define it; plain assignment is not undone by restoreAllMocks.
const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date(T0));
	clock = T0;
	window.localStorage.clear();
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	Element.prototype.scrollIntoView = originalScrollIntoView;
});

const PRESETS = [
	["Ice Breaker", "4:00", "5:00", "6:00", "6:30"],
	["Speech", "5:00", "6:00", "7:00", "7:30"],
	["Table Topics", "1:00", "1:30", "2:00", "2:30"],
	["Evaluation", "2:00", "2:30", "3:00", "3:30"],
] as const;

describe("presets fill the three fields", () => {
	for (const [name, g, y, r, dq] of PRESETS) {
		it(`${name}: ${g} / ${y} / ${r}, disqualified after ${dq}`, async () => {
			render(<StandaloneTimer />);
			await click(preset(name));
			expect(field(/^Green/)).toBe(g);
			expect(field(/^Yellow/)).toBe(y);
			expect(field(/^Red/)).toBe(r);
			expect(screen.getByText(`Disqualified after ${dq}`)).toBeTruthy();
			expect(preset(name).getAttribute("aria-pressed")).toBe("true");
		});
	}

	it("editing a field switches to Custom and keeps the edited values", async () => {
		render(<StandaloneTimer />);
		await click(preset("Ice Breaker"));
		await type(/^Green/, "3:30");
		expect(preset("Custom").getAttribute("aria-pressed")).toBe("true");
		expect(preset("Ice Breaker").getAttribute("aria-pressed")).toBe("false");
		expect(field(/^Green/)).toBe("3:30");
		expect(field(/^Yellow/)).toBe("5:00");
	});
});

describe("band transitions, through the page", () => {
	const run = async (
		name: string,
		g: number,
		y: number,
		r: number,
		custom?: [string, string, string],
	) => {
		render(<StandaloneTimer />);
		if (custom) {
			await type(/^Green/, custom[0]);
			await type(/^Yellow/, custom[1]);
			await type(/^Red/, custom[2]);
		} else {
			await click(preset(name));
		}
		await click(screen.getByRole("button", { name: "Start" }));
		const s = 1000;
		await at(g * s - 1);
		expect(band()).toBe("under");
		await at(g * s);
		expect(band()).toBe("green");
		await at(y * s - 1);
		expect(band()).toBe("green");
		await at(y * s);
		expect(band()).toBe("yellow");
		await at(r * s - 1);
		expect(band()).toBe("yellow");
		await at(r * s);
		expect(band()).toBe("red");
		// Disqualification: red at red + 0:30, over 1 ms later.
		await at((r + 30) * s);
		expect(band()).toBe("red");
		await at((r + 30) * s + 1);
		expect(band()).toBe("over");
	};

	for (const [name, g, y, r] of [
		["Ice Breaker", 240, 300, 360],
		["Speech", 300, 360, 420],
		["Table Topics", 60, 90, 120],
		["Evaluation", 120, 150, 180],
	] as const) {
		it(`${name}`, () => run(name, g, y, r));
	}

	it("Custom", () => run("Custom", 90, 150, 200, ["1:30", "2:30", "3:20"]));
});

describe("validation", () => {
	for (const [label, g, y, r] of [
		["equal marks", "2:00", "2:00", "3:00"],
		["descending marks", "3:00", "2:00", "1:00"],
		["zero green", "0:00", "1:00", "2:00"],
	] as const) {
		it(`${label}: inline message, no clock, no run`, async () => {
			render(<StandaloneTimer />);
			await type(/^Green/, g);
			await type(/^Yellow/, y);
			await type(/^Red/, r);
			expect(screen.getByRole("alert")).toBeTruthy();
			// No clock card at all: nothing stale to read, nothing to start.
			expect(screen.queryByRole("button", { name: "Start" })).toBeNull();
			expect(document.querySelector("[data-band]")).toBeNull();
			expect(screen.queryByText(/Green \d/)).toBeNull();
			expect(screen.queryByText(/Disqualified after/)).toBeNull();
		});
	}

	it("text that is not m:ss is refused", async () => {
		render(<StandaloneTimer />);
		await type(/^Green/, "abc");
		expect(screen.getByRole("alert").textContent).toMatch(
			/minutes and seconds/,
		);
	});

	it("bare digits are accepted, so the numeric keypad can type a mark", async () => {
		render(<StandaloneTimer />);
		await type(/^Green/, "100");
		await type(/^Yellow/, "130");
		await type(/^Red/, "200");
		expect(screen.queryByRole("alert")).toBeNull();
		await click(screen.getByRole("button", { name: "Start" }));
		await at(60 * 1000);
		expect(band()).toBe("green");
		await at(120 * 1000);
		expect(band()).toBe("red");
	});
});

describe("parseMark", () => {
	it.each([
		["500", 300],
		["45", 45],
		["5", 5],
		["05", 5],
		["1030", 630],
		["5:00", 300],
		["0:45", 45],
		["  500 ", 300],
	])("%s is %i seconds", (text, sec) => {
		expect(parseMark(text)).toBe(sec);
	});
	it.each([
		"75",
		"560",
		"",
		"abc",
		"5:7",
		"1:2:3",
		"123456",
		"-5",
	])("%s is refused", (text) => {
		expect(parseMark(text)).toBeNull();
	});
	it("still rejects a non-ascending set typed as digits", () => {
		expect(validateMarks({ green: "500", yellow: "400", red: "700" }).ok).toBe(
			false,
		);
	});
});

describe("running", () => {
	it("locks the fields and presets from Start until Reset", async () => {
		render(<StandaloneTimer />);
		const locked = () => [
			...[/^Green/, /^Yellow/, /^Red/].map(
				(l) => (screen.getByLabelText(l) as HTMLInputElement).disabled,
			),
			...["Ice Breaker", "Speech", "Table Topics", "Evaluation", "Custom"].map(
				(n) => (preset(n) as HTMLButtonElement).disabled,
			),
		];
		expect(locked().every((d) => !d)).toBe(true);
		await click(screen.getByRole("button", { name: "Start" }));
		expect(locked().every(Boolean)).toBe(true);
		await at(1000);
		await click(screen.getByRole("button", { name: "Pause" }));
		expect(locked().every(Boolean)).toBe(true);
		await click(screen.getByRole("button", { name: "Reset" }));
		expect(locked().every((d) => !d)).toBe(true);
	});

	it("a preset tapped mid-speech changes nothing", async () => {
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await at(310 * 1000);
		expect(band()).toBe("green");
		await click(preset("Table Topics"));
		expect(field(/^Red/)).toBe("7:00");
		expect(band()).toBe("green");
	});

	it("scrolls the colour block into view on Start", async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		expect(scroll).toHaveBeenCalledTimes(1);
	});

	it("Pause and Resume do not scroll again", async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await click(screen.getByRole("button", { name: "Pause" }));
		await click(screen.getByRole("button", { name: "Resume" }));
		expect(scroll).toHaveBeenCalledTimes(1);
	});

	it("scrolls only after Start has grown the block to full height (#1270)", async () => {
		let classAtScroll = "";
		Element.prototype.scrollIntoView = function (this: Element) {
			classAtScroll = this.querySelector("[data-band]")?.className ?? "";
		};
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		expect(classAtScroll).toContain("min-h-svh");
	});

	it("makes no network request", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await at(8000 * 1000);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});

describe("Show clock", () => {
	it("hides the digits only: the band still changes, nothing starts or stops", async () => {
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await at(1000);
		expect(document.querySelector("output")).not.toBeNull();
		await click(screen.getByLabelText("Show clock"));
		expect(document.querySelector("output")).toBeNull();
		// Still running: Pause is offered, and the band moves on schedule.
		expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
		expect(band()).toBe("under");
		await at(300 * 1000);
		expect(band()).toBe("green");
		await click(screen.getByLabelText("Show clock"));
		expect(document.querySelector("output")?.textContent).toBe("5:00");
	});
});

describe("Show clock while not running", () => {
	it("does not start an idle or paused clock", async () => {
		render(<StandaloneTimer />);
		await click(screen.getByLabelText("Show clock"));
		await click(screen.getByLabelText("Show clock"));
		expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
		await click(screen.getByRole("button", { name: "Start" }));
		await at(1000);
		await click(screen.getByRole("button", { name: "Pause" }));
		await click(screen.getByLabelText("Show clock"));
		await click(screen.getByLabelText("Show clock"));
		expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
		await at(60 * 1000);
		expect(document.querySelector("output")?.textContent).toBe("0:01");
	});
});

describe("remembering", () => {
	it.each([
		[
			"unknown selection",
			{
				selection: "nope",
				fields: { green: "1:00", yellow: "2:00", red: "3:00" },
				showClock: true,
			},
		],
		[
			"non-string field",
			{
				selection: "custom",
				fields: { green: 1, yellow: "2:00", red: "3:00" },
				showClock: true,
			},
		],
		[
			"non-boolean showClock",
			{
				selection: "custom",
				fields: { green: "1:00", yellow: "2:00", red: "3:00" },
				showClock: "yes",
			},
		],
		["missing fields", { selection: "custom", showClock: true }],
	])("rejects %s and falls back to the defaults", (_n, stored) => {
		window.localStorage.setItem("gavelup:timer", JSON.stringify(stored));
		render(<StandaloneTimer />);
		expect(field(/^Green/)).toBe("5:00");
		expect(preset("Speech").getAttribute("aria-pressed")).toBe("true");
	});

	it("restores the last selection and Show clock, and survives broken storage", async () => {
		const first = render(<StandaloneTimer />);
		await click(preset("Evaluation"));
		await click(screen.getByLabelText("Show clock"));
		first.unmount();
		render(<StandaloneTimer />);
		expect(preset("Evaluation").getAttribute("aria-pressed")).toBe("true");
		expect(field(/^Red/)).toBe("3:00");
		expect(
			(screen.getByLabelText("Show clock") as HTMLInputElement).checked,
		).toBe(false);
		cleanup();

		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		render(<StandaloneTimer />);
		expect(field(/^Red/)).toBe("7:00");
	});

	it("ignores malformed stored data", () => {
		window.localStorage.setItem("gavelup:timer", "{nope");
		render(<StandaloneTimer />);
		expect(field(/^Green/)).toBe("5:00");
	});
});

describe("saved results (#1695)", () => {
	const KEY = "gavelup:timer:results";
	const stored = () =>
		JSON.parse(window.localStorage.getItem(KEY) ?? "null") as
			| Record<string, unknown>[]
			| null;
	const rows = () =>
		[...document.querySelectorAll("section[aria-labelledby=results] li")].map(
			(li) => li.textContent ?? "",
		);
	const stopAt = async (ms: number) => {
		await click(screen.getByRole("button", { name: "Start" }));
		await at(ms);
		await click(screen.getByRole("button", { name: "Stop" }));
	};
	const inForm = (form: string) =>
		within(screen.getByRole("form", { name: form }));
	const typeIn = async (form: string, label: RegExp, value: string) => {
		await act(async () => {
			fireEvent.change(inForm(form).getByLabelText(label), {
				target: { value },
			});
		});
	};
	const save = (name: string) => typeIn("Save this run", /^Name$/, name);
	const typed = async (name: string, time: string) => {
		await typeIn("Enter a time", /^Name$/, name);
		await typeIn("Enter a time", /^Time$/, time);
	};
	const seed = (list: unknown[]) =>
		window.localStorage.setItem(KEY, JSON.stringify(list));
	const old = (id: string, savedAt: number) => ({
		id,
		name: `N${id}`,
		elapsedSeconds: 330,
		marks: { green: 5, yellow: 6, red: 7 },
		presetLabel: "Speech",
		entered: false,
		savedAt,
	});

	// protects=a measured time is stored with its marks, listed with a verdict, and the clock returns to idle;
	// fails_when=the entry is missing or wrong, the verdict is absent, or the clock stays stopped;
	// no_claim=the verdict rule itself (timing-verdict's own tests)
	it("saves a stopped run, lists it with its verdict, and goes idle", async () => {
		render(<StandaloneTimer />);
		await stopAt(330 * 1000);
		await save("Ana");
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(stored()).toMatchObject([
			{
				name: "Ana",
				elapsedSeconds: 330,
				entered: false,
				presetLabel: "Speech",
				marks: { green: 5, yellow: 6, red: 7 },
			},
		]);
		expect(rows()).toHaveLength(1);
		expect(rows()[0]).toContain("Ana");
		expect(rows()[0]).toContain("5:30");
		expect(rows()[0]).toContain("Qualified");
		expect(screen.getByRole("button", { name: "Start" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Save result" })).toBeNull();
	});

	// protects=a save with no name is refused inline and writes nothing;
	// fails_when=an unnamed result is stored, or the clock resets and the time is lost;
	// no_claim=the 80 character limit
	it("refuses an empty name and keeps the clock stopped", async () => {
		render(<StandaloneTimer />);
		await stopAt(330 * 1000);
		await save("   ");
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(screen.getByRole("alert").textContent).toMatch(/name/i);
		expect(stored()).toBeNull();
		expect(screen.getByRole("button", { name: "Save result" })).toBeTruthy();
	});

	// protects=a typed time is stored as typed, with entered true, using the current marks;
	// fails_when=entered is false, or the shorthand parses to another number;
	// no_claim=the typed form while the clock runs
	it("saves a typed time", async () => {
		render(<StandaloneTimer />);
		await typed("Ben", "2:10");
		await click(screen.getByRole("button", { name: "Save time" }));
		expect(stored()).toMatchObject([
			{ name: "Ben", elapsedSeconds: 130, entered: true },
		]);
		expect(rows()[0]).toContain("typed");
		expect(rows()[0]).toContain("Under time");
	});

	// protects=a bad time or an empty name saves nothing and says why;
	// fails_when=either is stored, or no inline error appears;
	// no_claim=which message wording is shown
	it.each([
		["Ben", "75"],
		["Ben", "abc"],
		["", "2:10"],
	])("refuses typed %j / %j", async (name, time) => {
		render(<StandaloneTimer />);
		await typed(name, time);
		await click(screen.getByRole("button", { name: "Save time" }));
		expect(screen.getByRole("alert")).toBeTruthy();
		expect(stored()).toBeNull();
	});

	// protects=the typed form is off while the marks are invalid;
	// fails_when=Save time stays enabled with unusable marks;
	// no_claim=the clock card, covered under validation
	it("disables Save time while the marks are invalid", async () => {
		render(<StandaloneTimer />);
		await type(/^Green/, "abc");
		expect(
			(screen.getByRole("button", { name: "Save time" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	// protects=a reload shows what was saved, newest first;
	// fails_when=results are not read after mount, or order follows storage order;
	// no_claim=server-render parity (the hydration gate)
	it("shows stored results after mount, newest first", () => {
		seed([old("1", 100), old("2", 300), old("3", 200)]);
		render(<StandaloneTimer />);
		expect(rows().map((r) => r.slice(0, 2))).toEqual(["N2", "N3", "N1"]);
	});

	// protects=Delete removes exactly one entry, in the list and in storage;
	// fails_when=the wrong or every entry goes;
	// no_claim=Clear all
	it("deletes one result", async () => {
		seed([old("1", 100), old("2", 300)]);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Delete N1" }));
		expect(rows()).toHaveLength(1);
		expect(stored()?.map((r) => r.id)).toEqual(["2"]);
	});

	// protects=Clear all needs a second tap, then removes the key;
	// fails_when=one tap clears, the second does not remove the key, or Cancel still clears;
	// no_claim=window.confirm is not used
	it("clears all only on the second tap", async () => {
		seed([old("1", 100), old("2", 300)]);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Clear all" }));
		expect(stored()).toHaveLength(2);
		await click(screen.getByRole("button", { name: "Cancel" }));
		expect(screen.getByRole("button", { name: "Clear all" })).toBeTruthy();
		await click(screen.getByRole("button", { name: "Clear all" }));
		await click(screen.getByRole("button", { name: "Tap again to clear all" }));
		expect(window.localStorage.getItem(KEY)).toBeNull();
		expect(rows()).toHaveLength(0);
	});

	// protects=a refused write keeps the time on a stopped clock and says so;
	// fails_when=the clock resets, the entry shows in the list, or no message appears;
	// no_claim=recovery once storage works again
	it("keeps the clock stopped when storage refuses the write", async () => {
		render(<StandaloneTimer />);
		await stopAt(330 * 1000);
		await save("Ana");
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("full");
		});
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(screen.getByRole("alert").textContent).toBe(
			"Couldn't save on this device",
		);
		expect(rows()).toHaveLength(0);
		expect(screen.getByRole("button", { name: "Save result" })).toBeTruthy();
	});

	// protects=the 201st result drops the oldest and the page says so;
	// fails_when=the list grows past 200, the newest is dropped, or no notice appears;
	// no_claim=cap behaviour for typed entries differs from measured ones
	it("evicts the oldest at 200 and says so", async () => {
		seed(Array.from({ length: 200 }, (_, i) => old(String(i), 1000 + i)));
		render(<StandaloneTimer />);
		await typed("Newest", "5:00");
		await click(screen.getByRole("button", { name: "Save time" }));
		expect(stored()).toHaveLength(200);
		expect(stored()?.some((r) => r.id === "0")).toBe(false);
		expect(stored()?.some((r) => r.name === "Newest")).toBe(true);
		expect(screen.getByText("Oldest result removed (200 max).")).toBeTruthy();
	});

	const failWrites = () => {
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("full");
		});
		vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
			throw new Error("full");
		});
	};

	// protects=Delete on a refused write says so and leaves the list and storage as they were;
	// fails_when=the row disappears from the list without being removed from storage, or no notice shows;
	// no_claim=recovery once storage works again
	it("keeps the list when Delete's write fails", async () => {
		seed([old("1", 100), old("2", 300)]);
		render(<StandaloneTimer />);
		failWrites();
		await click(screen.getByRole("button", { name: "Delete N1" }));
		expect(screen.getByText("Couldn't save on this device")).toBeTruthy();
		expect(rows()).toHaveLength(2);
		expect(stored()).toHaveLength(2);
	});

	// protects=Clear all on a refused write says so and keeps every result;
	// fails_when=the list empties on screen while storage still holds it, or no notice shows;
	// no_claim=the confirm step (clears all only on the second tap)
	it("keeps the list when Clear all's write fails", async () => {
		seed([old("1", 100), old("2", 300)]);
		render(<StandaloneTimer />);
		failWrites();
		await click(screen.getByRole("button", { name: "Clear all" }));
		await click(screen.getByRole("button", { name: "Tap again to clear all" }));
		expect(screen.getByText("Couldn't save on this device")).toBeTruthy();
		expect(rows()).toHaveLength(2);
		expect(stored()).toHaveLength(2);
	});

	// protects=a typed save on a refused write shows the error and keeps what was typed, saving nothing;
	// fails_when=the form clears, an entry shows in the list, or no alert appears;
	// no_claim=the measured form (keeps the clock stopped when storage refuses the write)
	it("keeps the typed values when the write fails", async () => {
		render(<StandaloneTimer />);
		await typed("Ben", "2:10");
		failWrites();
		await click(screen.getByRole("button", { name: "Save time" }));
		expect(screen.getByRole("alert").textContent).toBe(
			"Couldn't save on this device",
		);
		expect(rows()).toHaveLength(0);
		expect(stored()).toBeNull();
		expect(inForm("Enter a time").getByLabelText(/^Name$/)).toHaveProperty(
			"value",
			"Ben",
		);
		expect(inForm("Enter a time").getByLabelText(/^Time$/)).toHaveProperty(
			"value",
			"2:10",
		);
	});

	// protects=a save adds to what storage holds NOW, so a result another tab saved is not overwritten;
	// fails_when=commit appends to this tab's in-memory list and writes it back;
	// no_claim=live refresh (the storage event test)
	it("keeps another tab's result when this tab saves", async () => {
		render(<StandaloneTimer />);
		seed([old("other", 500)]);
		await typed("Ben", "2:10");
		await click(screen.getByRole("button", { name: "Save time" }));
		expect(stored()?.map((r) => r.id)).toContain("other");
		expect(stored()).toHaveLength(2);
	});

	// protects=Delete removes only its row from what storage holds NOW;
	// fails_when=Delete writes back this tab's stale list, dropping another tab's result;
	// no_claim=Clear all, which empties by design
	it("keeps another tab's result when this tab deletes", async () => {
		seed([old("1", 100)]);
		render(<StandaloneTimer />);
		seed([old("1", 100), old("other", 500)]);
		await click(screen.getByRole("button", { name: "Delete N1" }));
		expect(stored()?.map((r) => r.id)).toEqual(["other"]);
	});

	// protects=a storage event from another tab refreshes the list shown;
	// fails_when=the list stays as it was at mount;
	// no_claim=events for other keys, which are ignored
	it("refreshes on a storage event for the results key", async () => {
		render(<StandaloneTimer />);
		expect(rows()).toHaveLength(0);
		seed([old("1", 100)]);
		await act(async () => {
			window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
		});
		expect(rows()).toHaveLength(1);
	});

	// protects=no false empty state: the server render and first client render say "loading", the list says empty only once read;
	// fails_when=the empty message is in the server HTML, or an unreadable store shows as empty;
	// no_claim=hydration itself (the hydration gate)
	it("distinguishes loading, error and empty", async () => {
		const html = renderToString(<StandaloneTimer />);
		expect(html).toContain("Loading saved results");
		expect(html).not.toContain("No results saved yet");
		render(<StandaloneTimer />);
		expect(screen.getByText(/No results saved yet/)).toBeTruthy();
		cleanup();
		window.localStorage.setItem(KEY, "{}");
		render(<StandaloneTimer />);
		expect(screen.getByText(/Couldn't read the results/)).toBeTruthy();
		expect(screen.queryByText(/No results saved yet/)).toBeNull();
	});

	// protects=the text beside Save shows the value that will be saved, which rounds where the clock floors;
	// fails_when=the text shows the floored time while 5:30 is stored;
	// no_claim=the big clock's own digits (timer-clock tests)
	it("says what it will save, rounded like the stored value", async () => {
		render(<StandaloneTimer />);
		await stopAt(329_600);
		expect(screen.getByText("Saves as 5:30")).toBeTruthy();
		await save("Ana");
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(stored()).toMatchObject([{ elapsedSeconds: 330 }]);
	});

	// protects=an invalid typed field is marked and its error is linked to it;
	// fails_when=aria-invalid or aria-describedby is missing, or points at nothing;
	// no_claim=the message wording
	it("marks the invalid field and links the error", async () => {
		render(<StandaloneTimer />);
		await typed("Ben", "abc");
		await click(screen.getByRole("button", { name: "Save time" }));
		const time = inForm("Enter a time").getByLabelText(/^Time$/);
		const name = inForm("Enter a time").getByLabelText(/^Name$/);
		expect(time.getAttribute("aria-invalid")).toBe("true");
		expect(name.getAttribute("aria-invalid")).toBe("false");
		const alert = screen.getByRole("alert");
		expect(time.getAttribute("aria-describedby")).toBe(alert.id);
		expect(alert.id).not.toBe("");
	});

	// protects=Stop brings the Name field and Save into view, since the full-screen clock puts them a screen below (found at 375x812: Save at y=1384);
	// fails_when=Stop scrolls nothing, or scrolls smoothly (a hidden tab never finishes it);
	// no_claim=real layout: jsdom has none, the 375px position was measured in the built-in browser
	it("scrolls the save card into view, instantly, on Stop", async () => {
		const scroll = vi.fn();
		Element.prototype.scrollIntoView = scroll;
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		scroll.mockClear();
		await at(1000);
		await click(screen.getByRole("button", { name: "Stop" }));
		expect(scroll).toHaveBeenCalledTimes(1);
		expect(scroll.mock.contexts[0]).toBe(
			screen.getByRole("button", { name: "Save result" }).closest("div"),
		);
		expect(scroll.mock.calls[0][0]).toEqual({ block: "center" });
	});
});

describe("naming the speaker before Start, and editing a result (#1878)", () => {
	const KEY = "gavelup:timer:results";
	const stored = () =>
		JSON.parse(window.localStorage.getItem(KEY) ?? "null") as
			| Record<string, unknown>[]
			| null;
	const speaker = () => screen.queryByLabelText(/^Speaker/);
	const seed = (list: unknown[]) =>
		window.localStorage.setItem(KEY, JSON.stringify(list));
	const row = (id: string, name: string, savedAt: number) => ({
		id,
		name,
		elapsedSeconds: 330,
		marks: { green: 5, yellow: 6, red: 7 },
		presetLabel: "Speech",
		entered: false,
		savedAt,
	});

	// protects=a name typed while idle survives Start and Stop and Save stores it without retyping; fails_when=the Save card's Name starts empty, or the typed name is lost on Start; no_claim=the save card's own validation
	it("saves the name typed before Start", async () => {
		render(<StandaloneTimer />);
		await type(/^Speaker/, "Ada");
		await click(screen.getByRole("button", { name: "Start" }));
		await at(330_000);
		await click(screen.getByRole("button", { name: "Stop" }));
		expect(
			(
				within(
					screen.getByRole("form", { name: "Save this run" }),
				).getByLabelText(/^Name$/) as HTMLInputElement
			).value,
		).toBe("Ada");
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(stored()).toMatchObject([{ name: "Ada", elapsedSeconds: 330 }]);
		expect(speaker()).not.toBeNull();
		expect((speaker() as HTMLInputElement).value).toBe("");
	});

	// protects=Reset from paused and from stopped empties the name, and the field exists only while idle; fails_when=a name carries into the next run, or the field shows while running, paused or stopped; no_claim=a successful Save's clear (the test above)
	it("clears the name on Reset and shows the field only while idle", async () => {
		render(<StandaloneTimer />);
		await type(/^Speaker/, "Ada");
		await click(screen.getByRole("button", { name: "Start" }));
		await at(10_000);
		expect(speaker()).toBeNull();
		await click(screen.getByRole("button", { name: "Pause" }));
		expect(speaker()).toBeNull();
		await click(screen.getByRole("button", { name: "Reset" }));
		expect((speaker() as HTMLInputElement).value).toBe("");

		await type(/^Speaker/, "Ben");
		await click(screen.getByRole("button", { name: "Start" }));
		await at(20_000);
		await click(screen.getByRole("button", { name: "Stop" }));
		expect(speaker()).toBeNull();
		await click(screen.getByRole("button", { name: "Reset" }));
		expect((speaker() as HTMLInputElement).value).toBe("");
	});

	// protects=an empty Speaker never blocks Start, and Save then asks for a name; fails_when=Start is disabled without a name, or an unnamed result is stored; no_claim=none beyond protects
	it("lets Start run with no name, and Save asks for one", async () => {
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await at(60_000);
		await click(screen.getByRole("button", { name: "Stop" }));
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(screen.getByRole("alert").textContent).toMatch(/name/i);
		expect(stored()).toBeNull();
	});

	// protects=editing a result rewrites storage in place, keeps its position, re-bands it and marks a changed time typed; fails_when=the edit appends a second row, moves the row, or leaves the old band; no_claim=the error cases (timer-presets tests)
	it("edits a saved result's name and time in place", async () => {
		seed([row("1", "N1", 100), row("2", "N2", 300)]);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Edit N1" }));
		await typeIn("Edit result", /^Name$/, "Zed");
		await typeIn("Edit result", /^Time$/, "7:45");
		await act(async () => {
			fireEvent.submit(screen.getByRole("form", { name: "Edit result" }));
		});
		const lis = [
			...document.querySelectorAll("section[aria-labelledby=results] li"),
		];
		expect(lis.map((li) => li.textContent)).toEqual([
			expect.stringContaining("N2"),
			expect.stringContaining("Zed"),
		]);
		expect(lis[1].getAttribute("data-band")).toBe("over");
		expect(lis[1].textContent).toContain("typed");
		expect(stored()).toMatchObject([
			{
				id: "1",
				name: "Zed",
				elapsedSeconds: 465,
				entered: true,
				savedAt: 100,
			},
			{ id: "2", name: "N2" },
		]);
	});

	// protects=an edit of a result another tab removed says so and does not bring it back; fails_when=the entry is re-added or the other tab's list is clobbered; no_claim=the storage event refresh
	it("says the result is gone when another tab removed it", async () => {
		seed([row("1", "N1", 100), row("2", "N2", 300)]);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Edit N1" }));
		seed([row("2", "N2", 300)]);
		await act(async () => {
			fireEvent.submit(screen.getByRole("form", { name: "Edit result" }));
		});
		expect(screen.getByRole("alert").textContent).toMatch(/no longer saved/);
		expect(stored()).toMatchObject([{ id: "2" }]);
	});

	// protects=a refused write on edit shows SAVE_FAILED and the row keeps its old name and time on screen; fails_when=the row shows the new values while storage holds the old (the list is published before the write is checked); no_claim=recovery once storage works; storage itself is not asserted (the mocked setItem throws)
	it("keeps the old row when the edit's write fails", async () => {
		seed([row("1", "N1", 100)]);
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Edit N1" }));
		await typeIn("Edit result", /^Name$/, "Zed");
		await typeIn("Edit result", /^Time$/, "7:45");
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("full");
		});
		await act(async () => {
			fireEvent.submit(screen.getByRole("form", { name: "Edit result" }));
		});
		expect(screen.getByRole("alert").textContent).toBe(
			"Couldn't save on this device",
		);
		await click(screen.getByRole("button", { name: "Cancel" }));
		const li = document.querySelector(
			"section[aria-labelledby=results] li",
		) as HTMLElement;
		expect(li.textContent).toContain("N1");
		expect(li.textContent).toContain("5:30");
		expect(li.textContent).not.toContain("Zed");
		expect(li.textContent).not.toContain("7:45");
		expect(li.getAttribute("data-band")).toBe("green");
	});

	// protects=Reset drops an old save alert so it does not return on the next Stop; fails_when=saveError survives Reset; no_claim=the alert text
	it("does not bring an old save alert back after Reset", async () => {
		render(<StandaloneTimer />);
		await click(screen.getByRole("button", { name: "Start" }));
		await at(60_000);
		await click(screen.getByRole("button", { name: "Stop" }));
		await click(screen.getByRole("button", { name: "Save result" }));
		expect(screen.getByRole("alert").textContent).toMatch(/name/i);
		await click(screen.getByRole("button", { name: "Reset" }));
		await click(screen.getByRole("button", { name: "Start" }));
		await at(60_000);
		await click(screen.getByRole("button", { name: "Stop" }));
		expect(screen.queryByRole("alert")).toBeNull();
	});
});
