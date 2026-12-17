// @vitest-environment jsdom
//
// The one-tap sign-in control (#1862). The server functions and Better Auth's
// session hook are mocked at the module edge: what is asserted is what the
// control SHOWS for each answer and what it SENDS; who may be mailed is
// `picked-member-sign-in.integration.test.ts`'s.
import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import {
	CHECK_YOUR_EMAIL,
	LINK_PENDING,
	OneTapSignIn,
	SignInSheetHost,
} from "#/components/club/one-tap-sign-in";
import { showWriteError } from "#/components/write-error-toast";
import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";
import {
	getPickedMemberSignInTarget,
	sendPickedMemberSignIn,
} from "#/server/picked-member-sign-in";
import { requestSignIn } from "#/server/sign-in-request";

const useSession = vi.mocked(authClient.useSession);
const getTarget = vi.mocked(getPickedMemberSignInTarget);
const sendRoster = vi.mocked(sendPickedMemberSignIn);
const sendTyped = vi.mocked(requestSignIn);
const assign = vi.mocked(assignLocation);

const session = (user: object | null, isPending = false) =>
	({ data: user ? { user } : null, isPending }) as unknown as ReturnType<
		typeof authClient.useSession
	>;

const props = {
	clubId: "club-1",
	memberId: "member-1",
	returnTo: "/club/c/meeting/m/me",
};

async function mount(ui: React.ReactElement) {
	await act(async () => {
		render(ui);
	});
}

beforeEach(() => {
	useSession.mockReturnValue(session(null));
	getTarget.mockResolvedValue({ kind: "ready", masked: "a•••@example.com" });
	sendRoster.mockResolvedValue({ kind: "sent", masked: "a•••@example.com" });
	sendTyped.mockResolvedValue({ ok: true });
	assign.mockClear();
	getTarget.mockClear();
	sendRoster.mockClear();
	sendTyped.mockClear();
});
afterEach(() => cleanup());

describe("OneTapSignIn renders nothing", () => {
	it("for a signed-in visitor, for no picked member, and for ineligible", async () => {
		// protects=the control never appears where it cannot help or would reveal a state
		// fails_when=it renders for a session, an absent pick, or an ineligible target
		// no_claim=says nothing about the server's eligibility rules
		useSession.mockReturnValue(session({ id: "u1" }));
		await mount(<OneTapSignIn {...props} variant="inline" />);
		expect(document.body.textContent).toBe("");
		expect(getTarget).not.toHaveBeenCalled();
		cleanup();

		useSession.mockReturnValue(session(null));
		await mount(<OneTapSignIn {...props} memberId={null} variant="inline" />);
		expect(document.body.textContent).toBe("");
		expect(getTarget).not.toHaveBeenCalled();
		cleanup();

		getTarget.mockResolvedValue({ kind: "ineligible" });
		await mount(<OneTapSignIn {...props} variant="card" lead="Lead." />);
		expect(getTarget).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toBe("");
	});
});

