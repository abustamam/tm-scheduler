// @vitest-environment jsdom
import {
	cleanup,
	fireEvent,
	render,
	screen,
	within,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VOTE_DEMO_SPEAKERS, VoteDemo } from "./vote-demo";

afterEach(cleanup);

const tallies = () =>
	VOTE_DEMO_SPEAKERS.map((_, i) =>
		Number(screen.getByTestId(`tally-${i}`).textContent),
	);
const ballot = () =>
	VOTE_DEMO_SPEAKERS.map(
		(s) =>
			screen.getByRole("button", {
				name: `Vote for ${s.name}`,
			}) as HTMLButtonElement,
	);

describe("VoteDemo", () => {
	it("starts from the fixed tallies, with voting open", () => {
		render(<VoteDemo />);
		expect(tallies()).toEqual(VOTE_DEMO_SPEAKERS.map((s) => s.start));
		expect(ballot().every((b) => !b.disabled)).toBe(true);
		expect(screen.queryByRole("button", { name: "Vote again" })).toBeNull();
	});

	// protects=the voter's buttons carry no tally, as the real ballot; fails_when=a count is drawn on a candidate button or the tallies lose their Vote Counter label
	it("shows tallies only in the Vote Counter's view, never on the ballot", () => {
		render(<VoteDemo />);
		fireEvent.click(ballot()[1]);
		for (const [i, button] of ballot().entries()) {
			expect(button.textContent).toBe(VOTE_DEMO_SPEAKERS[i].name);
		}
		const view = screen.getByTestId("counter-view");
		expect(within(view).getByText("What the Vote Counter sees")).toBeTruthy();
		for (const i of VOTE_DEMO_SPEAKERS.keys()) {
			expect(view.contains(screen.getByTestId(`tally-${i}`))).toBe(true);
		}
	});

	it("one tap adds exactly one to that speaker's tally and locks the ballot", () => {
		render(<VoteDemo />);
		const before = tallies();
		fireEvent.click(ballot()[1]);
		const after = tallies();
		expect(after[1]).toBe(before[1] + 1);
		expect(after.filter((n, i) => n !== before[i])).toHaveLength(1);
		expect(ballot().every((b) => b.disabled)).toBe(true);

		// A second tap on a disabled button changes nothing.
		fireEvent.click(ballot()[0]);
		expect(tallies()).toEqual(after);
	});

	it("'Vote again' re-enables voting from the starting tallies", () => {
		render(<VoteDemo />);
		fireEvent.click(ballot()[2]);
		fireEvent.click(screen.getByRole("button", { name: "Vote again" }));
		expect(ballot().every((b) => !b.disabled)).toBe(true);
		expect(tallies()).toEqual(VOTE_DEMO_SPEAKERS.map((s) => s.start));
		fireEvent.click(ballot()[0]);
		expect(tallies()[0]).toBe(VOTE_DEMO_SPEAKERS[0].start + 1);
	});
});
