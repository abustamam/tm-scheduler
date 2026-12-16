/**
 * `showWriteError`'s optional identity argument (#1862). Same environment as
 * `write-error-toast.test.ts` (node, `window` stubbed); that file's cases pass
 * unchanged and are the proof the two-argument call is untouched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_REQUIRED_MESSAGE } from "#/lib/write-proof";

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: toastError } }));

const { registerSignInSheetOpener, showWriteError } = await import(
	"./write-error-toast"
);

const assign = vi.fn();
const identity = { clubId: "club-uuid", memberId: "member-uuid" };

beforeEach(() => {
	toastError.mockClear();
	assign.mockClear();
	vi.stubGlobal("window", {
		location: { pathname: "/club/abc/meeting/x/me", search: "", assign },
	});
});
afterEach(() => {
	vi.unstubAllGlobals();
});

function pressSignIn() {
	const options = toastError.mock.calls.at(-1)?.[1] as {
		action: { onClick: () => void };
	};
	options.action.onClick();
}

describe("showWriteError with an identity", () => {
	it("opens the sheet for that member instead of navigating, when a host is mounted", () => {
		// protects=the toast's Sign in opens the one-tap sheet for the acting member
		// fails_when=it navigates away, or opens for the wrong identity
		// no_claim=the sheet's own rendering is one-tap-sign-in.test.tsx
		const open = vi.fn();
		const unregister = registerSignInSheetOpener(open);
		showWriteError(new Error(SIGN_IN_REQUIRED_MESSAGE), "fallback", identity);
		pressSignIn();
		expect(open).toHaveBeenCalledWith(identity);
		expect(assign).not.toHaveBeenCalled();
		unregister();
	});

	it("navigates to /signin as before when no host is mounted, and for the two-argument call", () => {
		// protects=a page without the sheet host, and every existing caller, behave as before
		// fails_when=an identity with no host does nothing, or a host captures an identity-less call
		// no_claim=none beyond protects
		showWriteError(new Error(SIGN_IN_REQUIRED_MESSAGE), "fallback", identity);
		pressSignIn();
		expect(assign).toHaveBeenCalledWith(
			"/signin?redirect=%2Fclub%2Fabc%2Fmeeting%2Fx%2Fme",
		);

		assign.mockClear();
		const open = vi.fn();
		const unregister = registerSignInSheetOpener(open);
		showWriteError(new Error(SIGN_IN_REQUIRED_MESSAGE), "fallback");
		pressSignIn();
		expect(open).not.toHaveBeenCalled();
		expect(assign).toHaveBeenCalledTimes(1);
		unregister();
	});

	it("stops calling an opener once it unregisters", () => {
		// protects=an unmounted page's opener is not called
		// fails_when=unregister leaves the stale opener behind
		// no_claim=none beyond protects
		const open = vi.fn();
		registerSignInSheetOpener(open)();
		showWriteError(new Error(SIGN_IN_REQUIRED_MESSAGE), "fallback", identity);
		pressSignIn();
		expect(open).not.toHaveBeenCalled();
		expect(assign).toHaveBeenCalledTimes(1);
	});
});
