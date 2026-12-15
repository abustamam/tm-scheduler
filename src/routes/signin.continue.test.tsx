// @vitest-environment jsdom
//
// `/signin/continue` (#1861): the page the sign-in email links to. It must do
// nothing on load, and send its one button's click to Better Auth's verify URL
// with the same token and callbackURL the email carried. `#/lib/browser-location`
// is mocked at the seam the page navigates through, so what is asserted is
// WHERE it goes (and that it does not go anywhere by itself).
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

vi.mock("#/lib/browser-location", () => ({
	assignLocation: vi.fn(),
	replaceLocation: vi.fn(),
	reloadLocation: vi.fn(),
}));

import { assignLocation } from "#/lib/browser-location";
import { magicLinkCallbackURL } from "#/lib/magic-link-callback";
import { Route } from "#/routes/signin_.continue";
import { continueUrlFor } from "#/server/sign-in-request-logic";

const assign = vi.mocked(assignLocation);

async function mountContinue(search: string) {
	window.history.replaceState({}, "", `/signin/continue${search}`);
	const root = createRootRoute();
	const page = createRoute({
		getParentRoute: () => root,
		path: "/signin/continue",
		validateSearch: Route.options.validateSearch,
		component: Route.options.component,
	});
	const signin = createRoute({
		getParentRoute: () => root,
		path: "/signin",
		component: () => null,
	});
	const router = createRouter({
		routeTree: root.addChildren([page, signin]),
		history: createMemoryHistory({
			initialEntries: [`/signin/continue${search}`],
		}),
	});
	render(<RouterProvider router={router} />);
	await act(async () => {
		await router.load();
	});
}

/** The verify URL Better Auth mints (`magic-link/index.mjs`), then the email's
 *  continue URL built from it: the pair every test starts from. */
function mintedLink(callbackURL: string) {
	const verify = new URL("http://localhost:3000/api/auth/magic-link/verify");
	verify.searchParams.set("token", "Tok3nWithMixedCase");
	verify.searchParams.set("callbackURL", callbackURL);
	const emailed = new URL(continueUrlFor(verify.toString()));
	return {
		verifyPathAndQuery: `${verify.pathname}${verify.search}`,
		continueSearch: emailed.search,
		continuePath: emailed.pathname,
	};
}

beforeEach(() => assign.mockClear());
afterEach(() => cleanup());

describe("/signin/continue", () => {
	// protects=opening the page signs nobody in and goes nowhere, so a scanner or
	// preview that renders it spends no credential; fails_when=the page navigates
	// (or fetches the verify URL) on load; no_claim=a scanner that does not run
	// JavaScript: the page is then inert by construction, which this does not see.
	it("does nothing on load", async () => {
		const link = mintedLink(magicLinkCallbackURL("/officers"));
		expect(link.continuePath).toBe("/signin/continue");
		await mountContinue(link.continueSearch);
		expect(
			screen.getByRole("button", { name: "Continue to GavelUp" }),
		).toBeTruthy();
		expect(assign).not.toHaveBeenCalled();
	});

	// protects=the button goes to the SAME verify URL the email's token and
	// callbackURL name, byte for byte, including an OAuth replay with escaped
	// `%` (Better Auth decodes it twice); fails_when=the target is re-encoded,
	// loses a parameter, or names another path; no_claim=Better Auth accepts the
	// URL (the integration suite follows it through the real handler).
	it("sends the click to the verify URL with the email's own parameters", async () => {
		const replay =
			"/api/auth/oauth2/authorize?client_id=app1&state=s%26t&redirect_uri=https%3A%2F%2Fx.example%2Fcb&scope=a+b";
		const link = mintedLink(magicLinkCallbackURL(replay));
		await mountContinue(link.continueSearch);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Continue to GavelUp" }),
			);
		});
		expect(assign).toHaveBeenCalledTimes(1);
		expect(assign).toHaveBeenCalledWith(link.verifyPathAndQuery);
	});

	// protects=a link with no token says so instead of navigating to a verify URL
	// that can only fail; fails_when=it navigates anyway or shows nothing;
	// no_claim=how the member recovers (the "new sign-in email" button is a plain
	// link to /signin).
	it("says the link is incomplete when there is no token", async () => {
		await mountContinue("?callbackURL=%2F");
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Continue to GavelUp" }),
			);
		});
		expect(assign).not.toHaveBeenCalled();
		expect(screen.getByRole("alert").textContent).toContain("incomplete");
	});
});

describe("/signin/continue response headers", () => {
	// protects=the page that holds a session-minting token in its URL is not
	// framed, does not leak the URL as a Referer, and is not cached;
	// fails_when=any of the four headers is dropped or loosened; no_claim=the
	// headers reach the wire (Start serves `headers()` for the route; the
	// consent page's test pins the same pattern).
	it("is served unframed, with no referrer and no cache", () => {
		const headers = (Route.options.headers as () => Record<string, string>)();
		expect(headers["Content-Security-Policy"]).toBe("frame-ancestors 'none'");
		expect(headers["X-Frame-Options"]).toBe("DENY");
		expect(headers["Referrer-Policy"]).toBe("no-referrer");
		expect(headers["Cache-Control"]).toBe("no-store");
	});
});
