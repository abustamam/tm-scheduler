// @vitest-environment jsdom
//
// The one-tap RSVP page (#1442): what a tap may write, signed in and out.
// Server fns are mocked at the module edge (they reach `#/db`); the server's own
// rules (ADR-0026's fill-blank refusal, the release's session gate) are covered
// by `attendance-decline.integration.test.ts`, so what is pinned HERE is what the
// page sends and, as important, what it refuses to send.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	isNotFound,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import type React from "react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/meetings", () => ({ getPublicMeetingByKey: vi.fn() }));
vi.mock("#/lib/club-route", () => ({ resolveClubOrRedirect: vi.fn() }));
vi.mock("#/server/attendance-plan", () => ({ setPlannedAttendance: vi.fn() }));
vi.mock("#/server/slots", () => ({ confirmSlot: vi.fn() }));
vi.mock("#/server/guest-rsvp", () => ({ submitGuestRsvp: vi.fn() }));
vi.mock("#/server/personal-meeting", () => ({
	getPublicPersonalMeetingView: vi.fn(),
}));
vi.mock("#/lib/auth-client", () => ({
	authClient: { useSession: vi.fn() },
}));
// The one-tap control (#1863) at the module edge. Default `ineligible`: it
// renders nothing, so every older case still sees its /signin link.
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(async () => ({ kind: "ineligible" })),
	sendPickedMemberSignIn: vi.fn(),
}));
vi.mock("#/server/ballot-session-voter", () => ({
	getBallotSessionVoter: vi.fn(),
}));
vi.mock("#/components/club/pick-name-form", () => ({
	PickNameForm: (p: {
		onPicked: (m: { id: string; name: string }) => void;
	}) => (
		<button
			type="button"
			onClick={() => p.onPicked({ id: "pick-id", name: "Pat Picked" })}
		>
			pick-name-form
		</button>
	),
}));
vi.mock("#/components/club/cover-sheet", () => ({
	CoverSheet: (p: { slots: { roleLabel: string }[]; mode?: string }) => (
		<div data-testid="cover-sheet" data-mode={p.mode}>
			{p.slots.map((s) => s.roleLabel).join(",")}
		</div>
	),
}));

import { authClient } from "#/lib/auth-client";
import { resolveClubOrRedirect } from "#/lib/club-route";
import { memberKey } from "#/lib/member-identity";
import { promoMeetingPath } from "#/lib/promo-template";
import { Route } from "#/routes/club.$clubId_.meeting.$meetingId.rsvp";
import { setPlannedAttendance } from "#/server/attendance-plan";
import { getBallotSessionVoter } from "#/server/ballot-session-voter";
import { submitGuestRsvp } from "#/server/guest-rsvp";
import { getPublicMeetingByKey } from "#/server/meetings";
import { getPublicPersonalMeetingView } from "#/server/personal-meeting";
import { getPickedMemberSignInTarget } from "#/server/picked-member-sign-in";
import { confirmSlot } from "#/server/slots";

const CLUB_ID = "11111111-1111-4111-8111-111111111111";
const MEETING_ID = "22222222-2222-4222-8222-222222222222";
const MEMBER_ID = "33333333-3333-4333-8333-333333333333";
const SOON = new Date(Date.now() + 3 * 86_400_000).toISOString();

// biome-ignore lint/suspicious/noExplicitAny: route loaders take a router ctx
function runLoader(ctx: unknown): Promise<any> {
	// biome-ignore lint/suspicious/noExplicitAny: loader union has no call sig
	return (Route.options as any).loader(ctx);
}

function mockClub() {
	vi.mocked(resolveClubOrRedirect).mockResolvedValue({
		id: CLUB_ID,
		slug: "downtown",
		name: "Downtown Toastmasters",
		// biome-ignore lint/suspicious/noExplicitAny: partial club is enough
	} as any);
}

describe("rsvp route loader", () => {
	afterEach(() => vi.clearAllMocks());

	it("404s on an unknown meeting key", async () => {
		mockClub();
		vi.mocked(getPublicMeetingByKey).mockRejectedValue(
			new Error("Meeting not found."),
		);
		await expect(
			runLoader({
				params: { clubId: "downtown", meetingId: "2026-01-01" },
				location: { href: "/" },
			}),
		).rejects.toSatisfy(isNotFound);
	});

	it("404s when the meeting belongs to another club", async () => {
		mockClub();
		vi.mocked(getPublicMeetingByKey).mockResolvedValue({
			meeting: { id: MEETING_ID, clubId: "other" },
			// biome-ignore lint/suspicious/noExplicitAny: partial detail is enough
		} as any);
		await expect(
			runLoader({
				params: { clubId: "downtown", meetingId: "2026-01-01" },
				location: { href: "/" },
			}),
		).rejects.toSatisfy(isNotFound);
	});
});

