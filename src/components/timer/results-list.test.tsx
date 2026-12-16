// @vitest-environment jsdom
//
// The saved results list of `/timer` (#1878): the card stripe on each row and
// the inline edit form. `storedTimingPill` is NOT mocked: the band asserted is
// the shared helper's, reached through the list.
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResultsList } from "./results-list";
import { NAME_ERROR, TIME_ERROR, type TimerResult } from "./timer-presets";

afterEach(cleanup);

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

function setup(
	results: TimerResult[],
	onEdit: (
		id: string,
		input: { name: string; seconds: number | null },
	) => string | null = () => null,
) {
	const utils = render(
		<ResultsList
			results={results}
			status="ready"
			notice={null}
			onRemove={() => {}}
			onEdit={onEdit}
			onClearAll={() => {}}
		/>,
	);
	return { ...utils, onEdit };
}

const rowFor = (name: string) =>
	screen.getByText(name).closest("li") as HTMLLIElement;
const click = async (el: HTMLElement) => {
	await act(async () => {
		fireEvent.click(el);
	});
};
const fill = async (label: RegExp, value: string) => {
	await act(async () => {
		fireEvent.change(screen.getByLabelText(label), { target: { value } });
	});
};
const submit = async () => {
	await act(async () => {
		fireEvent.submit(screen.getByRole("form", { name: "Edit result" }));
	});
};

