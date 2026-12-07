// @vitest-environment jsdom
//
// The Edit speech sheet's "Saved speeches" section (#1712).
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	EditSpeechSheet,
	showsSavedSpeeches,
} from "#/components/club/edit-speech-sheet";
import type { SavedSpeechOption } from "#/server/slots";

vi.mock("#/db", () => ({ db: {} }));
const { toastSuccess, getSaved, link } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	getSaved: vi.fn(),
	link: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: toastSuccess, error: vi.fn() } }));
vi.mock("#/server/slots", () => ({
	updateSpeakerDetails: vi.fn(),
	getSavedSpeechesForSlot: getSaved,
	linkSavedSpeech: link,
}));
vi.mock("#/server/speeches", () => ({
	addPastSpeechFn: vi.fn(),
	editPastSpeechFn: vi.fn(),
	deletePastSpeechFn: vi.fn(),
	editSpeechFromLog: vi.fn(),
}));
vi.mock("#/server/project-picker", () => ({
	getProjectOptions: vi.fn(async () => []),
}));
vi.mock("@tanstack/react-router", async (importOriginal) =>
	(await import("#/test/router-link-stub")).routerLinkMock(
		await importOriginal<typeof import("@tanstack/react-router")>(),
	),
);

class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}
globalThis.ResizeObserver =
	ResizeObserverStub as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView = () => {};

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const SLOT = {
	id: "slot-1",
	label: "Speaker 1",
	speechTitle: null as string | null,
	pathwayPath: null,
	projectName: null,
	projectLevel: null,
	projectId: null,
	assigneeId: "m1",
	minMinutes: null,
	maxMinutes: null,
	presentationUrl: null,
};

const SAVED: SavedSpeechOption[] = [
	{
		id: "sp-1",
		title: "Ice Breaker",
		pathwayPath: "Presentation Mastery",
		projectName: "Ice Breaker",
		projectLevel: "Level 1",
		updatedAt: new Date("2026-06-01"),
	},
	{
		id: "sp-2",
		title: "Second Talk",
		pathwayPath: null,
		projectName: null,
		projectLevel: null,
		updatedAt: new Date("2026-05-01"),
	},
];

function mount(
	over: Partial<typeof SLOT> & { past?: unknown } = {},
	writer?: "agenda" | "speech-log" | "past-speech",
) {
	const onSaved = vi.fn(async () => {});
	render(
		<QueryClientProvider client={new QueryClient()}>
			<EditSpeechSheet
				slot={{ ...SLOT, ...over } as never}
				onOpenChange={() => {}}
				onSaved={onSaved}
				writer={writer}
			/>
		</QueryClientProvider>,
	);
	return { onSaved };
}

