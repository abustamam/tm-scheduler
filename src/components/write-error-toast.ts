/**
 * One place that turns a failed write into a toast (#761).
 *
 * Before this, every call site did `toast.error(err instanceof Error ? err.message
 * : "Couldn't do that.")`, which is fine for "the meeting is locked" and useless
 * for "you need to be signed in": the user is told what is wrong and given no
 * way to fix it, on a surface that is often reached from a shared link with no
 * sign-in control anywhere on screen.
 *
 * Four branches. The last is deliberately byte-identical to what every call
 * site did before, so replacing a `toast.error` with this changes nothing
 * unless the error is one of the two write-proof refusals or a browser network
 * failure:
 *
 *  - {@link isSignInRequiredError} → the message plus a **"Sign in"** action
 *    that returns here afterwards.
 *  - {@link isNotOnRosterError} → the message and NO action. Offering "Sign in"
 *    to somebody who is already signed in is the worst available answer; the
 *    message itself names the fix (ask an officer to add your email).
 *  - a browser network failure (`fetch` rejected: "Failed to fetch" and its
 *    Safari / Firefox wordings) → `fallback`, because the engine's text never
 *    says what was not saved (#1869).
 *  - anything else → today's behaviour, `fallback` for a non-`Error` throw.
 *
 * Lives under `src/components/` rather than `src/lib/` because it is a UI
 * effect: it imports `sonner` and touches `window`.
 */
import { toast } from "sonner";
import { isNetworkFailure } from "#/components/route-error";
import {
	isNotOnRosterError,
	isSignInRequiredError,
	signInHref,
} from "#/lib/write-proof";

/**
 * The current path, including its query string.
 *
 * Read INSIDE the click handler, never at module scope: this module is imported
 * by components that render during SSR, where `window` does not exist.
 */
export function currentPath(): string {
	return `${window.location.pathname}${window.location.search}`;
}

/** Who the page believes is acting: the member picked in this browser (#1862). */
export interface SignInIdentity {
	clubId: string;
	memberId: string;
}

let openSignInSheet: ((identity: SignInIdentity) => void) | null = null;

/**
 * The page's `SignInSheetHost` (`one-tap-sign-in.tsx`) registers how to open
 * the sign-in sheet here: this module is `.ts` and cannot render one. Returns
 * the unregister function, for an effect's cleanup.
 */
export function registerSignInSheetOpener(
	open: (identity: SignInIdentity) => void,
): () => void {
	openSignInSheet = open;
	return () => {
		if (openSignInSheet === open) openSignInSheet = null;
	};
}

/**
 * Report a failed write.
 *
 * @param identity when given, and the error is a sign-in refusal, "Sign in"
 * opens the one-tap sheet for this member instead of navigating. Omitted, the
 * toast is byte-identical to what it was before #1862.
 *
 * @param fallback what to show when the throw was not an `Error`, and for a
 * browser network failure — keep each call site's existing string, it is the
 * only thing that carries the context.
 */
export function showWriteError(
	err: unknown,
	fallback: string,
	identity?: SignInIdentity,
): void {
	if (isSignInRequiredError(err)) {
		toast.error((err as Error).message, {
			action: {
				label: "Sign in",
				// With an identity and a mounted `SignInSheetHost`, "Sign in" opens the
				// one-tap sheet for that member (#1862). Otherwise, as before: a full
				// navigation, not the router: sign-in ends in an email round
				// trip that comes back as a fresh document load anyway, and the
				// refusal already means this page's data is not what the user can act
				// on.
				onClick: () => {
					if (identity && openSignInSheet) {
						openSignInSheet(identity);
						return;
					}
					window.location.assign(signInHref(currentPath()));
				},
			},
		});
		return;
	}
	if (isNotOnRosterError(err)) {
		toast.error((err as Error).message);
		return;
	}
	// `onLine` is pinned to `true` so only the engine's message patterns decide.
	// `isNetworkFailure` otherwise answers true for ANY error while the device is
	// offline, which would bury a real message ("This meeting is locked.") under
	// the fallback. Offline, a failed `fetch` still matches by its message.
	if (isNetworkFailure(err, true)) {
		toast.error(fallback);
		return;
	}
	toast.error(err instanceof Error ? err.message : fallback);
}