describe("OneTapSignIn survives the session store's refetches (#1863)", () => {
	// protects=a visibility refetch while signed out (Better Auth sets
	//   `isPending` true, then false) does not tear the control down: the sent
	//   confirmation stays, and the target is fetched once.
	// fails_when=`isPending` flipping back to true hides the control or fetches
	//   the target again; or a real sign-in no longer hides it.
	// no_claim=what Better Auth does between the two states; the mock only
	//   replays the settled / pending / settled sequence it was seen to produce.
	it("settled, pending, settled: the confirmation stays and the target is fetched once", async () => {
		const { rerender } = render(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {});
		fireEvent.click(
			await screen.findByRole("button", { name: /Email a sign-in link to/ }),
		);
		expect(await screen.findByText(CHECK_YOUR_EMAIL)).toBeTruthy();

		useSession.mockReturnValue(session(null, true));
		await act(async () =>
			rerender(<OneTapSignIn {...props} variant="inline" />),
		);
		expect(screen.getByText(CHECK_YOUR_EMAIL)).toBeTruthy();

		useSession.mockReturnValue(session(null));
		await act(async () =>
			rerender(<OneTapSignIn {...props} variant="inline" />),
		);
		expect(screen.getByText(CHECK_YOUR_EMAIL)).toBeTruthy();
		expect(getTarget).toHaveBeenCalledTimes(1);
	});

	it("a pending refetch does not clear the typed form", async () => {
		const { rerender } = render(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {});
		fireEvent.click(
			await screen.findByRole("button", { name: "Different email?" }),
		);
		const input = await screen.findByLabelText("Your email address");
		fireEvent.change(input, { target: { value: "me@example.com" } });
		useSession.mockReturnValue(session(null, true));
		await act(async () =>
			rerender(<OneTapSignIn {...props} variant="inline" />),
		);
		expect(
			(screen.getByLabelText("Your email address") as HTMLInputElement).value,
		).toBe("me@example.com");
	});

	it("becoming signed in still hides it", async () => {
		const { rerender } = render(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {});
		expect(
			await screen.findByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
		useSession.mockReturnValue(session({ id: "u1" }));
		await act(async () =>
			rerender(<OneTapSignIn {...props} variant="inline" />),
		);
		expect(document.body.textContent).toBe("");
	});
});

describe("OneTapSignIn: one filled primary per screen (#1863)", () => {
	// protects=DESIGN.md's single primary: the inline and card sends are
	//   outlined, the sheet's (a modal of its own) is the filled one.
	// fails_when=an inline send is filled, so it can sit beside a page's own
	//   filled button.
	// no_claim=pixel colour; this reads the variant's class.
	const FILLED = /(^|\s)bg-primary(\s|$)/;
	it.each([
		["inline", false],
		["card", false],
		["sheet", true],
	] as const)("%s: filled is %s", async (variant, filled) => {
		await mount(
			<OneTapSignIn {...props} variant={variant} onClose={() => {}} />,
		);
		const send = await screen.findByRole("button", {
			name: /Email a sign-in link to/,
		});
		expect(FILLED.test(send.className)).toBe(filled);
	});
});

describe("OneTapSignIn", () => {
	it("inline: offers the masked address, sends once, then says to check email with no code field", async () => {
		// protects=link-only: after a send the control shows the confirmation and nothing that signs in
		// fails_when=a code field appears, the full address shows, or the send is not made for this member
		// no_claim=the server functions are mocked
		await mount(<OneTapSignIn {...props} variant="inline" />);
		const button = screen.getByRole("button", {
			name: /Email a sign-in link to a•••@example\.com/,
		});
		await act(async () => {
			fireEvent.click(button);
		});
		expect(sendRoster).toHaveBeenCalledWith({
			data: {
				clubId: "club-1",
				memberId: "member-1",
				returnTo: "/club/c/meeting/m/me",
			},
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
		expect(screen.queryByLabelText(/6-digit code/)).toBeNull();
		expect(
			screen.queryByRole("button", { name: /Email a sign-in link/ }),
		).toBeNull();
	});

	it("cooldown reads as the same confirmation", async () => {
		// protects=a capped member is told to check email, not shown an error
		// fails_when=cooldown shows an error or a code field
		// no_claim=none beyond protects
		sendRoster.mockResolvedValue({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "recent",
		});
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
	});

	it("the daily cap is not told as 'check your email', and keeps Different email?", async () => {
		// protects=a member past the 5-per-24h cap, whose links have expired, is told no more can go out
		// fails_when=a multi-hour wait reads as the 2-minute 'check your email', or the escape hatch disappears
		// no_claim=the server's cap arithmetic is picked-member-sign-in-logic's
		sendRoster.mockResolvedValue({
			kind: "cooldown",
			retryAfterSeconds: 3 * 60 * 60,
			reason: "daily_cap",
		});
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		const text = screen.getByRole("status").textContent ?? "";
		expect(text).not.toBe(CHECK_YOUR_EMAIL);
		expect(text).toContain("most links we can send today");
		expect(text).toContain("about 3 hours");
		expect(
			screen.getByRole("button", { name: "Different email?" }),
		).toBeTruthy();
	});

	it("a daily cap with a short wait still shows the capped message, keyed on the reason and not the wait", async () => {
		// protects=a request in the window's last two minutes (wait <= 120s) is not told 'check your email'
		// fails_when=the control decides cap vs gap from the length of the wait
		// no_claim=the server's reason arithmetic is picked-member-sign-in-logic's
		sendRoster.mockResolvedValue({
			kind: "cooldown",
			retryAfterSeconds: 60,
			reason: "daily_cap",
		});
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		const text = screen.getByRole("status").textContent ?? "";
		expect(text).not.toBe(CHECK_YOUR_EMAIL);
		expect(text).toContain("most links we can send today");
		expect(text).toContain("about 1 minute");
		expect(
			screen.getByRole("button", { name: "Different email?" }),
		).toBeTruthy();
	});

	it("pending keeps the send button and Different email?, and does not claim the link went out", async () => {
		// protects=a request that lost a race with a still-sending mail is not told 'check your email' with no way to retry
		// fails_when=pending falls through to the sent phase, or hides the button
		// no_claim=the server's pending arithmetic is picked-member-sign-in-logic's
		sendRoster.mockResolvedValue({
			kind: "cooldown",
			retryAfterSeconds: 90,
			reason: "pending",
		});
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.queryByText(CHECK_YOUR_EMAIL)).toBeNull();
		expect(screen.getByRole("alert").textContent).toBe(LINK_PENDING);
		expect(
			screen.getByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Different email?" }),
		).toBeTruthy();
	});

	it("a recent send with a full window keeps 'check your email'", async () => {
		// protects=a link that just went out is still good, even when the window is also full
		// fails_when=a long wait with reason recent reads as the daily cap
		// no_claim=none beyond protects
		sendRoster.mockResolvedValue({
			kind: "cooldown",
			retryAfterSeconds: 3 * 60 * 60,
			reason: "recent",
		});
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
	});

	it("a new member starts clean: no sent state, typed text or dismissal carries over", async () => {
		// protects=state belongs to one member; swapping the member never shows the last one's result
		// fails_when=phase/typed/dismissed survive a memberId change
		// no_claim=the in-flight race is the next test
		const { rerender } = render(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {});
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
		await act(async () => {
			rerender(
				<OneTapSignIn {...props} memberId="member-2" variant="inline" />,
			);
		});
		expect(screen.queryByRole("status")).toBeNull();
		expect(
			screen.getByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
	});

	it("a send still in flight for the previous member cannot update the new one", async () => {
		// protects=a slow send for member A never marks member B as sent
		// fails_when=the old send's result lands in the new member's state
		// no_claim=none beyond protects
		let settle!: (v: { kind: "sent"; masked: string }) => void;
		sendRoster.mockReturnValueOnce(
			new Promise((r) => {
				settle = r;
			}),
		);
		const { rerender } = render(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {});
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		await act(async () => {
			rerender(
				<OneTapSignIn {...props} memberId="member-2" variant="inline" />,
			);
		});
		await act(async () => {
			settle({ kind: "sent", masked: "a•••@example.com" });
		});
		expect(screen.queryByRole("status")).toBeNull();
		expect(
			screen.getByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
	});

	it("a failed send shows an error and keeps the button", async () => {
		// protects=a failure is visible and retryable
		// fails_when=the failure is silent or the button disappears
		// no_claim=none beyond protects
		sendRoster.mockResolvedValue({ kind: "failed" });
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.getByRole("alert").textContent).toMatch(/Couldn't send/);
		expect(
			screen.getByRole("button", { name: /Email a sign-in link to/ }),
		).toBeTruthy();
	});

	it("no_email shows the type-your-email form, and sending it never calls the roster send", async () => {
		// protects=a member with no address on file can still sign in by typing one, with the same returnTo
		// fails_when=the form is missing, or it sends through the roster path, or drops returnTo
		// no_claim=requestSignIn is mocked
		getTarget.mockResolvedValue({ kind: "no_email" });
		await mount(<OneTapSignIn {...props} variant="inline" />);
		expect(
			screen.queryByRole("button", { name: /Email a sign-in link to/ }),
		).toBeNull();
		await act(async () => {
			fireEvent.change(screen.getByLabelText("Your email address"), {
				target: { value: "me@example.com" },
			});
		});
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: "Email me a sign-in link" }),
			);
		});
		expect(sendRoster).not.toHaveBeenCalled();
		expect(sendTyped).toHaveBeenCalledWith({
			data: {
				email: "me@example.com",
				callbackURL: "/club/c/meeting/m/me",
				surface: "one-tap",
			},
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
	});

	it("'Different email?' swaps the button for the form", async () => {
		// protects=a picked member can use another address
		// fails_when=the link does nothing
		// no_claim=none beyond protects
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Different email?" }));
		});
		expect(screen.getByLabelText("Your email address")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: /Email a sign-in link to/ }),
		).toBeNull();
	});

	it("card: shows the lead sentence and hides itself when dismissed", async () => {
		// protects=the proactive card can be dismissed for the visit
		// fails_when=Dismiss leaves the card up, or the lead is missing
		// no_claim=dismissal is component state; a reload brings the card back by design
		await mount(
			<OneTapSignIn
				{...props}
				variant="card"
				lead="Sign in to change answers."
			/>,
		);
		expect(screen.getByText("Sign in to change answers.")).toBeTruthy();
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		});
		expect(document.body.textContent).toBe("");
	});

	it("sheet: the description is true in each state", async () => {
		// protects=the sheet never says 'the address your club has for you' when it has none or we asked for another
		// fails_when=the description is a fixed sentence again
		// no_claim=the sent and capped descriptions are not asserted
		await mount(<OneTapSignIn {...props} variant="sheet" onClose={vi.fn()} />);
		expect(screen.getByRole("dialog").textContent).toContain(
			"the address your club has for you",
		);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Different email?" }));
		});
		expect(screen.getByRole("dialog").textContent).toContain(
			"Type the address",
		);
		expect(screen.getByRole("dialog").textContent).not.toContain(
			"the address your club has for you",
		);
		cleanup();
		getTarget.mockResolvedValue({ kind: "no_email" });
		await mount(<OneTapSignIn {...props} variant="sheet" onClose={vi.fn()} />);
		expect(screen.getByRole("dialog").textContent).toContain(
			"no email on file",
		);
	});

	it("sheet: a signed-in session falls back to /signin instead of a dead tap", async () => {
		// protects=a refusal for a visitor signed in to an account with no membership here still leads somewhere
		// fails_when=the sheet renders null for a session and never calls onUnavailable
		// no_claim=inline and card still render nothing for a signed-in visitor (first test)
		useSession.mockReturnValue(session({ id: "u1" }));
		const onUnavailable = vi.fn();
		await mount(
			<OneTapSignIn
				{...props}
				variant="sheet"
				onClose={vi.fn()}
				onUnavailable={onUnavailable}
			/>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(getTarget).not.toHaveBeenCalled();
	});

	it("sheet: no picked member falls back to /signin instead of rendering nothing", async () => {
		// protects=a refusal with no member to email still leads somewhere
		// fails_when=the sheet renders null for a missing member and never calls onUnavailable
		// no_claim=inline and card still render nothing for a missing member (first tests)
		useSession.mockReturnValue(session(null));
		const onUnavailable = vi.fn();
		await mount(
			<OneTapSignIn
				{...props}
				memberId={null}
				variant="sheet"
				onClose={vi.fn()}
				onUnavailable={onUnavailable}
			/>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(onUnavailable).toHaveBeenCalledTimes(1);
		expect(getTarget).not.toHaveBeenCalled();
	});

	it("sheet: renders as a dialog with the control inside, and falls back to /signin when there is nothing to offer", async () => {
		// protects=the toast's Sign in always leads somewhere: the sheet, or the sign-in page
		// fails_when=an ineligible member gets an empty sheet and no way forward
		// no_claim=the sheet's slide animation is not exercised
		const onClose = vi.fn();
		await mount(<OneTapSignIn {...props} variant="sheet" onClose={onClose} />);
		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).toContain("Email a sign-in link to");
		cleanup();

		getTarget.mockResolvedValue({ kind: "ineligible" });
		const onUnavailable = vi.fn();
		await mount(
			<OneTapSignIn
				{...props}
				variant="sheet"
				onClose={onClose}
				onUnavailable={onUnavailable}
			/>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(onUnavailable).toHaveBeenCalled();
	});
});

