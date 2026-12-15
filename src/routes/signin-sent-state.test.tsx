// @vitest-environment jsdom
//
// The "Check your email" state of `/signin` (#1781): resend, change the
// address, the spam hint. `#/server/sign-in-request` (#1861) is mocked at the
// module edge, so it stands in for the server: no test here proves an email is
// delivered. `#/lib/auth-client` is mocked too, only because the code field
// the sent state shows imports it.
import { resolve } from "node:path";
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
	authClient: { signIn: { emailOtp: vi.fn() } },
}));
vi.mock("#/server/sign-in-request", () => ({ requestSignIn: vi.fn() }));

import { SIGN_IN_EXPIRY_SECONDS } from "#/lib/magic-link-email";
import { Route } from "#/routes/signin";
import { requestSignIn } from "#/server/sign-in-request";
import { readSource } from "#/test/guard-source";

// The server function takes `{ data }`; the tests below read it through
// `sent(i)` where they used to read the magic-link call's own argument.
const magicLink = vi.mocked(requestSignIn);
type Result = Awaited<ReturnType<typeof requestSignIn>>;
const ok: Result = { ok: true };
const fail = (message: string): Result => ({ ok: false, message });
type SignInArgs = {
	data: { email: string; callbackURL: string; surface: string };
};
const sent = (i: number) =>
	(magicLink.mock.calls[i][0] as unknown as SignInArgs).data;

async function mountSignIn(search = "") {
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

async function submitEmail(address = "pat@example.com") {
	const input = await screen.findByLabelText("Email");
	// Fake timers only from here: the router's load and findBy* need real ones.
	vi.useFakeTimers();
	fireEvent.change(input, { target: { value: address } });
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Send sign-in email" }));
	});
}

const resendButton = () => screen.getByRole("button", { name: /^Send/ });

beforeEach(() => {
	magicLink.mockReset();
	magicLink.mockResolvedValue(ok);
});
afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