describe("the card stripe", () => {
	// 5/6/7 marks, speech rule: over begins strictly after 7:30.
	const CASES = [
		["under", 240, "border-l-transparent"],
		["green", 330, "border-l-timer-green"],
		["yellow", 390, "border-l-timer-yellow"],
		["red", 430, "border-l-timer-red"],
		["over", 451, "border-l-timer-over"],
	] as const;
	for (const [band, seconds, cls] of CASES) {
		// protects=a row carries data-band and the stripe class of the card the time reached; fails_when=a band maps to another colour, or a hex or opacity class is used; no_claim=the band thresholds (timer-signal's own tests); the fixture is a stored row with 5/6/7 marks
		it(`${band}: ${seconds}s on 5/6/7`, () => {
			setup([entry({ elapsedSeconds: seconds })]);
			const li = rowFor("Ana");
			expect(li.getAttribute("data-band")).toBe(band);
			expect(li.className).toContain("border-l-4");
			expect(li.className).toContain(cls);
			expect(li.className).not.toMatch(/#|\/\d/);
			// only `under` is transparent
			expect(li.className.includes("border-l-transparent")).toBe(
				band === "under",
			);
		});
	}

	// protects=a row stored before this change (the plain TimerResult shape, no new field) still gets a band with no migration; fails_when=the band needs a field older rows lack, so they render grey or throw; no_claim=localStorage parsing (timer-presets tests)
	it("colours a legacy row from its stored marks", () => {
		const legacy = JSON.parse(
			JSON.stringify({
				id: "old",
				name: "Old",
				elapsedSeconds: 430,
				marks: { green: 5, yellow: 6, red: 7 },
				presetLabel: "Speech",
				entered: false,
				savedAt: 5,
			}),
		) as TimerResult;
		setup([legacy]);
		expect(rowFor("Old").getAttribute("data-band")).toBe("red");
	});
});

describe("editing a row", () => {
	// protects=Edit opens a form prefilled with the name and m:ss time, and Save hands the parsed seconds to onEdit and returns to view mode with the new values; fails_when=the form is empty, the time is not parsed, or the row stays open; no_claim=storage (standalone-timer tests)
	it("opens prefilled, saves, and returns to view mode", async () => {
		const onEdit = vi.fn(() => null);
		const { rerender } = setup([entry()], onEdit);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		expect((screen.getByLabelText(/^Name$/) as HTMLInputElement).value).toBe(
			"Ana",
		);
		expect((screen.getByLabelText(/^Time$/) as HTMLInputElement).value).toBe(
			"5:30",
		);
		await fill(/^Name$/, "Ada");
		await fill(/^Time$/, "745");
		await submit();
		expect(onEdit).toHaveBeenCalledWith("a", { name: "Ada", seconds: 465 });
		expect(screen.queryByRole("form", { name: "Edit result" })).toBeNull();
		rerender(
			<ResultsList
				results={[entry({ name: "Ada", elapsedSeconds: 465, entered: true })]}
				status="ready"
				notice={null}
				onRemove={() => {}}
				onEdit={onEdit}
				onClearAll={() => {}}
			/>,
		);
		const li = rowFor("Ada");
		expect(li.getAttribute("data-band")).toBe("over");
		expect(li.textContent).toContain("7:45");
		expect(li.textContent).toContain("Over time");
		expect(li.textContent).toContain("typed");
	});

	// protects=an error from onEdit shows in the row as an alert and the form stays open with what was typed; fails_when=the error is dropped, the form closes, or the typed values are lost; no_claim=which error (editResult tests); onEdit is a stub
	it("shows the error and stays open", async () => {
		setup([entry()], () => NAME_ERROR);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		await fill(/^Name$/, "");
		await submit();
		expect(screen.getByRole("alert").textContent).toBe(NAME_ERROR);
		expect(screen.getByRole("form", { name: "Edit result" })).toBeTruthy();
		expect((screen.getByLabelText(/^Name$/) as HTMLInputElement).value).toBe(
			"",
		);
		expect((screen.getByLabelText(/^Time$/) as HTMLInputElement).value).toBe(
			"5:30",
		);
	});

	// protects=opening Edit puts focus in the Name field, and Save and Cancel each return it to that row's Edit button; fails_when=focus is left on <body> after the Edit button unmounts; no_claim=tab order inside the form
	it("moves focus into the form and back to the Edit button", async () => {
		setup([entry()]);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		expect(document.activeElement).toBe(screen.getByLabelText(/^Name$/));
		await click(screen.getByRole("button", { name: "Cancel" }));
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Edit Ana" }),
		);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		await submit();
		expect(document.activeElement).toBe(
			screen.getByRole("button", { name: "Edit Ana" }),
		);
	});

	// protects=an unparseable time reaches onEdit as null so the shared TIME_ERROR path runs; fails_when=the time is coerced to 0 or NaN; no_claim=the message text
	it("passes an unparseable time as null", async () => {
		const onEdit = vi.fn(() => TIME_ERROR);
		setup([entry()], onEdit);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		await fill(/^Time$/, "abc");
		await submit();
		expect(onEdit).toHaveBeenCalledWith("a", { name: "Ana", seconds: null });
		expect(screen.getByRole("alert").textContent).toBe(TIME_ERROR);
	});

	// protects=Cancel returns to view mode with no write and the old values; fails_when=Cancel calls onEdit or keeps the form; no_claim=none beyond protects
	it("Cancel writes nothing", async () => {
		const { onEdit } = setup(
			[entry()],
			vi.fn(() => null),
		);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		await fill(/^Name$/, "Changed");
		await click(
			within(screen.getByRole("form", { name: "Edit result" })).getByRole(
				"button",
				{ name: "Cancel" },
			),
		);
		expect(onEdit).not.toHaveBeenCalled();
		expect(screen.queryByRole("form", { name: "Edit result" })).toBeNull();
		expect(screen.getByText("Ana")).toBeTruthy();
	});

	// protects=opening a second row closes the first without saving, so only one form exists; fails_when=two forms are open, or the first row's draft is written; no_claim=none beyond protects
	it("edits one row at a time", async () => {
		const { onEdit } = setup(
			[
				entry({ id: "a", savedAt: 2 }),
				entry({ id: "b", name: "Ben", savedAt: 1 }),
			],
			vi.fn(() => null),
		);
		await click(screen.getByRole("button", { name: "Edit Ana" }));
		await fill(/^Name$/, "Draft");
		await click(screen.getByRole("button", { name: "Edit Ben" }));
		expect(screen.getAllByRole("form", { name: "Edit result" })).toHaveLength(
			1,
		);
		expect((screen.getByLabelText(/^Name$/) as HTMLInputElement).value).toBe(
			"Ben",
		);
		expect(screen.getByText("Ana")).toBeTruthy();
		expect(onEdit).not.toHaveBeenCalled();
	});
});
