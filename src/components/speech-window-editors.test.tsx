// @vitest-environment jsdom
//
// protects=both speech editors (the claim sheet and the edit sheet) default the
// Min/Max fields from the chosen Pathways project, 5-7 with none, and never
// overwrite a stored window on open (#1674)
// fails_when=picking a project leaves the old window, clearing it does not reset
// to 5-7, the claim sheet carries one slot's window to the next, or opening a
// speech with a stored window replaces it
// no_claim=the server-side fill (project-speech-window.integration.test.ts)
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	type AgendaSlot,
	ClaimSheet,
} from "#/components/agenda/meeting-agenda";
import { EditSpeechSheet } from "#/components/club/edit-speech-sheet";
import type { PickerPath } from "#/server/project-picker";

vi.mock("#/db", () => ({ db: {} }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("#/server/slots", () => ({ updateSpeakerDetails: vi.fn() }));
vi.mock("#/server/speeches", () => ({
	addPastSpeechFn: vi.fn(),
	editPastSpeechFn: vi.fn(),
	deletePastSpeechFn: vi.fn(),
	editSpeechFromLog: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (importOriginal) =>
	(await import("#/test/router-link-stub")).routerLinkMock(
		await importOriginal<typeof import("@tanstack/react-router")>(),
	),
);

const row = (id: string, name: string) => ({
	id,
	level: 1,
	name,
	isRequired: false,
	series: null,
	complete: false,
	given: [],
	booked: [],
});
const PATHS: PickerPath[] = [
	{
		pathId: "p1",
		courseCode: "8701",
		name: "Presentation Mastery",
		status: "current",
		defaultLevel: 1,
		projects: [row("ice", "Ice Breaker"), row("lead", "Lead in Any Situation")],
	},
];
const options = vi.hoisted(() => ({ paths: [] as PickerPath[] }));
vi.mock("#/server/project-picker", () => ({
	getProjectOptions: vi.fn(async () => options.paths),
}));
options.paths = PATHS;

class ResizeObserverStub {
	observe() {}
	unobserve() {}
	disconnect() {}
}
globalThis.ResizeObserver =
	ResizeObserverStub as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView = () => {};

afterEach(cleanup);

const min = () => screen.getByLabelText("Min minutes") as HTMLInputElement;
const max = () => screen.getByLabelText("Max minutes") as HTMLInputElement;

async function pick(user: ReturnType<typeof userEvent.setup>, name: RegExp) {
	// The paths load asynchronously; until they do the picker is free text.
	const trigger = await waitFor(() => {
		const t = document.getElementById("project-picker-trigger");
		expect(t).toBeTruthy();
		return t as Element;
	});
	await user.click(trigger);
	await user.click(await screen.findByRole("button", { name }));
}

const speakerSlot = (id: string) =>
	({
		id,
		roleName: "Speaker",
		slotIndex: 0,
		isSpeakerRole: true,
	}) as unknown as AgendaSlot;

function claim(slot: AgendaSlot | null) {
	return (
		<ClaimSheet
			slot={slot}
			claimantMemberId="m1"
			canClaim
			roleCounts={{}}
			onClaim={async () => {}}
			onOpenChange={() => {}}
			onClaimed={() => {}}
		/>
	);
}

const editSlot = (
	over: Partial<{
		id: string;
		minMinutes: number | null;
		maxMinutes: number | null;
		projectName: string | null;
	}> = {},
) => ({
	id: "s1",
	label: "Jo",
	speechTitle: null,
	pathwayPath: null,
	projectName: null,
	projectLevel: null,
	projectId: null,
	assigneeId: "m1",
	minMinutes: null,
	maxMinutes: null,
	presentationUrl: null,
	introduction: null,
	...over,
});

describe("ClaimSheet window (#1674)", () => {
	it("opens at 5/7, follows the project, and resets when cleared", async () => {
		const user = userEvent.setup({ pointerEventsCheck: 0 });
		render(claim(speakerSlot("a")));
		expect([min().value, max().value]).toEqual(["5", "7"]);
		await pick(user, /Ice Breaker/);
		expect([min().value, max().value]).toEqual(["4", "6"]);
		await user.click(screen.getByLabelText("Clear project"));
		expect([min().value, max().value]).toEqual(["5", "7"]);
	});

	it("resets to 5/7 when reopened on another slot", async () => {
		const user = userEvent.setup({ pointerEventsCheck: 0 });
		const { rerender } = render(claim(speakerSlot("a")));
		await pick(user, /Lead in Any Situation/);
		expect([min().value, max().value]).toEqual(["8", "10"]);
		rerender(claim(null));
		rerender(claim(speakerSlot("b")));
		expect([min().value, max().value]).toEqual(["5", "7"]);
	});
});

describe("EditSpeechSheet window (#1674)", () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const edit = (slot: ReturnType<typeof editSlot>) => (
		<QueryClientProvider client={client}>
			<EditSpeechSheet slot={slot} onOpenChange={() => {}} onSaved={() => {}} />
		</QueryClientProvider>
	);

	it("a project pick fills the window; clearing it gives 5-7", async () => {
		const user = userEvent.setup({ pointerEventsCheck: 0 });
		render(edit(editSlot()));
		expect([min().value, max().value]).toEqual(["5", "7"]);
		await pick(user, /Ice Breaker/);
		expect([min().value, max().value]).toEqual(["4", "6"]);
		await pick(user, /Lead in Any Situation/);
		expect([min().value, max().value]).toEqual(["8", "10"]);
		await user.click(screen.getByLabelText("Clear project"));
		await waitFor(() => expect([min().value, max().value]).toEqual(["5", "7"]));
	});

	it("opening a speech with a stored window keeps it", () => {
		render(
			edit(
				editSlot({ minMinutes: 9, maxMinutes: 11, projectName: "Ice Breaker" }),
			),
		);
		expect([min().value, max().value]).toEqual(["9", "11"]);
	});
});