function view(
	over: {
		planStatus?: "coming" | "not_coming" | null;
		roles?: {
			slotId: string;
			roleName: string;
			status?: "claimed" | "confirmed";
		}[];
	} = {},
) {
	return {
		club: { id: CLUB_ID, name: "Downtown Toastmasters", timezone: "UTC" },
		meeting: {
			id: MEETING_ID,
			scheduledAt: SOON,
			status: "scheduled",
			theme: null,
		},
		member: { id: MEMBER_ID, name: "Ada Lovelace" },
		// Default `confirmed`: only a test about confirming asks for `claimed`.
		roles: (over.roles ?? []).map((r) => ({
			status: "confirmed",
			...r,
		})),
		planStatus: over.planStatus ?? null,
		// biome-ignore lint/suspicious/noExplicitAny: partial view is enough
	} as any;
}

async function renderPage(
	meeting: {
		status?: string;
		scheduledAt?: string;
		location?: string | null;
		address?: string | null;
		venueName?: string | null;
	} = {},
) {
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		clubId: CLUB_ID,
		clubName: "Downtown Toastmasters",
		timezone: "UTC",
		meeting: {
			id: MEETING_ID,
			status: "scheduled",
			scheduledAt: SOON,
			lengthMinutes: 90,
			theme: null,
			...meeting,
		},
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);
	vi.spyOn(Route, "useParams").mockReturnValue({
		clubId: "downtown",
		meetingId: "2026-01-01",
	} as never);
	const Component = Route.options.component as () => React.ReactElement;
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const rootRoute = createRootRoute({
		component: () => (
			<QueryClientProvider client={qc}>
				<Component />
			</QueryClientProvider>
		),
	});
	const router = createRouter({
		routeTree: rootRoute,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	render(<RouterProvider router={router} />);
	await waitFor(() => expect(router.state.status).toBe("idle"));
}

let sessionValue: unknown = { data: null, isPending: false };
const sessionListeners = new Set<() => void>();
/** A reactive `useSession`: changing it re-renders the page, like better-auth. */
function setSession(v: unknown) {
	sessionValue = v;
	for (const l of sessionListeners) l();
	vi.mocked(authClient.useSession).mockImplementation((() =>
		useSyncExternalStore(
			(l) => {
				sessionListeners.add(l);
				return () => sessionListeners.delete(l);
			},
			() => sessionValue,
		)) as never);
}

/** Signed in, but the member lookup answers only when the test says so. */
function lateSignedInSession(): (v: unknown) => void {
	vi.mocked(authClient.useSession).mockReturnValue({
		data: { user: { id: "user-1" } },
		isPending: false,
		// biome-ignore lint/suspicious/noExplicitAny: partial hook return
	} as any);
	let answer: (v: unknown) => void = () => {};
	vi.mocked(getBallotSessionVoter).mockReturnValue(
		new Promise((r) => {
			answer = r;
		}) as never,
	);
	localStorage.clear();
	return (v) => answer(v);
}

function signedOutAs(picked: boolean) {
	vi.mocked(authClient.useSession).mockReturnValue({
		data: null,
		isPending: false,
		// biome-ignore lint/suspicious/noExplicitAny: partial hook return
	} as any);
	localStorage.clear();
	if (picked) {
		localStorage.setItem(
			memberKey("downtown"),
			JSON.stringify({ id: MEMBER_ID, name: "Ada Lovelace" }),
		);
	}
}

function signedIn() {
	vi.mocked(authClient.useSession).mockReturnValue({
		data: { user: { id: "user-1" } },
		isPending: false,
		// biome-ignore lint/suspicious/noExplicitAny: partial hook return
	} as any);
	vi.mocked(getBallotSessionVoter).mockResolvedValue({
		id: MEMBER_ID,
		name: "Ada Lovelace",
		// biome-ignore lint/suspicious/noExplicitAny: partial voter is enough
	} as any);
	localStorage.clear();
}

describe("rsvp page", () => {
	beforeEach(() => {
		vi.mocked(setPlannedAttendance).mockResolvedValue({
			released: 0,
			changed: true,
			confirmedRoles: [],
			// biome-ignore lint/suspicious/noExplicitAny: partial write result
		} as any);
	});
	afterEach(() => {
		cleanup();
		localStorage.clear();
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	it("signed out, nobody picked: asks who you are and offers no answer yet", async () => {
		signedOutAs(false);
		await renderPage();
		expect(await screen.findByText("Who are you?")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /coming/i })).toBeNull();
	});

	it("signed out, a pick and I'm coming: writes `coming` for that member, asserted", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(view());
		await renderPage();
		fireEvent.click(await screen.findByRole("button", { name: "I'm coming" }));
		await waitFor(() => expect(setPlannedAttendance).toHaveBeenCalledTimes(1));
		const { data } = vi.mocked(setPlannedAttendance).mock.calls[0][0] as {
			data: Record<string, unknown>;
		};
		expect(data).toMatchObject({
			memberId: MEMBER_ID,
			meetingId: MEETING_ID,
			status: "coming",
		});
		expect(data.releaseHeldRoles).toBeUndefined();
	});

	it("signed out and already answered: says so, offers sign-in, no buttons, no write", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming" }),
		);
		await renderPage();
		expect(await screen.findByText("You said Coming.")).toBeTruthy();
		expect(screen.getByText("Sign in to change it")).toBeTruthy();
		// protects=DESIGN.md text-link treatment (44px below sm, hover underline, leading icon); fails_when=the link goes back to a permanent underline or loses min-h-11/sm:min-h-0/icon; no_claim=rendered geometry
		const changeLink = screen.getByText("Sign in to change it").closest("a");
		expect(changeLink?.className).toContain("min-h-11");
		expect(changeLink?.className).toContain("sm:min-h-0");
		expect(changeLink?.className).toContain("hover:underline");
		expect(changeLink?.className).not.toMatch(/(^|\s)underline(\s|$)/);
		expect(changeLink?.querySelector("svg")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Can't make it" })).toBeNull();
		expect(setPlannedAttendance).not.toHaveBeenCalled();
	});

	// protects=a picked, signed-out member who already answered gets the one-tap
	//   button with "Sign in to change it" as its lead, not a /signin link.
	// fails_when=the link stays for a picked member.
	// no_claim=the send (one-tap-sign-in.test.tsx); the server answer is mocked.
	it("signed out and already answered, picked: the one-tap button replaces the link", async () => {
		signedOutAs(true);
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValueOnce({
			kind: "ready",
			masked: "a•••@example.com",
		});
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming" }),
		);
		await renderPage();
		expect(
			await screen.findByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
		expect(screen.getByText("Sign in to change it").closest("a")).toBeNull();
	});

	// protects=the hand-off sign-in is the one-tap button, lead included, and
	//   still writes nothing.
	// fails_when=the /signin link stays, or the tap writes an answer.
	// no_claim=as above.
	it("signed out, holding a role, Can't make it, picked: the one-tap hand-off button", async () => {
		signedOutAs(true);
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
			kind: "ready",
			masked: "a•••@example.com",
		});
		try {
			vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
				view({ roles: [{ slotId: "s1", roleName: "Toastmaster" }] }),
			);
			await renderPage();
			fireEvent.click(
				await screen.findByRole("button", { name: "Can't make it" }),
			);
			expect(
				await screen.findByRole("button", { name: /Email a sign-in link to/ }),
			).toBeTruthy();
			expect(
				screen.getByText("Sign in to hand off Toastmaster").closest("a"),
			).toBeNull();
			expect(setPlannedAttendance).not.toHaveBeenCalled();
		} finally {
			vi.mocked(getPickedMemberSignInTarget).mockResolvedValue({
				kind: "ineligible",
			});
		}
	});

	// protects=a picked member sees the /signin link first, and never together
	//   with the one-tap control.
	// fails_when=a sampled state (after a childList mutation, for this one
	//   prompt) holds both, or no sampled state holds the link without the
	//   control.
	// no_claim=states no childList mutation leads to, the other prompts, or a
	//   real browser's paint timing.
	it("signed out, picked: the /signin fallback and the one-tap control are never both on the page", async () => {
		signedOutAs(true);
		vi.mocked(getPickedMemberSignInTarget).mockResolvedValueOnce({
			kind: "ready",
			masked: "a•••@example.com",
		});
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming" }),
		);
		let both = 0;
		let controlSeen = 0;
		let fallbackAlone = 0;
		// Looks in a later microtask: every observer callback has run by then, and
		// a browser can paint only after the microtasks drain.
		const look = () => {
			const control = document.body.textContent?.includes(
				"Email a sign-in link to",
			);
			const fallback = document.querySelector('a[href^="/signin"]');
			if (!control) {
				if (fallback) fallbackAlone++;
				return;
			}
			controlSeen++;
			if (fallback) both++;
		};
		const probe = new MutationObserver(() => queueMicrotask(look));
		probe.observe(document.body, { childList: true, subtree: true });
		try {
			await renderPage();
			await screen.findByRole("button", { name: /Email a sign-in link to/ });
			await waitFor(() =>
				expect(document.querySelector('a[href^="/signin"]')).toBeNull(),
			);
		} finally {
			probe.disconnect();
		}
		expect(fallbackAlone).toBeGreaterThan(0);
		expect(controlSeen).toBeGreaterThan(0);
		expect(both).toBe(0);
	});

	it("signed out, holding a role, Can't make it: writes NOTHING and offers the hand-off sign-in", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ roles: [{ slotId: "s1", roleName: "Toastmaster" }] }),
		);
		await renderPage();
		fireEvent.click(
			await screen.findByRole("button", { name: "Can't make it" }),
		);
		const link = await screen.findByText("Sign in to hand off Toastmaster");
		// protects=the hand-off link goes to sign-in and returns to the meeting page; fails_when=its target is the meeting page itself or the redirect is not promoMeetingPath; no_claim=sign-in itself or the hand-off on the meeting page
		const href = link.closest("a")?.getAttribute("href") ?? "";
		const url = new URL(href, "http://localhost");
		expect(url.pathname).toBe("/signin");
		expect(url.searchParams.get("redirect")).toBe(
			promoMeetingPath("downtown", "2026-01-01"),
		);
		const cls = link.closest("a")?.className ?? "";
		expect(cls).toContain("min-h-11");
		expect(cls).toContain("sm:min-h-0");
		expect(cls).toContain("hover:underline");
		expect(cls).not.toMatch(/(^|\s)underline(\s|$)/);
		expect(link.closest("a")?.querySelector("svg")).toBeTruthy();
		expect(setPlannedAttendance).not.toHaveBeenCalled();
	});

	it("signed out with no role, Can't make it: records the answer without a release", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(view());
		await renderPage();
		fireEvent.click(
			await screen.findByRole("button", { name: "Can't make it" }),
		);
		await waitFor(() => expect(setPlannedAttendance).toHaveBeenCalledTimes(1));
		const { data } = vi.mocked(setPlannedAttendance).mock.calls[0][0] as {
			data: Record<string, unknown>;
		};
		expect(data.status).toBe("not_coming");
		expect(data.releaseHeldRoles).toBeUndefined();
	});

	it("signed in, holding two roles, Can't make it: releases and offers cover for both", async () => {
		signedIn();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({
				planStatus: "coming",
				roles: [
					{ slotId: "s1", roleName: "Toastmaster" },
					{ slotId: "s2", roleName: "Timer" },
				],
			}),
		);
		vi.mocked(setPlannedAttendance).mockResolvedValue({
			released: 2,
			changed: true,
			confirmedRoles: [],
			// biome-ignore lint/suspicious/noExplicitAny: partial write result
		} as any);
		await renderPage();
		fireEvent.click(
			await screen.findByRole("button", { name: "Can't make it" }),
		);
		await waitFor(() => expect(setPlannedAttendance).toHaveBeenCalledTimes(1));
		const { data } = vi.mocked(setPlannedAttendance).mock.calls[0][0] as {
			data: Record<string, unknown>;
		};
		expect(data).toMatchObject({
			status: "not_coming",
			releaseHeldRoles: true,
		});
		const sheet = await screen.findByTestId("cover-sheet");
		await waitFor(() => expect(sheet.textContent).toBe("Toastmaster,Timer"));
		expect(sheet.getAttribute("data-mode")).toBe("released");
	});
	it("a late session success does not replace a name picked in this view", async () => {
		const answer = lateSignedInSession();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: null }),
		);
		await renderPage();
		fireEvent.click(
			await screen.findByText("pick-name-form", {}, { timeout: 4500 }),
		);
		expect(await screen.findByText(/^Not .*\?$/)).toBeTruthy();

		answer({
			id: "99999999-9999-4999-8999-999999999999",
			name: "Sally Session",
		});
		await new Promise((r) => setTimeout(r, 50));

		// Signed-out chrome ("Not …?") is still there: the identity was not swapped.
		expect(screen.getByText(/^Not .*\?$/)).toBeTruthy();
		const memberIds = vi
			.mocked(getPublicPersonalMeetingView)
			.mock.calls.map(
				(c) => (c[0] as { data: { memberId: string } }).data.memberId,
			);
		expect(new Set(memberIds)).toEqual(new Set(["pick-id"]));
	}, 10000);
	it("a late session success replaces a name stored by an earlier visit (#1457)", async () => {
		const answer = lateSignedInSession();
		localStorage.setItem(
			memberKey("downtown"),
			JSON.stringify({ id: "stored-id", name: "Pat Stored" }),
		);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: null }),
		);
		await renderPage();
		// The timeout fired first: the stored pick is what shows.
		await screen.findByText(/^Not .*\?$/, {}, { timeout: 4500 });

		answer({ id: MEMBER_ID, name: "Ada Lovelace" });

		await waitFor(() => expect(screen.queryByText(/^Not .*\?$/)).toBeNull());
		const memberIds = vi
			.mocked(getPublicPersonalMeetingView)
			.mock.calls.map(
				(c) => (c[0] as { data: { memberId: string } }).data.memberId,
			);
		expect(memberIds.at(-1)).toBe(MEMBER_ID);
	}, 8000);
	it("a late session success does not undo a name cleared in this view", async () => {
		const answer = lateSignedInSession();
		localStorage.setItem(
			memberKey("downtown"),
			JSON.stringify({ id: "stored-id", name: "Pat Stored" }),
		);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: null }),
		);
		await renderPage();
		fireEvent.click(
			await screen.findByText(/^Not .*\?$/, {}, { timeout: 4500 }),
		);
		await screen.findByText("pick-name-form");

		answer({ id: MEMBER_ID, name: "Ada Lovelace" });
		await new Promise((r) => setTimeout(r, 50));

		expect(screen.getByText("pick-name-form")).toBeTruthy();
	}, 8000);
	it("a late session success does not unmount the guest form (#1457)", async () => {
		const answer = lateSignedInSession();
		await renderPage();
		fireEvent.click(
			await screen.findByRole(
				"button",
				{ name: "I'm a guest" },
				{ timeout: 4500 },
			),
		);
		const first = await screen.findByLabelText("First name");
		fireEvent.change(first, { target: { value: "Dana" } });

		answer({ id: MEMBER_ID, name: "Ada Lovelace" });
		await new Promise((r) => setTimeout(r, 50));

		expect(
			(screen.getByLabelText("First name") as HTMLInputElement).value,
		).toBe("Dana");
	}, 8000);
	it("an errored session lookup followed by a success still signs in (#1457)", async () => {
		setSession({ data: null, isPending: false });
		vi.mocked(getBallotSessionVoter).mockResolvedValue({
			id: MEMBER_ID,
			name: "Ada Lovelace",
			// biome-ignore lint/suspicious/noExplicitAny: partial voter is enough
		} as any);
		localStorage.clear();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: null }),
		);
		await renderPage();
		// Signed out at once (get-session errored): the name pick shows.
		await screen.findByText("pick-name-form");

		setSession({ data: { user: { id: "user-1" } }, isPending: false });

		expect(
			await screen.findByRole("button", { name: "I'm coming" }),
		).toBeTruthy();
		expect(screen.queryByText("pick-name-form")).toBeNull();
	});
	it("a session answer after the timeout still signs in a member who picked nobody (#1457)", async () => {
		vi.mocked(authClient.useSession).mockReturnValue({
			data: { user: { id: "user-1" } },
			isPending: false,
			// biome-ignore lint/suspicious/noExplicitAny: partial hook return
		} as any);
		let answer: (v: unknown) => void = () => {};
		vi.mocked(getBallotSessionVoter).mockReturnValue(
			new Promise((r) => {
				answer = r;
			}) as never,
		);
		localStorage.clear();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: null }),
		);
		await renderPage();
		// The timeout fired first: the signed-out name pick shows.
		await screen.findByText("pick-name-form", {}, { timeout: 4500 });

		answer({ id: MEMBER_ID, name: "Ada Lovelace" });

		expect(
			await screen.findByRole("button", { name: "I'm coming" }),
		).toBeTruthy();
		expect(screen.queryByText("pick-name-form")).toBeNull();
	}, 8000);
});

