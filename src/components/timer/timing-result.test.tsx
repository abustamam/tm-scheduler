// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResultsList } from "#/components/timer/results-list";
import { TimingResult } from "#/components/timer/timing-result";
import type { TimerBand } from "#/lib/timer-signal";

afterEach(cleanup);

const pill = (container: HTMLElement) =>
	container.querySelector("[data-timing-pill]") as HTMLElement;

describe("TimingResult (#1771)", () => {
	// protects=each band maps to its fill+ink classes and the verdict words, with the time through formatElapsedSeconds; fails_when=a band is mapped to another band's classes or the verdict word is lost; no_claim=contrast ratios (the SCREEN_* pairs are checked where they are defined)
	it.each([
		["green", "bg-timer-green", "text-white"],
		["yellow", "bg-timer-yellow", "text-timer-yellow-ink"],
		["red", "bg-timer-red", "text-white"],
		["over", "bg-timer-over", "text-white"],
		["under", "bg-muted", "text-muted-foreground"],
	] as [TimerBand, string, string][])("%s band", (band, fill, ink) => {
		const { container } = render(
			<TimingResult elapsedSeconds={371} band={band} verdict="qualified" />,
		);
		const el = pill(container);
		expect(el.className).toContain(fill);
		expect(el.className).toContain(ink);
		expect(el.textContent).toContain("Qualified");
		expect(container.textContent).toContain("6:11");
	});

	// protects=a null band is the neutral outline pill and carries no card text; fails_when=a null band gets a fill or an invented card name; no_claim=the verdict rule
	it("draws a null band as the outline pill with no card name", () => {
		const { container } = render(
			<TimingResult elapsedSeconds={371} band={null} verdict="unknown" />,
		);
		const el = pill(container);
		expect(el.className).toContain("border");
		expect(el.className).not.toContain("bg-timer");
		expect(el.textContent).toBe("●No window set");
		expect(el.getAttribute("title")).toBeNull();
	});

	// protects=the pill's accessible name says which card showed, so colour is not the only carrier; fails_when=the title or the sr-only suffix is dropped; no_claim=screen-reader announcement order
	it("names the card in the title and an sr-only suffix", () => {
		const { container } = render(
			<TimingResult elapsedSeconds={371} band="yellow" verdict="qualified" />,
		);
		const el = pill(container);
		expect(el.getAttribute("title")).toBe("Yellow card when stopped");
		expect(el.querySelector(".sr-only")?.textContent).toContain(
			"Yellow card when stopped",
		);
		expect(el.querySelector('[aria-hidden="true"]')?.textContent).toBe("●");
	});

	// protects=the `size` prop switches the time between text-base and text-2xl; fails_when=size is ignored or the lg size keeps the base class; no_claim=the pill's own size or any other element's typography
	it("sizes the time by `size`", () => {
		const { container, rerender } = render(
			<TimingResult elapsedSeconds={5} band="green" verdict="qualified" />,
		);
		expect(container.querySelector(".tabular-nums")?.className).toContain(
			"text-base",
		);
		rerender(
			<TimingResult
				size="lg"
				elapsedSeconds={5}
				band="green"
				verdict="qualified"
			/>,
		);
		expect(container.querySelector(".tabular-nums")?.className).toContain(
			"text-2xl",
		);
	});
});

describe("the /timer results list (#1771)", () => {
	const result = (over = {}) => ({
		id: "r1",
		name: "Ann",
		elapsedSeconds: 330,
		marks: { green: 5, yellow: 6, red: 7 },
		presetLabel: "Speech 5-7",
		entered: false,
		savedAt: 1,
		...over,
	});
	const list = (r: ReturnType<typeof result>) =>
		render(
			<ResultsList
				results={[r]}
				status="ready"
				notice={null}
				onRemove={() => {}}
				onClearAll={() => {}}
			/>,
		);

	// protects=a saved 5:30 on 5/6/7 lists as a green Qualified pill, with the preset kept as muted text; fails_when=the list goes back to plain text or colours from the wrong marks; no_claim=local storage
	it("lists a recorded 5:30 as a green Qualified pill", () => {
		const { container } = list(result());
		expect(pill(container).className).toContain("bg-timer-green");
		expect(pill(container).textContent).toContain("Qualified");
		expect(container.textContent).toContain("Speech 5-7");
	});

	// protects=a saved 7:45 on 5/6/7 lists as the deep-red over pill reading Over time; fails_when=the list reads the verdict without the band, or maps over to the red card; no_claim=how a result is parsed from storage
	it("colours 7:45 as the deep-red over pill, Over time", () => {
		const { container } = list(result({ elapsedSeconds: 465 }));
		expect(pill(container).className).toContain("bg-timer-over");
		expect(pill(container).textContent).toContain("Over time");
	});
});
