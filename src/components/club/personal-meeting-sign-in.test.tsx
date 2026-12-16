// @vitest-environment jsdom
//
// The wiring of the one-tap sign-in on the personal meeting page (#1862):
// the card's gate, the identity it is given, and the refusal toast's "Sign in"
// opening the sheet for the picked member. `one-tap-sign-in.test.tsx` covers
// the control itself; the server functions and Better Auth are mocked here.
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";

vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: vi.fn(() => ({ data: null, isPending: false })),
	},
}));
vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(async () => ({
		kind: "ready",
		masked: "a•••@example.com",
	})),
	sendPickedMemberSignIn: vi.fn(async () => ({
		kind: "sent",
		masked: "a•••@example.com",
	})),
}));
vi.mock("#/server/sign-in-request", () => ({ requestSignIn: vi.fn() }));
vi.mock("#/server/availability", () => ({
	markUnavailableReleasing: vi.fn(async () => ({ ok: true, released: 0 })),
}));
vi.mock("#/server/attendance-plan", () => ({
	setPlannedAttendance: vi.fn(async () => ({ ok: true, confirmedRoles: [] })),
}));
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const { getPickedMemberSignInTarget, sendPickedMemberSignIn } = await import(
	"#/server/picked-member-sign-in"
);
const { setPlannedAttendance } = await import("#/server/attendance-plan");
const { toast } = await import("sonner");
const { PersonalMeetingBody } = await import("./personal-meeting-body");
type PersonalMeetingView =
	import("#/server/personal-meeting").PersonalMeetingView;

const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const view: PersonalMeetingView = {
	club: {
		id: CLUB_ID,
		name: "Harbor City Speakers",
		timezone: "America/Chicago",
	},
	meeting: {
		id: "22222222-2222-4222-8222-222222222222",
		scheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
		lengthMinutes: 90,
		theme: null,
		wordOfTheDay: null,
		tableTopicsNotes: null,
		status: "scheduled",
	},
	member: { id: MEMBER_ID, name: "Marcus Lee" },
	roles: [],
	planStatus: null,
};

async function renderBody(canRepick: boolean) {
	const rootRoute = createRootRoute({
		component: () => (
			<PersonalMeetingBody
				view={view}
				clubId="harbor-city"
				meetingId="2026-09-05"
				onChanged={async () => {}}
				onNotYou={() => {}}
				canRepick={canRepick}
				roleGuides={[]}
			/>
		),
	});
	rootRoute.addChildren([
		createRoute({
			getParentRoute: () => rootRoute,
			path: "/club/$clubId/meeting/$meetingId",
			component: () => null,
		}),
	]);
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(<RouterProvider router={router} />);
	await waitFor(() => expect(router.state.status).toBe("idle"));
	await act(async () => {});
}

describe("PersonalMeetingBody sign-in wiring (#1862)", () => {
	it("a name-picked viewer gets the card for THIS member, returning to this page", async () => {
		// protects=the card is mounted for canRepick with the viewed member's id and the page's own link
		// fails_when=the card is dropped, gated the wrong way, or handed another member or returnTo
		// no_claim=what the card does after a send is one-tap-sign-in.test.tsx's
		await renderBody(true);
		expect(getPickedMemberSignInTarget).toHaveBeenCalledWith({
			data: { clubId: CLUB_ID, memberId: MEMBER_ID },
		});
		await userEvent.click(
			screen.getByRole("button", { name: /Email a sign-in link to/ }),
		);
		expect(sendPickedMemberSignIn).toHaveBeenCalledWith({
			data: {
				clubId: CLUB_ID,
				memberId: MEMBER_ID,
				returnTo: "/club/harbor-city/meeting/2026-09-05/me",
			},
		});
	});

	it("a signed-in viewer (canRepick false) gets no card and no lookup", async () => {
		// protects=the card never shows for a session-holder
		// fails_when=the canRepick gate is removed or inverted
		// no_claim=none beyond protects
		await renderBody(false);
		expect(screen.queryByRole("region", { name: "Sign in" })).toBeNull();
		expect(getPickedMemberSignInTarget).not.toHaveBeenCalled();
	});

	it("a sign-in refusal's toast action opens the sheet for the viewed member", async () => {
		// protects=SignInSheetHost is mounted on this page and showWriteError is given this member
		// fails_when=the host is dropped (the action falls back to /signin) or the identity is not passed
		// no_claim=sonner is mocked; the action's onClick is invoked directly
		vi.mocked(setPlannedAttendance).mockRejectedValueOnce(
			new Error(SIGN_IN_REQUIRED_MESSAGE),
		);
		await renderBody(true);
		await userEvent.click(
			screen.getByRole("button", { name: "Yes, I'm coming" }),
		);
		const options = vi
			.mocked(toast.error)
			.mock.calls.at(-1)?.[1] as unknown as {
			action: { label: string; onClick: () => void };
		};
		expect(options.action.label).toBe("Sign in");
		vi.mocked(getPickedMemberSignInTarget).mockClear();
		await act(async () => {
			options.action.onClick();
		});
		expect(screen.getByRole("dialog").textContent).toContain(
			"Email a sign-in link to",
		);
		expect(getPickedMemberSignInTarget).toHaveBeenCalledWith({
			data: { clubId: CLUB_ID, memberId: MEMBER_ID },
		});
	});
});