describe("guest RSVP (#1444)", () => {
	const CONFIRMATION = {
		rsvpId: "44444444-4444-4444-8444-444444444444",
		clubName: "Downtown Toastmasters",
		scheduledAt: SOON,
		timeZone: "UTC",
		location: "12 Main St",
		address: "12 Main St" as string | null,
		venueName: null as string | null,
		joinUrl: null as string | null,
		toastmasterFirstName: null as string | null,
	};

	async function startGuest() {
		signedOutAs(false);
		await renderPage();
		fireEvent.click(await screen.findByRole("button", { name: "I'm a guest" }));
		return screen.findByLabelText("First name");
	}

	async function submitFirstName(name = "Dana") {
		fireEvent.change(await startGuest(), { target: { value: name } });
		fireEvent.click(screen.getByRole("button", { name: "I'm coming" }));
	}

	beforeEach(() => {
		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: { ...CONFIRMATION },
			// biome-ignore lint/suspicious/noExplicitAny: confirmation dates
		} as any);
	});
	afterEach(() => {
		cleanup();
		localStorage.clear();
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	/*
	 * protects: AC1, a guest with a first name only is submitted and sees the
	 *   confirmation; no contact is sent, the honeypot is empty, fillMs is a number.
	 * fails_when: the page demands a contact, sends the honeypot filled, or drops
	 *   fillMs (the server reads a missing one as a bot).
	 */
	it("first name only: submits that and shows 'See you <Weekday>, <Name>!'", async () => {
		await submitFirstName("Dana");
		const weekday = new Intl.DateTimeFormat("en-US", {
			weekday: "long",
			timeZone: "UTC",
		}).format(new Date(SOON));
		expect(await screen.findByText(`See you ${weekday}, Dana!`)).toBeTruthy();
		const { data } = vi.mocked(submitGuestRsvp).mock.calls[0][0] as {
			data: Record<string, unknown>;
		};
		expect(data).toMatchObject({
			clubId: CLUB_ID,
			meetingId: MEETING_ID,
			firstName: "Dana",
			email: "",
			phone: "",
			website: "",
		});
		expect(typeof data.fillMs).toBe("number");
		expect(data.clientKey).toMatch(/^[0-9a-f-]{36}$/);
	});

	// protects=an email-looking contact goes to `email`, anything else to `phone`.
	// fails_when=both are sent in one field, or a phone is sent as an email.
	it("routes the optional contact to email or phone by its shape", async () => {
		fireEvent.change(await startGuest(), { target: { value: "Dana" } });
		fireEvent.change(screen.getByLabelText(/Email or phone/), {
			target: { value: "dana@example.test" },
		});
		fireEvent.click(screen.getByRole("button", { name: "I'm coming" }));
		await screen.findByText(/^See you/);
		expect(vi.mocked(submitGuestRsvp).mock.calls[0][0]).toMatchObject({
			data: { email: "dana@example.test", phone: "" },
		});
	});

	// protects=a non-empty phone value reaches the `phone` field, trimmed, and
	//   `email` stays blank.
	// fails_when=a phone is dropped, sent in `email`, or sent untrimmed.
	it("sends a phone-shaped contact as phone", async () => {
		fireEvent.change(await startGuest(), { target: { value: "Dana" } });
		fireEvent.change(screen.getByLabelText(/Email or phone/), {
			target: { value: "  555 010 1234 " },
		});
		fireEvent.click(screen.getByRole("button", { name: "I'm coming" }));
		await screen.findByText(/^See you/);
		expect(vi.mocked(submitGuestRsvp).mock.calls[0][0]).toMatchObject({
			data: { email: "", phone: "555 010 1234" },
		});
	});

	// protects=AC1/AC3 on the confirmation: an address-only venue's address is drawn
	// once (the label line) and the Directions link queries it;
	// fails_when=the address is drawn twice, or the link is not the maps search;
	// no_claim=a named venue (next test).
	it("shows an address-only venue once, with a Directions link", async () => {
		await submitFirstName();
		const link = await screen.findByRole("link", { name: /Directions/ });
		expect(link.getAttribute("href")).toBe(
			"https://www.google.com/maps/search/?api=1&query=12%20Main%20St",
		);
		expect(screen.queryByTestId("venue-address")).toBeNull();
		expect(screen.getAllByText("12 Main St")).toHaveLength(1);
	});

	// protects=AC1/AC2 on the confirmation: label then address, the link queries the
	// address and never the room;
	// fails_when=the address line is missing, or the room reaches the query;
	// no_claim=the page before the answer (its own test).
	it("shows the label, the address and a Directions link without the room", async () => {
		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: {
				...CONFIRMATION,
				location: "Hall · Room 100",
				address: "9 Elm St",
				venueName: "Hall",
			},
			// biome-ignore lint/suspicious/noExplicitAny: confirmation dates
		} as any);
		await submitFirstName();
		const link = await screen.findByRole("link", { name: /Directions/ });
		expect(screen.getByText("Hall · Room 100")).toBeTruthy();
		expect(screen.getByTestId("venue-address").textContent).toBe("9 Elm St");
		expect(link.getAttribute("href")).toBe(
			"https://www.google.com/maps/search/?api=1&query=9%20Elm%20St",
		);
	});

	// protects=AC2: a migrated venue (name only) keeps its link, by name, no room;
	// fails_when=the fallback is the short label (room included) or there is no link.
	it("falls back to the venue name for Directions", async () => {
		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: {
				...CONFIRMATION,
				location: "Hall · Room 100",
				address: null,
				venueName: "Hall",
			},
			// biome-ignore lint/suspicious/noExplicitAny: confirmation dates
		} as any);
		await submitFirstName();
		const link = await screen.findByRole("link", { name: /Directions/ });
		expect(link.getAttribute("href")).toBe(
			"https://www.google.com/maps/search/?api=1&query=Hall",
		);
		expect(screen.queryByTestId("venue-address")).toBeNull();
	});

	// protects=AC1 on the page itself, before any answer: a signed-out reader sees
	// the label, the address and Directions;
	// fails_when=the loader's place never reaches the page.
	it("shows the place on the page before the answer", async () => {
		signedOutAs(false);
		await renderPage({
			location: "Hall · Room 100",
			address: "9 Elm St",
			venueName: "Hall",
		});
		const link = await screen.findByRole("link", { name: /Directions/ });
		expect(screen.getByText("Hall · Room 100")).toBeTruthy();
		expect(screen.getByTestId("venue-address").textContent).toBe("9 Elm St");
		expect(link.getAttribute("href")).toContain("query=9%20Elm%20St");
	});

	// protects=AC2 on the page: a URL location is text, never a map search.
	it("shows no map link when the location is a URL", async () => {
		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: {
				...CONFIRMATION,
				location: "https://zoom.us/j/1",
				address: null,
				venueName: "https://zoom.us/j/1",
			},
			// biome-ignore lint/suspicious/noExplicitAny: confirmation dates
		} as any);
		await submitFirstName();
		await screen.findByText(/^See you/);
		expect(screen.queryByRole("link", { name: /Directions/ })).toBeNull();
	});

	// protects=the video link appears exactly when the confirmation carries it
	// (hybrid included), and the Toastmaster line uses the D8 copy, only when filled.
	// fails_when=a link is shown without joinUrl, or the old copy returns.
	it("shows Join the video call and the Toastmaster line only when present", async () => {
		await submitFirstName();
		await screen.findByText(/^See you/);
		expect(screen.queryByText("Join the video call")).toBeNull();
		expect(screen.getByText("The club knows you're coming.")).toBeTruthy();
		cleanup();

		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: {
				...CONFIRMATION,
				joinUrl: "https://meet.example/abc",
				toastmasterFirstName: "Lena",
			},
			// biome-ignore lint/suspicious/noExplicitAny: confirmation dates
		} as any);
		await submitFirstName();
		const join = await screen.findByText("Join the video call");
		expect(join.closest("a")?.getAttribute("href")).toBe(
			"https://meet.example/abc",
		);
		expect(
			screen.getByText(
				"Lena is Toastmaster tonight. The club knows you're coming.",
			),
		).toBeTruthy();
	});

	// protects=a success-shaped bot answer (nothing written) is never shown as a
	// confirmation. fails_when=the page confirms an RSVP the server did not record.
	it("does not confirm when the server wrote nothing", async () => {
		vi.mocked(submitGuestRsvp).mockResolvedValue({
			ok: true,
			confirmation: null,
		});
		await submitFirstName();
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(screen.queryByText(/^See you/)).toBeNull();
	});

	// protects=a refusal's message reaches the guest. fails_when=it is swallowed.
	it("shows the server's refusal", async () => {
		vi.mocked(submitGuestRsvp).mockRejectedValue(
			new Error("This meeting isn't taking RSVPs."),
		);
		await submitFirstName();
		expect(
			await screen.findByText("This meeting isn't taking RSVPs."),
		).toBeTruthy();
	});

	// protects=a first name is required before anything is sent.
	it("sends nothing without a first name", async () => {
		await startGuest();
		fireEvent.click(screen.getByRole("button", { name: "I'm coming" }));
		expect(await screen.findByRole("alert")).toBeTruthy();
		expect(submitGuestRsvp).not.toHaveBeenCalled();
	});
});

