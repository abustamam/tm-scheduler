// @vitest-environment jsdom
//
// Where typing the code on `/signin` lands (#1861), and that the "Save this to
// your account" card asks for the claim landing. The server function, the auth
// client and the navigation seam are mocked at the module edge: this proves the
// target `/signin` hands the code field, not that Better Auth signs anyone in.
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/lib/auth-client", () => ({
	authClient: {
		signIn: { emailOtp: vi.fn() },
		useSession: () => ({ data: null, isPending: false }),
	},
}));
vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));
// The club home route imports server modules that open the database client.
vi.mock("#/db", () => ({ db: {} }));
vi.mock("#/server/sign-in-request", () => ({ requestSignIn: vi.fn() }));

import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";
import { magicLinkCallbackURL } from "#/lib/magic-link-callback";
import { oauthAuthorizeContinuation } from "#/lib/oauth-continuation";
import { ClaimAccountCard } from "#/routes/club.$clubId.index";
import { Route } from "#/routes/signin";
import { requestSignIn } from "#/server/sign-in-request";

const emailOtp = vi.mocked(authClient.signIn.emailOtp);
const assign = vi.mocked(assignLocation);
const request = vi.mocked(requestSignIn);

async function mountSignIn(search: string) {
	window.history.replaceState({}, "", `/signin${search}`);
	const root = createRootRoute();
	const signin = createRoute({
		getParentRoute: () => root,
		path: "/signin",
		validateSearch: Route.options.validateSearch,
		component: Route.options.component,
	});
	const router = createRouter({
		routeTree: root.addChildren([signin]),
		history: createMemoryHistory({ initialEntries: [`/signin${search}`] }),
	});
	render(<RouterProvider router={router} />);
	await act(async () => {
		await router.load();
	});
}

async function signInWithCode() {
	fireEvent.change(await screen.findByLabelText("Email"), {
		target: { value: "pat@example.com" },
	});
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Send sign-in email" }));
	});
	fireEvent.change(screen.getByLabelText(/6-digit code/), {
		target: { value: "493027" },
	});
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
	});
}

beforeEach(() => {
	request.mockReset();
	request.mockResolvedValue({ ok: true });
	emailOtp.mockReset();
	emailOtp.mockResolvedValue({ data: { token: "t" }, error: null } as never);
	assign.mockClear();
});
afterEach(() => cleanup());

describe("/signin: the code's landing", () => {
	// protects=the code lands on `search.redirect`, the same place the link's
	// callbackURL would; fails_when=the code sends everyone to a fixed page or
	// ignores `redirect`; no_claim=the safe-redirect rules (signin.test.ts).
	it("lands on search.redirect", async () => {
		await mountSignIn("?redirect=%2Fmeetings%2F42");
		await signInWithCode();
		expect(emailOtp).toHaveBeenCalledWith({
			email: "pat@example.com",
			otp: "493027",
		});
		expect(assign).toHaveBeenCalledWith("/meetings/42");
	});

	// protects=from /oauth2/authorize the code lands on the replayed authorize
	// request, byte-identical to the continuation built from the signed query
	// /signin received (`%26`, `%2B` and all); fails_when=the replay is
	// re-serialised, keeps the signature, or is replaced by a default page;
	// no_claim=the provider accepts the replay (oauth-consent.integration.test.ts
	// and sign-in-request.integration.test.ts).
	it("lands on the replayed authorize request under a signed OAuth query", async () => {
		const search =
			"?client_id=app1&sig=a%2Bb&exp=1&state=s%26t&redirect_uri=https%3A%2F%2Fx.example%2Fcb";
		await mountSignIn(search);
		await signInWithCode();
		const expected = oauthAuthorizeContinuation(search);
		expect(expected).toBe(
			"/api/auth/oauth2/authorize?client_id=app1&state=s%26t&redirect_uri=https%3A%2F%2Fx.example%2Fcb",
		);
		expect(assign).toHaveBeenCalledWith(expected);
		// The same target went into the email request, escaped for the double decode.
		expect(request.mock.calls[0]?.[0]).toMatchObject({
			data: {
				surface: "signin",
				callbackURL: magicLinkCallbackURL(expected as string),
			},
		});
	});
});

describe("ClaimAccountCard", () => {
	async function sendFromCard() {
		render(<ClaimAccountCard member={{ id: "p-7", name: "Ada Lovelace" }} />);
		fireEvent.change(screen.getByLabelText("Your email"), {
			target: { value: "ada@example.com" },
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Email me a code" }));
		});
	}

	// protects=the card's email request, and the code typed after it, both
	// target /claim?person=<id>, so a code lands where the link would; fails_when=
	// either target drifts from the other or from the claim path; no_claim=Better
	// Auth signs anyone in (the integration suite proves the claim target
	// round-trips).
	it("asks for, and lands on, /claim?person=<id>", async () => {
		await sendFromCard();
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0]?.[0]).toEqual({
			data: {
				email: "ada@example.com",
				callbackURL: "/claim?person=p-7",
				surface: "claim",
			},
		});
		fireEvent.change(screen.getByLabelText(/6-digit code/), {
			target: { value: "493027" },
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
		});
		expect(emailOtp).toHaveBeenCalledWith({
			email: "ada@example.com",
			otp: "493027",
		});
		expect(assign).toHaveBeenCalledWith("/claim?person=p-7");
	});

	// protects=a member whose code expired or who used its 3 attempts can ask for
	// a new email from the card's sent state (the code field's errors say so);
	// fails_when=the sent state has no resend control or it does not call
	// requestSignIn again with the same claim target; no_claim=a send cooldown
	// (the server's per-address limiter is its own test).
	it("offers to send the email again from the sent state", async () => {
		await sendFromCard();
		request.mockClear();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
		});
		expect(request).toHaveBeenCalledTimes(1);
		expect(request.mock.calls[0]?.[0]).toEqual({
			data: {
				email: "ada@example.com",
				callbackURL: "/claim?person=p-7",
				surface: "claim",
			},
		});
		expect(screen.getByText("Sent again.")).toBeTruthy();
	});

	// protects=a failed resend says so and leaves the code field in place;
	// fails_when=the failure is swallowed or the sent state is dropped.
	it("reports a failed resend and keeps the sent state", async () => {
		await sendFromCard();
		request.mockResolvedValueOnce({ ok: false, message: "Too many tries." });
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Send it again" }));
		});
		expect(screen.getByRole("alert").textContent).toBe("Too many tries.");
		expect(screen.getByLabelText(/6-digit code/)).toBeTruthy();
	});
});