describe("EditSpeechSheet saved speeches (#1712)", () => {
	it("lists the holder's saved speeches above the form on a TBA agenda slot", async () => {
		// protects=the officer sees the member's saved speeches, title first and
		//   pathway/project/level second, with the form still there
		// fails_when=the section is not drawn, the second line drops a set field,
		//   or the form is replaced by the list
		// no_claim=the server query (getSavedSpeechesForSlot is a stub here)
		getSaved.mockResolvedValue(SAVED);
		mount();
		expect(
			await screen.findByRole("button", { name: /Ice Breaker/ }),
		).toBeTruthy();
		expect(
			screen.getByText("Presentation Mastery · Ice Breaker · Level 1"),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: /Second Talk/ })).toBeTruthy();
		expect(screen.getByLabelText("Speech title")).toBeTruthy();
		expect(getSaved).toHaveBeenCalledWith({ data: { slotId: "slot-1" } });
	});

	it("tapping a row links that speech, says so, then calls onSaved", async () => {
		// protects=the tap sends the TAPPED speech's id for THIS slot and closes
		//   the sheet through onSaved
		// fails_when=the wrong speech id is sent, onSaved is skipped, or it runs
		//   before the link resolves
		// no_claim=the server write (linkSavedSpeech is a stub here)
		getSaved.mockResolvedValue(SAVED);
		let resolveLink: (v: { ok: true; title: string }) => void = () => {};
		link.mockReturnValue(
			new Promise((r) => {
				resolveLink = r;
			}),
		);
		const { onSaved } = mount();
		await userEvent.click(
			await screen.findByRole("button", { name: /Second Talk/ }),
		);
		expect(link).toHaveBeenCalledWith({
			data: { slotId: "slot-1", speechId: "sp-2" },
		});
		expect(onSaved).not.toHaveBeenCalled();
		resolveLink({ ok: true, title: "Second Talk" });
		await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
		expect(toastSuccess).toHaveBeenCalledWith('Using "Second Talk".');
	});

	it("draws nothing when there are no saved speeches", async () => {
		// protects=the form is exactly as before when there is nothing to offer
		// fails_when=an empty heading is drawn
		// no_claim=none beyond protects
		getSaved.mockResolvedValue([]);
		mount();
		await waitFor(() => expect(getSaved).toHaveBeenCalled());
		expect(screen.queryByText("Saved speeches")).toBeNull();
		expect(screen.getByLabelText("Speech title")).toBeTruthy();
	});

	it("does not query on a slot that already has a speech", async () => {
		// protects=a slot with a speech never offers a replacement
		// fails_when=the predicate is dropped from the render and the fn is called
		// no_claim=none beyond protects
		getSaved.mockResolvedValue(SAVED);
		mount({ speechTitle: "Already Set" });
		expect(screen.getByLabelText("Speech title")).toBeTruthy();
		expect(getSaved).not.toHaveBeenCalled();
		expect(screen.queryByText("Saved speeches")).toBeNull();
	});

	it("does not query on the speech-log writer", async () => {
		// protects=a completed meeting's speech log edits, never links
		// fails_when=the writer check is dropped from the render
		// no_claim=none beyond protects
		getSaved.mockResolvedValue(SAVED);
		mount({}, "speech-log");
		expect(getSaved).not.toHaveBeenCalled();
		expect(screen.queryByText("Saved speeches")).toBeNull();
	});
});

describe("showsSavedSpeeches (#1712)", () => {
	const slot = { past: undefined, assigneeId: "m1", speechTitle: null };

	it("is true only for the agenda writer on a held slot with no speech", () => {
		// protects=the section's whole condition
		// fails_when=any one of the four conjuncts is dropped (see the cases below)
		// no_claim=the server's own refusal of a guest-held slot
		expect(showsSavedSpeeches(slot, "agenda")).toBe(true);
	});

	it("is false for the speech-log and past-speech writers", () => {
		// protects=only the agenda writer links
		// fails_when=the writer check is dropped
		// no_claim=none beyond protects
		expect(showsSavedSpeeches(slot, "speech-log")).toBe(false);
		expect(showsSavedSpeeches(slot, "past-speech")).toBe(false);
	});

	it("is false when the slot has a speech", () => {
		// protects=an existing speech is never offered a replacement
		// fails_when=the speechTitle check is dropped
		// no_claim=none beyond protects
		expect(showsSavedSpeeches({ ...slot, speechTitle: "Set" }, "agenda")).toBe(
			false,
		);
		// A stored TBA title is a speech row too (the column is NOT NULL).
		expect(showsSavedSpeeches({ ...slot, speechTitle: "TBA" }, "agenda")).toBe(
			false,
		);
	});

	it("is false with no assignee, and with a past-speech target", () => {
		// protects=an empty slot has no holder to list for; a past speech is not a slot
		// fails_when=the assignee or past check is dropped
		// no_claim=none beyond protects
		expect(showsSavedSpeeches({ ...slot, assigneeId: null }, "agenda")).toBe(
			false,
		);
		expect(
			showsSavedSpeeches(
				{
					...slot,
					past: {
						speechId: null,
						memberId: "m1",
						deliveredYear: null,
						deliveredMonth: null,
					},
				},
				"agenda",
			),
		).toBe(false);
	});
});