describe("rsvp page: member confirms a held role (#1612)", () => {
	const claimed = (id: string, name: string) => ({
		slotId: id,
		roleName: name,
		status: "claimed" as const,
	});
	beforeEach(() => {
		vi.mocked(setPlannedAttendance).mockResolvedValue({
			released: 0,
			changed: true,
			confirmedRoles: [],
			// biome-ignore lint/suspicious/noExplicitAny: partial write result
		} as any);
		vi.mocked(confirmSlot).mockResolvedValue({} as never);
	});
	afterEach(() => {
		cleanup();
		localStorage.clear();
		vi.restoreAllMocks();
		vi.clearAllMocks();
	});

	// protects=the page names every held role with its status before any answer
	// and offers no Confirm yet; fails_when=the list is dropped, the status
	// words change, or Confirm shows for an unanswered member; no_claim=the
	// answered and locked states, pinned by the tests below.
	it("names every held role with its status when unanswered, no Confirm yet", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({
				roles: [
					claimed("s1", "Toastmaster"),
					{ slotId: "s2", roleName: "Timer", status: "confirmed" },
				],
			}),
		);
		await renderPage();
		expect(
			await screen.findByText("You're Toastmaster: not confirmed yet"),
		).toBeTruthy();
		expect(screen.getByText("You're Timer: confirmed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Confirm / })).toBeNull();
	});

	// protects=the signed-out locked page confirms the slot as the page's
	// member and never rewrites the answer; fails_when=memberId is dropped, the
	// button is hidden when locked, or the answer write is called; no_claim=the
	// server accepting a session-less holder confirm.
	it("signed out, locked, Coming + claimed: Confirm calls confirmSlot with memberId and leaves the answer alone", async () => {
		signedOutAs(true);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming", roles: [claimed("s1", "Toastmaster")] }),
		);
		await renderPage();
		fireEvent.click(
			await screen.findByRole("button", { name: "Confirm Toastmaster" }),
		);
		await waitFor(() => expect(confirmSlot).toHaveBeenCalledTimes(1));
		expect(confirmSlot).toHaveBeenCalledWith({
			data: { slotId: "s1", memberId: MEMBER_ID },
		});
		expect(setPlannedAttendance).not.toHaveBeenCalled();
		expect(screen.getByText("Sign in to change it")).toBeTruthy();
	});

	// protects=a tap confirms only its own slot, and the page then shows the
	// refetched truth; fails_when=the wrong slot is sent, both roles are
	// confirmed, or the refetch is dropped; no_claim=the server's confirm.
	it("with two claimed roles confirms only the tapped one and shows the result", async () => {
		signedIn();
		const mock = vi.mocked(getPublicPersonalMeetingView);
		mock.mockResolvedValue(
			view({
				planStatus: "coming",
				roles: [claimed("s1", "Toastmaster"), claimed("s2", "Timer")],
			}),
		);
		await renderPage();
		const button = await screen.findByRole("button", {
			name: "Confirm Timer",
		});
		mock.mockResolvedValue(
			view({
				planStatus: "coming",
				roles: [
					claimed("s1", "Toastmaster"),
					{ slotId: "s2", roleName: "Timer", status: "confirmed" },
				],
			}),
		);
		fireEvent.click(button);
		await waitFor(() => expect(confirmSlot).toHaveBeenCalledTimes(1));
		expect(vi.mocked(confirmSlot).mock.calls[0][0]).toEqual({
			data: { slotId: "s2", memberId: MEMBER_ID },
		});
		expect(await screen.findByText("You're Timer: confirmed")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Confirm Timer" })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Confirm Toastmaster" }),
		).toBeTruthy();
	});

	// protects=Confirm is never offered over the member's own decline;
	// fails_when=the answered === "coming" gate is dropped; no_claim=the card's
	// gate, which also offers it to an unanswered member.
	it("never offers Confirm over a not_coming answer", async () => {
		signedIn();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "not_coming", roles: [claimed("s1", "Toastmaster")] }),
		);
		await renderPage();
		expect(
			await screen.findByText("You're Toastmaster: not confirmed yet"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Confirm / })).toBeNull();
	});

	// protects=no Confirm and no role list once the meeting stopped taking
	// answers; fails_when=the controls mount on a completed or past meeting;
	// no_claim=the cancelled notice.
	it.each([
		["completed", { status: "completed" }],
		[
			"past",
			{ scheduledAt: new Date(Date.now() - 3 * 86_400_000).toISOString() },
		],
	])("no Confirm on a %s meeting", async (_label, meeting) => {
		signedIn();
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming", roles: [claimed("s1", "Toastmaster")] }),
		);
		await renderPage(meeting);
		expect(
			await screen.findByText(/This meeting has already happened/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Confirm / })).toBeNull();
	});

	// protects=two taps landing before React re-renders send one request (the
	// ref guard; `disabled` cannot help, the DOM is not yet disabled);
	// fails_when=the in-flight ref guard is removed; no_claim=`disabled`, pinned
	// by the next test.
	it("two taps in one tick send one confirmSlot", async () => {
		signedIn();
		let release: () => void = () => {};
		vi.mocked(confirmSlot).mockReturnValue(
			new Promise((r) => {
				release = () => r({} as never);
			}) as never,
		);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ planStatus: "coming", roles: [claimed("s1", "Toastmaster")] }),
		);
		await renderPage();
		const btn = await screen.findByRole("button", {
			name: "Confirm Toastmaster",
		});
		await act(async () => {
			fireEvent.click(btn);
			fireEvent.click(btn);
		});
		release();
		await waitFor(() => expect(confirmSlot).toHaveBeenCalledTimes(1));
	});

	// protects=every Confirm is disabled while one is in flight; fails_when=
	// `disabled` is dropped from the button; no_claim=the ref guard, pinned by
	// the previous test.
	it("disables every Confirm while one is in flight", async () => {
		signedIn();
		let release: () => void = () => {};
		vi.mocked(confirmSlot).mockReturnValue(
			new Promise((r) => {
				release = () => r({} as never);
			}) as never,
		);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({
				planStatus: "coming",
				roles: [claimed("s1", "Toastmaster"), claimed("s2", "Timer")],
			}),
		);
		await renderPage();
		const first = await screen.findByRole("button", {
			name: "Confirm Toastmaster",
		});
		const second = screen.getByRole("button", { name: "Confirm Timer" });
		fireEvent.click(first);
		await waitFor(() =>
			expect((first as HTMLButtonElement).disabled).toBe(true),
		);
		expect((second as HTMLButtonElement).disabled).toBe(true);
		release();
		await waitFor(() =>
			expect((second as HTMLButtonElement).disabled).toBe(false),
		);
	});

	// protects=a stale-slot error shows the write error and refetches so the
	// button goes; fails_when=the catch swallows the error or the refetch is
	// dropped; no_claim=which message the server sends.
	it("a stale-slot error shows the error and refetches the view", async () => {
		signedIn();
		const { toast } = await import("sonner");
		const errorToast = vi.spyOn(toast, "error");
		vi.mocked(confirmSlot).mockRejectedValue(new Error("Role not claimed."));
		const mock = vi.mocked(getPublicPersonalMeetingView);
		mock.mockResolvedValue(
			view({ planStatus: "coming", roles: [claimed("s1", "Toastmaster")] }),
		);
		await renderPage();
		const button = await screen.findByRole("button", {
			name: "Confirm Toastmaster",
		});
		// Nothing else fetches from here on, so any new call is the deliberate one.
		const before = mock.mock.calls.length;
		mock.mockResolvedValue(view({ planStatus: "coming", roles: [] }));
		fireEvent.click(button);
		await waitFor(() => expect(errorToast).toHaveBeenCalled());
		await waitFor(() => expect(mock.mock.calls.length).toBeGreaterThan(before));
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: /^Confirm / })).toBeNull(),
		);
	});

	// protects=I'm coming names the roles it confirmed, in the shared sentence;
	// fails_when=the toast ignores confirmedRoles or uses other copy; no_claim=
	// the server confirming the roles (setPlannedAttendance is stubbed).
	it("I'm coming names the confirmed roles in the toast", async () => {
		signedIn();
		const { toast } = await import("sonner");
		const spy = vi.spyOn(toast, "success");
		vi.mocked(setPlannedAttendance).mockResolvedValue({
			released: 0,
			changed: true,
			confirmedRoles: ["Toastmaster", "Timer"],
			// biome-ignore lint/suspicious/noExplicitAny: partial write result
		} as any);
		vi.mocked(getPublicPersonalMeetingView).mockResolvedValue(
			view({ roles: [claimed("s1", "Toastmaster"), claimed("s2", "Timer")] }),
		);
		await renderPage();
		fireEvent.click(await screen.findByRole("button", { name: "I'm coming" }));
		await waitFor(() =>
			expect(spy).toHaveBeenCalledWith(
				"Great, you're confirmed as Toastmaster and Timer. See you there.",
			),
		);
	});
});
