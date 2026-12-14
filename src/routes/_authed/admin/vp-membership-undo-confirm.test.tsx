// @vitest-environment jsdom
//
// The "Undo conversion" confirm names what the undo does for THIS card (#1748):
// a created membership is removed, a reused membership is not deleted.
// The wording lives in `#/lib/guest-undo-confirm`; this pins that the card
// passes its own `conversionCreatedMembership` into it. Harness as in
// vp-membership.test.tsx.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PipelineGuestRow } from "#/server/guest-pipeline";
import { undoGuestConversion } from "#/server/guest-pipeline";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/guest-pipeline", () => ({
	convertGuestToMember: vi.fn(),
	deleteGuest: vi.fn(),
	getGuestInviteContext: vi.fn(),
	getGuestPipeline: vi.fn(),
	getOtherAdminClubs: vi.fn(),
	getLinkCandidates: vi.fn(),
	linkGuestToMember: vi.fn(),
	recordGuestInvite: vi.fn(),
	setGuestStage: vi.fn(),
	undoGuestConversion: vi.fn().mockResolvedValue({ ok: true }),
	unlinkGuestFromMember: vi.fn(),
	updateGuest: vi.fn(),
}));
vi.mock("#/server/guest-invite-template", () => ({
	getGuestInviteTemplates: vi.fn(),
}));
vi.mock("#/server/clubs", () => ({ getClubByIdentifier: vi.fn() }));
vi.mock("#/server/guests", () => ({
	getGuestProfile: vi.fn().mockResolvedValue(null),
	getGuestProfiles: vi.fn().mockResolvedValue({ rows: [], brought: [] }),
	updateGuestProfile: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { toast } from "sonner";
import { Route } from "./vp-membership";

afterEach(() => {
	cleanup();
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

function joinedGuest(createdMembership: boolean | undefined): PipelineGuestRow {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ada Guest",
		preferredName: null,
		email: "ada@example.com",
		phone: null,
		phoneRaw: null,
		contactRefusal: null,
		stage: "joined",
		convertedMembershipId: "33333333-3333-4333-8333-333333333333",
		linkReversible: false,
		conversionUndoable: true,
		conversionCreatedMembership: createdMembership,
		firstVisitAt: null,
		inviteFirstVisitAt: null,
		inviteVisitCount: 0,
		lastVisitAt: null,
		lastVisitWasLatestMeeting: false,
		visitCount: 0,
		heldSlotCount: 0,
		lastInvite: null,
		inviteCount: 0,
		invitedMeetingIds: [],
		createdAt: new Date("2026-08-01T00:00:00Z"),
	};
}

async function confirmTextFor(
	createdMembership: boolean | undefined,
): Promise<string> {
	const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		guests: [joinedGuest(createdMembership)],
		profiles: { rows: [], brought: [] },
		clubId: "22222222-2222-4222-8222-222222222222",
		clubName: "Downtown Club",
		clubSlug: "downtown",
		inviteContext: { timezone: "America/Los_Angeles", nextMeeting: null },
		guestInviteTemplates: {},
		guestInviteTemplatesFailed: false,
		readOnly: false,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
	fireEvent.keyDown(
		screen.getByRole("button", { name: "More actions for Ada Guest" }),
		{ key: "Enter" },
	);
	fireEvent.click(
		await screen.findByRole("menuitem", { name: "Undo conversion" }),
	);
	expect(confirm).toHaveBeenCalledTimes(1);
	return String(confirm.mock.calls[0]?.[0]);
}

describe("Undo conversion confirm text (#1748)", () => {
	it("says the created membership is removed", async () => {
		expect(await confirmTextFor(true)).toContain(
			"removes the membership the conversion created",
		);
	});

	it("says a reused membership is not deleted, without claiming an account or roster stay", async () => {
		const t = await confirmTextFor(false);
		expect(t).toContain("the membership is not deleted");
		expect(t).not.toContain("stays on the roster");
		expect(t).not.toContain("with their account");
		expect(t).not.toContain("removes the membership");
	});
});

async function undoWith(result: Record<string, unknown>) {
	vi.mocked(undoGuestConversion).mockResolvedValue(result as never);
	vi.spyOn(window, "confirm").mockReturnValue(true);
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		guests: [joinedGuest(false)],
		profiles: { rows: [], brought: [] },
		clubId: "22222222-2222-4222-8222-222222222222",
		clubName: "Downtown Club",
		clubSlug: "downtown",
		inviteContext: { timezone: "America/Los_Angeles", nextMeeting: null },
		guestInviteTemplates: {},
		guestInviteTemplatesFailed: false,
		readOnly: false,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
	fireEvent.keyDown(
		screen.getByRole("button", { name: "More actions for Ada Guest" }),
		{ key: "Enter" },
	);
	fireEvent.click(
		await screen.findByRole("menuitem", { name: "Undo conversion" }),
	);
	await vi.waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
	return vi.mocked(toast.success).mock.calls[0] as [
		string,
		{ description?: React.ReactElement; duration?: number } | undefined,
	];
}

describe("Undo conversion toast names roles that stayed (#1769)", () => {
	const left = [
		{
			slotId: "s2",
			meetingId: "m2",
			scheduledAt: new Date("2026-01-22T02:00:00Z"),
			roleName: "Timer",
		},
		{
			slotId: "s1",
			meetingId: "m1",
			scheduledAt: new Date("2026-01-15T02:00:00Z"),
			roleName: "Grammarian",
		},
	];

	it("lists each role in club-local date order and does not auto-dismiss", async () => {
		const [msg, opts] = await undoWith({ ok: true, leftWithMember: left });
		expect(msg).toBe("Ada Guest is a guest again.");
		const { container } = renderToContainer(opts?.description);
		const items = [...container.querySelectorAll("li")].map(
			(li) => li.textContent,
		);
		expect(items).toEqual([
			"Grammarian on Wed, Jan 14 stayed with Ada Guest, who changed it after the conversion.",
			"Timer on Wed, Jan 21 stayed with Ada Guest, who changed it after the conversion.",
		]);
		expect(opts?.duration).toBe(Number.POSITIVE_INFINITY);
	});

	it("is unchanged with no leftWithMember", async () => {
		const [msg, opts] = await undoWith({ ok: true });
		expect(msg).toBe("Ada Guest is a guest again.");
		expect(opts).toBeUndefined();
	});

	it("shows both statusLeftAs and the roles", async () => {
		const [msg, opts] = await undoWith({
			ok: true,
			statusLeftAs: "active",
			leftWithMember: left,
		});
		expect(msg).toContain("left standing as active");
		expect(
			renderToContainer(opts?.description).container.textContent,
		).toContain("Grammarian on Wed, Jan 14");
	});
});

function renderToContainer(node: React.ReactElement | undefined) {
	const host = document.createElement("div");
	const r = render(node ?? <></>, { container: host });
	return { container: r.container };
}
