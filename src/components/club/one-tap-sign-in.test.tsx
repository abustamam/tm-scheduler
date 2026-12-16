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
		sendRoster.mockResolvedValue({ kind: "cooldown", retryAfterSeconds: 90 });
		await mount(<OneTapSignIn {...props} variant="inline" />);
		await act(async () => {
			fireEvent.click(
				screen.getByRole("button", { name: /Email a sign-in link to/ }),
			);
		});
		expect(screen.getByRole("status").textContent).toBe(CHECK_YOUR_EMAIL);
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
