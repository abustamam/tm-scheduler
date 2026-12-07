// @vitest-environment jsdom
//
// "Copy guest link" (#1690): the per-meeting guest-book link an officer pastes
// into the call chat. Two surfaces, one rule: only for someone who manages the
// meeting, and only when there is a call to paste it into (the ROUTE decides the
// latter and the cancelled case, and hands each surface a path or nothing).
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { toastSuccess, toastError } = vi.hoisted(() => ({
	toastSuccess: vi.fn(),
	toastError: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: { success: toastSuccess, error: toastError },
}));
vi.mock("#/server/guest-pipeline", () => ({ updateGuest: vi.fn() }));
vi.mock("#/server/guests", () => ({
	getGuestProfile: vi.fn().mockResolvedValue(null),
	updateGuestProfile: vi.fn(),
}));
vi.mock("#/server/packet", () => ({ getPacketContext: vi.fn() }));
vi.mock("#/server/promo", () => ({ getPromoContext: vi.fn() }));

import { AttendanceGuestsGroup } from "#/components/club/attendance-guests-group";
import { MeetingToolbar } from "#/components/club/meeting-toolbar";
import type { MeetingPhase } from "#/lib/meeting-lifecycle";
import { promoGuestBookPath } from "#/lib/promo-template";
import { renderUnderMemoryRouter } from "#/test/router-harness";

const PATH = promoGuestBookPath("downtown", "2026-08-10");
const writeText = vi.fn(async (_: string) => {});

beforeEach(() => {
	Object.defineProperty(navigator, "clipboard", {
		value: { writeText },
		configurable: true,
	});
});

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const group = {
	guests: [{ guestId: "g1", name: "Lovelace, Ada", fromRole: false }],
	clubGuests: [{ id: "g1", name: "Lovelace, Ada" }],
	locked: false,
	onAddGuest: vi.fn(),
	onRemoveGuest: vi.fn(),
};

const toolbar = (over: Record<string, unknown> = {}) => ({
	phase: "today" as MeetingPhase,
	clubSlug: "downtown",
	meetingId: "2026-08-10",
	dbMeetingId: "11111111-2222-4333-8444-555555555555",
	sharePath: "/club/downtown/meeting/2026-08-10",
	wordOfTheDay: null,
	hasIdentity: true,
	canManage: true,
	locked: false,
	canComplete: false,
	hasAddableRoles: false,
	lifecycleBusy: false,
	onAddRole: vi.fn(),
	onComplete: vi.fn(),
	onReopen: vi.fn(),
	...over,
});

describe("Copy guest link in the attendance Guests group (#1690)", () => {
	it("copies the absolute guest-book URL and toasts when the route hands it a path", async () => {
		// protects=AC11 (panel): the button copies <origin>/club/<slug>/meeting/<urlKey>/guest-book
		// fails_when=the button is missing, copies the meeting page or club guest book, or copies a relative path
		// no_claim=the route's gating of the path is covered by the toolbar cases and the route wiring, not here; clipboard is stubbed
		renderGroup(PATH);
		await userEvent.click(
			screen.getByRole("button", { name: /copy guest link/i }),
		);
		expect(writeText).toHaveBeenCalledWith(
			`${window.location.origin}/club/downtown/meeting/2026-08-10/guest-book`,
		);
		expect(toastSuccess).toHaveBeenCalledWith("Guest link copied");
	});

	it("renders no button when there is no path (no video link, cancelled or not a manager)", () => {
		// protects=AC11 (panel, negative): null path means no button and no disabled stand-in
		// fails_when=the group renders the control regardless of the prop
		// no_claim=that the route passes null in each of those cases; this only proves the closed default
		renderGroup(null);
		// The group did render (a vacuous pass otherwise): its heading and a guest.
		expect(screen.getByText("Guests")).toBeTruthy();
		expect(screen.getByText("Lovelace, Ada")).toBeTruthy();
		expect(screen.queryByText(/copy guest link/i)).toBeNull();
	});
});

function renderGroup(guestBookPath: string | null) {
	return render(
		<AttendanceGuestsGroup {...group} guestBookPath={guestBookPath} />,
	);
}

describe("Copy guest link in the meeting toolbar (#1690)", () => {
	it("an officer on a meeting with a video link sees it and copies the URL", async () => {
		// protects=AC11 (toolbar): Manage menu item copies <origin>/club/<slug>/meeting/<urlKey>/guest-book
		// fails_when=the item is missing for a manager with a link, or copies another URL
		// no_claim=clipboard is stubbed; the route's derivation of the path (video link, not cancelled) is not run here
		await renderUnderMemoryRouter(
			<MeetingToolbar {...toolbar({ guestBookPath: PATH })} />,
		);
		await userEvent.click(screen.getByRole("button", { name: /^manage$/i }));
		await userEvent.click(
			screen.getByRole("menuitem", { name: /copy guest link/i }),
		);
		expect(writeText).toHaveBeenCalledWith(
			`${window.location.origin}/club/downtown/meeting/2026-08-10/guest-book`,
		);
		expect(toastSuccess).toHaveBeenCalledWith("Guest link copied");
	});

	it("is absent with no path and for a non-manager", async () => {
		// protects=AC11 (toolbar, negative): a null path (the route's answer for no video link or a cancelled meeting) and a non-manager each hide the item
		// fails_when=either is dropped from the gate (mutation-checked: dropping `canEdit &&` alone is caught here)
		// no_claim=canEditWod stands in for any other Manage item so the menu renders for a non-manager; that the route passes null for no link or a cancelled meeting is the route wiring guard's and hasMeetingGuestLink's tests, not run here
		const open = async (over: Record<string, unknown>) => {
			await renderUnderMemoryRouter(
				<MeetingToolbar {...toolbar({ canEditWod: true, ...over })} />,
			);
			await userEvent.click(screen.getByRole("button", { name: /^manage$/i }));
			// The menu is open (a vacuous pass otherwise).
			expect(
				screen.getByRole("menuitem", { name: /Edit Word of the Day/i }),
			).toBeTruthy();
			expect(
				screen.queryByRole("menuitem", { name: /copy guest link/i }),
			).toBeNull();
			cleanup();
		};
		await open({ guestBookPath: null });
		await open({ guestBookPath: PATH, canManage: false });
	});
});
