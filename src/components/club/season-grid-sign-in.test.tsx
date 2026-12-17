// @vitest-environment jsdom
//
// The season grid's "Not going" chip is not a control for a name-picked viewer
// (#762), so #1863 puts ONE one-tap prompt above the table instead. The server
// functions and Better Auth's session hook are mocked at the module edge:
// what is asserted is what the grid SHOWS.
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SeasonGridData } from "#/server/season-grid";

vi.mock("#/lib/auth-client", () => ({
	authClient: { useSession: vi.fn() },
}));
vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(),
	sendPickedMemberSignIn: vi.fn(),
}));
vi.mock("#/server/sign-in-request", () => ({ requestSignIn: vi.fn() }));
vi.mock("#/server/slots", () => ({ claimSlot: vi.fn(), releaseSlot: vi.fn() }));
vi.mock("#/server/availability", () => ({
	clearAvailability: vi.fn(),
	markUnavailableReleasing: vi.fn(),
	setAvailability: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: { success: vi.fn(), message: vi.fn(), error: vi.fn() },
}));

import { authClient } from "#/lib/auth-client";
import {
	getPickedMemberSignInTarget,
	sendPickedMemberSignIn,
} from "#/server/picked-member-sign-in";
import { SeasonGrid } from "./season-grid";

Element.prototype.scrollIntoView = vi.fn();

const useSession = vi.mocked(authClient.useSession);
const BUTTON = /Email a sign-in link to/;
const LEAD = "Sign in to say you can make it after all";

const meeting = (id: string, over: Partial<SeasonGridData["meetings"][0]>) => ({
	id,
	scheduledAt: "2026-07-01T19:00:00Z",
	timezone: "UTC",
	urlKey: id,
	openCount: 1,
	totalSlots: 1,
	isPast: false,
	isAnchor: false,
	isCompleted: false,
	...over,
});

function gridData(
	meetings: SeasonGridData["meetings"],
	declinedIds: string[],
): SeasonGridData {
	return {
		clubSlug: "demo",
		meetings,
		rows: [
			{
				roleDefinitionId: "ti",
				slotIndex: 0,
				label: "Timer",
				shortCode: "Time",
				sortOrder: 0,
				isSpeakerRole: false,
			},
		],
		members: [],
		memberNames: [],
		guestNames: [],
		cells: [],
		unavailable: declinedIds.map((meetingId) => ({
			memberId: "m1",
			meetingId,
		})),
		contacted: [],
	} as SeasonGridData;
}

async function renderGrid(opts: {
	data: SeasonGridData;
	currentMemberId: string | null;
	source: "anon" | "session";
	orientation?: "roles" | "members";
	count?: 4 | 8 | "all";
}) {
	const rootRoute = createRootRoute({
		component: () => (
			<SeasonGrid
				data={opts.data}
				orientation={opts.orientation ?? "roles"}
				count={opts.count ?? "all"}
				currentMemberId={opts.currentMemberId}
				currentMemberSource={opts.source}
				clubId="club-1"
				publicShell
			/>
		),
	});
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(<RouterProvider router={router} />);
	await waitFor(() => expect(router.state.status).toBe("idle"));
}

beforeEach(() => {
	useSession.mockReturnValue({
		data: null,
		isPending: false,
	} as unknown as ReturnType<typeof authClient.useSession>);
	vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
		kind: "ready",
		masked: "a•••@example.com",
	});
});
afterEach(() => {
	cleanup();
	vi.clearAllMocks();
});

const upcoming = (ids: string[]) =>
	ids.map((id, i) =>
		meeting(id, {
			scheduledAt: `2026-07-0${i + 1}T19:00:00Z`,
			isAnchor: i === 0,
		}),
	);

