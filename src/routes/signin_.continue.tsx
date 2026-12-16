/**
 * `/signin/continue` — the page the sign-in email's link opens (#1861).
 *
 * It renders ONE button and does nothing on load. Better Auth's magic-link
 * verify URL signs in on a bare GET, so a mail scanner or a link preview that
 * fetched the URL straight from the email would consume the token and sign in
 * whoever (or whatever) holds it. This page is what the email links to
 * instead; only a click on "Continue to GavelUp" goes to the verify URL, with
 * the same `token` and `callbackURL` the email carried.
 *
 * Things this page must not do:
 *
 * - **Navigate, fetch or mutate on load.** The whole point; a test pins that
 *   a render leaves the location alone.
 * - **Rewrite its search.** `callbackURL` can be a replayed OAuth authorize
 *   request whose signed query must reach the verify endpoint byte for byte
 *   (`docs/agents/auth.md`). `validateSearch` passes the parsed search through
 *   untouched so the server never 307s to a re-serialised URL, and the click
 *   reads `window.location.search` raw, as `/signin` does.
 * - **Be framed, or leak the token.** One tap signs in, so the document is
 *   served with `frame-ancestors 'none'`, and `no-referrer` keeps the token out
 *   of any request this page makes.
 */
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { BrandMark } from "#/components/brand-mark";
import { Button } from "#/components/ui/button";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "#/components/ui/card";
import { assignLocation } from "#/lib/browser-location";
import { publicTitle } from "#/lib/page-title";
import { AUTH_BASE_PATH } from "#/lib/well-known-forward";

/** The parameters of Better Auth's verify URL the email's link carries. */
const VERIFY_PARAMS = [
	"token",
	"callbackURL",
	"newUserCallbackURL",
	"errorCallbackURL",
] as const;

/**
 * The verify URL for the continue page's own search, or null when it carries
 * no token. Built with `URLSearchParams`, the serialisation Better Auth used
 * when it minted the link, so the two are byte-identical.
 */
export function verifyUrlFromSearch(search: string): string | null {
	const from = new URLSearchParams(search);
	const token = from.get("token");
	if (!token) return null;
	const to = new URLSearchParams();
	for (const name of VERIFY_PARAMS) {
		const value = from.get(name);
		if (value !== null) to.set(name, value);
	}
	return `${AUTH_BASE_PATH}/magic-link/verify?${to.toString()}`;
}

/**
 * The keys the page reads, DECLARED narrowly: an index signature here leaks
 * into the router's global search union and breaks unrelated `search`
 * reducers. The value `validateSearch` returns is the parsed search itself.
 */
interface ContinueSearch {
	token?: unknown;
	callbackURL?: unknown;
}

export const Route = createFileRoute("/signin_/continue")({
	validateSearch: (search: Record<string, unknown>): ContinueSearch => search,
	headers: () => ({
		"X-Frame-Options": "DENY",
		"Content-Security-Policy": "frame-ancestors 'none'",
		"Referrer-Policy": "no-referrer",
		"Cache-Control": "no-store",
	}),
	component: SignInContinue,
	head: () => ({
		meta: [
			{ title: publicTitle("Continue signing in") },
			{ name: "robots", content: "noindex" },
		],
	}),
});

function SignInContinue() {
	const [missing, setMissing] = useState(false);

	function onContinue() {
		const verifyUrl = verifyUrlFromSearch(window.location.search);
		if (!verifyUrl) {
			setMissing(true);
			return;
		}
		assignLocation(verifyUrl);
	}

	return (
		<main className="flex min-h-svh flex-col items-center justify-center gap-6 p-4">
			<BrandMark />
			<Card className="w-full max-w-sm">
				<CardHeader>
					<CardTitle className="font-display text-xl">
						Finish signing in
					</CardTitle>
					<CardDescription>
						Tap the button to sign in to GavelUp on this device.
					</CardDescription>
				</CardHeader>
				<CardContent className="space-y-3">
					{missing ? (
						<p className="text-sm text-destructive" role="alert">
							This link is incomplete. Ask for a new email on the sign-in page.
						</p>
					) : null}
					<Button
						type="button"
						className="min-h-11 w-full"
						onClick={onContinue}
					>
						Continue to GavelUp
					</Button>
					<Button asChild variant="outline" className="min-h-11 w-full">
						<Link to="/signin">Get a new sign-in email</Link>
					</Button>
				</CardContent>
			</Card>
		</main>
	);
}
