// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LineupBlastData } from "#/lib/lineup-blast";

// The sheet imports the server fn at module load, which reaches for #/db
// outside a server context. Stub it with the data the sheet would load.
const { getLineupBlast } = vi.hoisted(() => ({ getLineupBlast: vi.fn() }));
vi.mock("#/server/lineup-blast", () => ({ getLineupBlast }));

import { LineupBlastSheet } from "./lineup-blast-sheet";

const DATA: LineupBlastData = {
	origin: "https://gavelup.app",
	club: { name: "Downtown", slug: "downtown", timezone: "UTC" },
	meeting: {
		id: "00000000-0000-4000-8000-000000000001",
		urlKey: "2026-10-01",
		scheduledAt: new Date("2026-10-01T19:00:00Z"),
	},
	slots: [
		{
			roleName: "Toastmaster",
			slotIndex: 0,
			status: "confirmed",
			assigneeName: "Lauren Keeler",
		},
		{
			roleName: "Timer",
			slotIndex: 0,
			status: "claimed",
			assigneeName: "Mari Wondimu",
		},
		{ roleName: "Speaker", slotIndex: 0, status: "open", assigneeName: null },
		{ roleName: "Speaker", slotIndex: 1, status: "open", assigneeName: null },
	],
};

afterEach(() => {
	cleanup();
	getLineupBlast.mockReset();
});

describe("LineupBlastSheet preview (#1719)", () => {
	// protects=the preview lists only filled lines (✅ on confirmed, nothing on claimed) and then the builder's open line; fails_when=an open role gets its own row, a Confirmed chip returns, or the open words are re-decided in the sheet; no_claim=the server fn is mocked to return fixed data, so loading and authorization are not exercised
	it("renders filled lines and the builder's open line, with no chip", async () => {
		getLineupBlast.mockResolvedValue(DATA);
		const { container } = render(
			<LineupBlastSheet
				open
				onOpenChange={() => {}}
				meetingId={DATA.meeting.id}
				selfMemberId={null}
			/>,
		);
		const preview = await screen.findByTestId("lineup-preview");
		await waitFor(() => expect(preview.querySelectorAll("li")).toHaveLength(2));
		const rows = [...preview.querySelectorAll("li")].map((li) =>
			li.textContent?.trim(),
		);
		expect(rows).toEqual([
			"Toastmaster – Lauren Keeler ✅",
			"Timer – Mari Wondimu",
		]);
		// The open line is rendered once, in the destructive-coloured element.
		const red = [...document.body.querySelectorAll(".text-destructive")];
		expect(red.map((el) => el.textContent)).toEqual([
			"🙋 Still open (2): Speaker ×2",
		]);
		const doc = container.ownerDocument.body;
		expect(doc.textContent).not.toContain("Confirmed");
		expect(doc.querySelector(".bg-warning-soft")).toBeNull();
	});
});

describe("LineupBlastSheet copy button wording (#1758)", () => {
	// protects=the lineup blast's copy button reads "Copy as text" (it pastes anywhere, WhatsApp is no longer named) and the old "Copy for WhatsApp" is gone; fails_when=the label reverts to naming WhatsApp or the button is renamed or removed; no_claim=what is copied (the builder's tests) or the Share button
	it("labels the copy button 'Copy as text', not 'Copy for WhatsApp'", async () => {
		getLineupBlast.mockResolvedValue(DATA);
		render(
			<LineupBlastSheet
				open
				onOpenChange={() => {}}
				meetingId={DATA.meeting.id}
				selfMemberId={null}
			/>,
		);
		await screen.findByTestId("lineup-preview");
		expect(screen.getByRole("button", { name: "Copy as text" })).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /copy for whatsapp/i }),
		).toBeNull();
	});
});