describe("season grid: the declined chip's one-tap prompt (#1863)", () => {
	// protects=a picked, signed-out member with declined meetings sees exactly
	//   one one-tap button, carrying the chip's sentence as its lead, however
	//   many meetings they declined.
	// fails_when=the prompt renders once per declined chip, or without the lead.
	// no_claim=the send itself (one-tap-sign-in.test.tsx); the server answer is
	//   mocked, and jsdom does no layout, so "above the table, outside the
	//   scroller" is asserted by DOM order only.
	it("picked + declined: one button with the lead, for any number of declines", async () => {
		await renderGrid({
			data: gridData(upcoming(["a", "b", "c"]), ["a", "b", "c"]),
			currentMemberId: "m1",
			source: "anon",
		});
		expect(await screen.findAllByRole("button", { name: BUTTON })).toHaveLength(
			1,
		);
		// The lead is on the page once as text; each chip also carries it as a
		// `title` (a tooltip), which is not text content.
		expect(screen.getAllByText(LEAD)).toHaveLength(1);
		const button = screen.getByRole("button", { name: BUTTON });
		const table = document.querySelector("table") as HTMLElement;
		expect(
			button.compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(table.closest("[class*='overflow-auto']")?.contains(button)).toBe(
			false,
		);
	});

	// protects=a viewer with nothing to sign in for sees today's grid.
	// fails_when=a button or the lead appears for a session viewer (whose chip
	//   is a real control), a viewer with no pick, one with no declined chip,
	//   or one whose declined meeting is locked (no chip is shown for it).
	// no_claim=none beyond protects.
	it.each([
		["a session viewer", "m1", "session", ["a"], {}],
		["no pick", null, "anon", ["a"], {}],
		["no declined chip", "m1", "anon", [], {}],
		["only a locked declined meeting", "m1", "anon", ["a"], { isPast: true }],
	] as const)("%s: no prompt", async (_name, member, source, declined, over) => {
		await renderGrid({
			data: gridData(
				[meeting("a", { isAnchor: true, ...over })],
				[...declined],
			),
			currentMemberId: member,
			source,
		});
		// Let a mounted control (wrongly) settle before asserting its absence.
		await new Promise((r) => setTimeout(r, 20));
		expect(screen.queryByRole("button", { name: BUTTON })).toBeNull();
		expect(screen.queryByText(LEAD)).toBeNull();
	});

	// protects=the Members x Meetings orientation also gets the one prompt, for a
	//   picked viewer with a declined meeting.
	// fails_when=the prompt is wired to the roles orientation only.
	// no_claim=that the chip is the same element in both orientations.
	it("orientation=members: one prompt for a picked viewer", async () => {
		const data = gridData(upcoming(["a", "b"]), ["a", "b"]);
		data.members = [
			{ id: "m1", name: "Me Myself" },
		] as SeasonGridData["members"];
		data.memberNames = [{ id: "m1", name: "Me Myself" }];
		await renderGrid({
			data,
			currentMemberId: "m1",
			source: "anon",
			orientation: "members",
		});
		expect(await screen.findAllByRole("button", { name: BUTTON })).toHaveLength(
			1,
		);
	});

	// protects=a sign-in from the grid lands back on the same view: the current
	//   path with `?view=&count=`, built from props (no `window` in render), and
	//   never `?as=` or a token.
	// fails_when=returnTo drops the query, or carries `as` / `token`.
	// no_claim=the route's own search parsing.
	it.each([
		["roles", 8, "/club/demo?view=roles&count=8"],
		["members", "all", "/club/demo?view=members&count=all"],
	] as const)("returnTo for %s/%s is %s", async (orientation, count, want) => {
		vi.mocked(sendPickedMemberSignIn).mockResolvedValue({
			kind: "sent",
			masked: "a•••@example.com",
		});
		const data = gridData(upcoming(["a"]), ["a"]);
		data.members = [
			{ id: "m1", name: "Me Myself" },
		] as SeasonGridData["members"];
		data.memberNames = [{ id: "m1", name: "Me Myself" }];
		await renderGrid({
			data,
			currentMemberId: "m1",
			source: "anon",
			orientation,
			count,
		});
		fireEvent.click(await screen.findByRole("button", { name: BUTTON }));
		await waitFor(() => expect(sendPickedMemberSignIn).toHaveBeenCalled());
		const sent = vi.mocked(sendPickedMemberSignIn).mock.calls[0][0] as {
			data: { returnTo: string };
		};
		expect(sent.data.returnTo).toBe(want);
		expect(sent.data.returnTo).not.toMatch(/[?&](as|token)=/);
	});
});