describe("SignInSheetHost with the toast", () => {
	it("opens the sheet from a refused write's Sign in action, and goes to /signin for an ineligible member", async () => {
		// protects=the toast action, the host and the control are wired end to end
		// fails_when=the host never registers, or an ineligible member is left on an empty sheet
		// no_claim=sonner is mocked; its own rendering of the action button is not exercised
		const { toast } = await import("sonner");
		await mount(<SignInSheetHost />);
		expect(screen.queryByRole("dialog")).toBeNull();

		showWriteError(new Error(SIGN_IN_REQUIRED_MESSAGE), "fallback", {
			clubId: "club-1",
			memberId: "member-1",
		});
		const options = vi
			.mocked(toast.error)
			.mock.calls.at(-1)?.[1] as unknown as {
			action: { onClick: () => void };
		};
		await act(async () => {
			options.action.onClick();
		});
		expect(screen.getByRole("dialog").textContent).toContain(
			"Email a sign-in link to",
		);
		expect(assign).not.toHaveBeenCalled();
		cleanup();

		getTarget.mockResolvedValue({ kind: "ineligible" });
		await mount(<SignInSheetHost />);
		await act(async () => {
			options.action.onClick();
		});
		expect(assign).toHaveBeenCalledTimes(1);
		expect(String(assign.mock.calls[0]?.[0])).toMatch(/^\/signin\?redirect=/);
	});
});