describe("/signin sent state", () => {
	// protects=the member is told the code and link's real lifetime and where to
	// look; fails_when=the sentence is dropped, or the 15 is typed rather than
	// read from SIGN_IN_EXPIRY_SECONDS (source guard below); no_claim=the email
	// is delivered.
	it("states the lifetime from the constant, with a spam hint", async () => {
		const source = readSource(resolve(__dirname, "signin.tsx"));
		expect(source).toContain("SIGN_IN_EXPIRY_SECONDS / 60");
		await mountSignIn();
		await submitEmail();
		expect(SIGN_IN_EXPIRY_SECONDS / 60).toBe(15);
		expect(
			screen.getByText(
				`The code and link work for ${SIGN_IN_EXPIRY_SECONDS / 60} minutes. Not there? Check your spam folder.`,
			),
		).toBeTruthy();
	});

	// protects=the resend button cannot be hammered inside the courtesy delay;
	// fails_when=it starts enabled, the delay is not 30 s, or it never re-enables;
	// no_claim=the server's 5-per-minute limiter (not exercised here).
	it("disables resend for 30 s after the first send, then enables it", async () => {
		await mountSignIn();
		await submitEmail();
		expect(resendButton().textContent).toBe("Send again in 30s");
		// DESIGN.md Typography: a ticking number does not jitter the layout.
		expect(resendButton().className).toContain("tabular-nums");
		expect((resendButton() as HTMLButtonElement).disabled).toBe(true);
		await act(async () => {
			await vi.advanceTimersByTimeAsync(1000);
		});
		expect(resendButton().textContent).toBe("Send again in 29s");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(29_000);
		});
		expect(resendButton().textContent).toBe("Send it again");
		expect((resendButton() as HTMLButtonElement).disabled).toBe(false);
	});

	// protects=a resend goes to the same address and callback as the first send,
	// confirms itself, and restarts the delay; fails_when=the second call differs
	// in email or callbackURL, "Sent again." is missing, or the button stays
	// enabled; no_claim=a second email arrives.
	it("resends the same request, confirms, and re-arms the delay", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(magicLink).toHaveBeenCalledTimes(2);
		expect(sent(1)).toEqual(sent(0));
		expect(sent(1).email).toBe("pat@example.com");
		expect(screen.getByRole("status").textContent).toBe("Sent again.");
		expect(resendButton().textContent).toBe("Send again in 30s");
		expect((resendButton() as HTMLButtonElement).disabled).toBe(true);
	});

	// protects=a failed resend is shown and the member is not thrown back to the
	// form; fails_when=no role=alert, the heading disappears, or the form shows;
	// no_claim=the wording of any particular provider error.
	it("shows a resend error and stays in the sent state", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		magicLink.mockResolvedValueOnce(fail("Too many requests"));
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(screen.getByRole("alert").textContent).toBe("Too many requests");
		expect(screen.getByText("Check your email")).toBeTruthy();
		expect(screen.queryByLabelText("Email")).toBeNull();
		expect(screen.queryByRole("status")).toBeNull();
	});

	// protects=a typo can be fixed without reloading; fails_when=the input comes
	// back empty, the form does not show, or a stale error remains;
	// no_claim=focus handling.
	it("'Use a different email' returns to the form with the address kept", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		magicLink.mockResolvedValueOnce(fail("Too many requests"));
		await act(async () => {
			fireEvent.click(resendButton());
		});
		fireEvent.click(
			screen.getByRole("button", { name: "Use a different email" }),
		);
		const input = screen.getByLabelText("Email") as HTMLInputElement;
		expect(input.value).toBe("pat@example.com");
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText("Check your email")).toBeNull();
	});

	// protects=a resend from an OAuth prompt still resumes the flow: its
	// callbackURL equals the first send's and is the exact escaped authorize
	// replay (the signed query is not re-serialised);
	// fails_when=the resend recomputes the redirect differently or drops the
	// continuation; no_claim=the provider accepts the continuation (covered by
	// oauth-consent.integration.test.ts).
	it("resends with the first send's callbackURL under a signed OAuth query", async () => {
		await mountSignIn(
			"?client_id=app1&sig=a%2Bb&exp=1&state=s%26t&redirect_uri=https%3A%2F%2Fx.example%2Fcb",
		);
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		await act(async () => {
			fireEvent.click(resendButton());
		});
		const first = sent(0).callbackURL;
		// The authorize replay minus sig/exp, `%` doubled for Better Auth's
		// second decode (`s%26t` arrives as `s%2526t`).
		expect(first).toBe(
			"/api/auth/oauth2/authorize?client_id=app1&state=s%2526t&redirect_uri=https%253A%252F%252Fx.example%252Fcb",
		);
		expect(sent(1).callbackURL).toBe(first);
	});

	// protects=a response that lands after the member went back to the form
	// cannot flip the page; fails_when=the late response shows "Sent again.", an
	// error, or hides the form; no_claim=the request is cancelled (it is only
	// ignored).
	it("ignores a resend that settles after 'Use a different email'", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		let settle: (r: Result) => void = () => {};
		magicLink.mockReturnValueOnce(new Promise<Result>((r) => (settle = r)));
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(resendButton().textContent).toBe("Sending…");
		fireEvent.click(
			screen.getByRole("button", { name: "Use a different email" }),
		);
		await act(async () => {
			settle(ok);
		});
		expect(screen.getByLabelText("Email")).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText("Sent again.")).toBeNull();
		expect(screen.queryByText("Check your email")).toBeNull();
		// Nothing leaked into the next sent state either.
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Send sign-in email" }),
			);
		});
		expect(screen.getByText("Check your email")).toBeTruthy();
		expect(screen.queryByText("Sent again.")).toBeNull();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	// protects=a stale resend error or note cannot follow the member into the
	// next sent state, and the delay re-arms; fails_when=any of onChangeEmail's
	// three resets (error, note, resending) is dropped; no_claim=focus handling.
	it("a resubmit after 'Use a different email' starts clean", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		// A resend left in flight carries `resending` across the reset.
		magicLink.mockReturnValueOnce(new Promise<Result>(() => {}));
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(resendButton().textContent).toBe("Sending…");
		fireEvent.click(
			screen.getByRole("button", { name: "Use a different email" }),
		);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Send sign-in email" }),
			);
		});
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByText("Sent again.")).toBeNull();
		expect(resendButton().textContent).toBe("Send again in 30s");
	});

	// Same reset, with the other two states left behind: a shown error, then a
	// shown note.
	it.each([
		["a resend error", () => magicLink.mockResolvedValueOnce(fail("Boom"))],
		["a resend note", () => magicLink.mockResolvedValueOnce(ok)],
	])("a resubmit after 'Use a different email' drops %s", async (_l, arm) => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		arm();
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(
			screen.queryByRole("alert") ?? screen.queryByRole("status"),
		).not.toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "Use a different email" }),
		);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Send sign-in email" }),
			);
		});
		expect(screen.queryByRole("alert")).toBeNull();
		expect(screen.queryByRole("status")).toBeNull();
		expect(resendButton().textContent).toBe("Send again in 30s");
	});

	// protects=a network failure (fetch throws, the auth client does not catch
	// it) on a resend shows the generic error and frees the button;
	// fails_when=the throw escapes, the button stays "Sending…", or no alert;
	// no_claim=the wording of a provider's own error.
	it("a resend that rejects shows the generic error and re-arms the delay", async () => {
		await mountSignIn();
		await submitEmail();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		magicLink.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		await act(async () => {
			fireEvent.click(resendButton());
		});
		expect(screen.getByRole("alert").textContent).toBe(
			"Something went wrong. Please try again.",
		);
		expect(resendButton().textContent).toBe("Send again in 30s");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(30_000);
		});
		expect(resendButton().textContent).toBe("Send it again");
		expect((resendButton() as HTMLButtonElement).disabled).toBe(false);
	});

	// protects=the same for the first submit: the form comes back usable;
	// fails_when=the button stays "Sending…" or no alert shows.
	it("a first submit that rejects shows the generic error and the form", async () => {
		magicLink.mockRejectedValueOnce(new TypeError("Failed to fetch"));
		await mountSignIn();
		await submitEmail();
		expect(screen.getByRole("alert").textContent).toBe(
			"Something went wrong. Please try again.",
		);
		const button = screen.getByRole("button", {
			name: "Send sign-in email",
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(false);
	});
});
