// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildMeetingRecap,
	MEETING_NOT_COMPLETED_MESSAGE,
	type MeetingRecapData,
} from "#/lib/meeting-recap";

// The sheet imports the server fn at module load, which reaches for #/db
// outside a server context. Stub it with the data the sheet would load.
const { getMeetingRecap } = vi.hoisted(() => ({ getMeetingRecap: vi.fn() }));
vi.mock("#/server/meeting-recap", () => ({ getMeetingRecap }));

import { MeetingRecapSheet } from "./meeting-recap-sheet";

const MEETING_ID = "00000000-0000-4000-8000-000000000001";

function dataWith(over: Partial<MeetingRecapData> = {}): MeetingRecapData {
	return {
		origin: "https://gavelup.app",
		club: { name: "Downtown", slug: "downtown", timezone: "UTC" },
		meeting: {
			id: MEETING_ID,
			urlKey: "2026-10-01",
			scheduledAt: new Date("2026-10-01T19:00:00Z"),
			meetingNumber: 12,
			theme: "Growth",
		},
		roles: [{ label: "Toastmaster", name: "Lauren Keeler" }],
		speeches: [],
		tableTopics: [],
		awards: [],
		attendance: { members: 8, guests: 2 },
		next: null,
		...over,
	};
}

function renderSheet() {
	return render(
		<MeetingRecapSheet
			open
			onOpenChange={() => {}}
			meetingId={MEETING_ID}
			selfMemberId={null}
		/>,
	);
}

let writeText: ReturnType<typeof vi.fn>;
let write: ReturnType<typeof vi.fn>;
beforeEach(() => {
	writeText = vi.fn().mockResolvedValue(undefined);
	write = vi.fn().mockResolvedValue(undefined);
	Object.defineProperty(navigator, "clipboard", {
		value: { writeText, write },
		configurable: true,
	});
	vi.stubGlobal(
		"ClipboardItem",
		class {
			constructor(public items: Record<string, Blob>) {}
		},
	);
});
afterEach(() => {
	cleanup();
	getMeetingRecap.mockReset();
	vi.unstubAllGlobals();
});

describe("MeetingRecapSheet (#1760)", () => {
	// protects=the read-only text box holds exactly buildMeetingRecap(data).text; fails_when=the sheet drafts from another builder, edits the text, or shows it editable; no_claim=the server fn is mocked to return fixed data, so loading and authorization are not exercised
	it("shows the builder's text in a read-only box", async () => {
		const data = dataWith();
		getMeetingRecap.mockResolvedValue(data);
		renderSheet();
		const box = (await screen.findByLabelText(
			"Message",
		)) as HTMLTextAreaElement;
		expect(box.value).toBe(buildMeetingRecap(data).text);
		expect(box.readOnly).toBe(true);
	});

	// protects=Copy for WhatsApp writes exactly the builder's plain text; fails_when=it copies the html, the subject, or a re-built string; no_claim=what the builder says (its own tests); clipboard is a stub
	it("Copy for WhatsApp writes exactly the text", async () => {
		const data = dataWith();
		getMeetingRecap.mockResolvedValue(data);
		renderSheet();
		await userEvent.click(
			await screen.findByRole("button", { name: /copy for whatsapp/i }),
		);
		expect(writeText).toHaveBeenCalledTimes(1);
		expect(writeText).toHaveBeenCalledWith(buildMeetingRecap(data).text);
	});

	// protects=Copy for email makes ONE rich write carrying text/html = html and text/plain = text when the browser supports it; fails_when=the two payloads swap, one is missing, or plain text is written instead; no_claim=a real browser's ClipboardItem (a stub class records the items)
	it("Copy for email writes html and plain text in one rich write", async () => {
		const data = dataWith();
		getMeetingRecap.mockResolvedValue(data);
		renderSheet();
		await userEvent.click(
			await screen.findByRole("button", { name: /copy for email/i }),
		);
		expect(write).toHaveBeenCalledTimes(1);
		expect(writeText).not.toHaveBeenCalled();
		const recap = buildMeetingRecap(data);
		const [item] = write.mock.calls[0][0] as {
			items: Record<string, Blob>;
		}[];
		expect(Object.keys(item.items).sort()).toEqual(["text/html", "text/plain"]);
		expect(await item.items["text/html"].text()).toBe(recap.html);
		expect(await item.items["text/plain"].text()).toBe(recap.text);
	});

	// protects=Copy for email falls back to writeText(text) when ClipboardItem is missing, and when the rich write rejects; fails_when=the fallback is dropped or copies the html; no_claim=real browser clipboard permission behaviour
	it.each([
		["ClipboardItem missing", "missing"],
		["rich write rejects", "rejects"],
	])("Copy for email falls back to plain text: %s", async (_l, how) => {
		const data = dataWith();
		getMeetingRecap.mockResolvedValue(data);
		if (how === "missing") vi.stubGlobal("ClipboardItem", undefined);
		else write.mockRejectedValue(new Error("denied"));
		renderSheet();
		await userEvent.click(
			await screen.findByRole("button", { name: /copy for email/i }),
		);
		await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
		expect(writeText).toHaveBeenCalledWith(buildMeetingRecap(data).text);
	});

	// protects=Open in mail app is a link to meetingRecapMailtoHref when the draft fits, and is replaced by the "Too long" line when it does not; fails_when=the button shows for a draft too long for a mailto, or hides for one that fits; no_claim=a mail client opening (jsdom does not navigate)
	it("offers the mail link for a short draft, the Too-long line for a long one", async () => {
		getMeetingRecap.mockResolvedValue(dataWith());
		renderSheet();
		const link = (await screen.findByRole("link", {
			name: /open in mail app/i,
		})) as HTMLAnchorElement;
		expect(link.getAttribute("href")).toMatch(/^mailto:\?subject=/);
		expect(screen.queryByText(/too long to open in a mail app/i)).toBeNull();
		cleanup();
		getMeetingRecap.mockResolvedValue(
			dataWith({
				roles: Array.from({ length: 80 }, (_, i) => ({
					label: `Role number ${i}`,
					name: `Somebody With A Long Name ${i}`,
				})),
			}),
		);
		renderSheet();
		await screen.findByText(
			"Too long to open in a mail app — use Copy for email.",
		);
		expect(
			screen.queryByRole("link", { name: /open in mail app/i }),
		).toBeNull();
		expect(
			screen.getByRole("button", { name: /copy for email/i }),
		).toBeTruthy();
	});

	// protects=a server refusal (stale page: meeting not completed) shows its message instead of a blank sheet; fails_when=the error is swallowed or the loading line stays; no_claim=the real server refusal (the logic's integration test)
	it("shows the server's message when the load is refused", async () => {
		getMeetingRecap.mockRejectedValue(new Error(MEETING_NOT_COMPLETED_MESSAGE));
		renderSheet();
		await screen.findByText(MEETING_NOT_COMPLETED_MESSAGE);
		expect(screen.queryByText("Loading…")).toBeNull();
		expect(screen.queryByLabelText("Message")).toBeNull();
	});
});
