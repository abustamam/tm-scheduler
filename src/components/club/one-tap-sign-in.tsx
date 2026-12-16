import { Mail, PencilLine, X } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Button } from "#/components/ui/button";
import { Input } from "#/components/ui/input";
import { Label } from "#/components/ui/label";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
} from "#/components/ui/sheet";
import {
	registerSignInSheetOpener,
	type SignInIdentity,
} from "#/components/write-error-toast";
import { authClient } from "#/lib/auth-client";
import { assignLocation } from "#/lib/browser-location";
import { magicLinkCallbackURL } from "#/lib/magic-link-callback";
import { safeRedirect, signInHref } from "#/lib/write-proof";
import {
	getPickedMemberSignInTarget,
	type PickedMemberTarget,
	sendPickedMemberSignIn,
} from "#/server/picked-member-sign-in";
import { requestSignIn } from "#/server/sign-in-request";

export type OneTapVariant = "inline" | "card" | "sheet";

/** Said after any send, and when one went out moments ago. Link only: there is
 *  no code field here (#1862, decided 2026-12-15), so nothing on this page can
 *  mint a session, and the full address is never shown. */
export const CHECK_YOUR_EMAIL = "Check your email for the sign-in link";

const SEND_FAILED = "Couldn't send the email. Try again in a moment.";

/** The text-link treatment (DESIGN.md): teal, semibold, leading icon. */
const LINK_BUTTON =
	"inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-semibold text-primary hover:underline focus-visible:ring-[3px] focus-visible:ring-ring/50 outline-none sm:min-h-0";

type Phase = "idle" | "sending" | "sent";
type Loaded = PickedMemberTarget | "error" | null;

/**
 * "Email a sign-in link to a•••@example.com" for a member who has already told
 * us who they are by tapping a nudge link or picking their name (#1862).
 *
 * The page never holds the address: the server reads it at send time and only
 * ever returns the masked form. Renders nothing for a signed-in visitor, with
 * no picked member, or when the server says the member is `ineligible`.
 *
 * `variant="sheet"` wraps the same content in a bottom sheet, and needs
 * `onClose`; `onUnavailable` is called when there is nothing to offer, so the
 * caller can fall back to the sign-in page rather than open an empty sheet.
 */
export function OneTapSignIn({
	clubId,
	memberId,
	returnTo,
	variant,
	lead,
	onClose,
	onUnavailable,
}: {
	clubId: string;
	memberId: string | null;
	returnTo: string;
	variant: OneTapVariant;
	lead?: string;
	onClose?: () => void;
	onUnavailable?: () => void;
}) {
	const session = authClient.useSession();
	const signedIn = Boolean(session.data?.user);
	const sessionSettled = !session.isPending;
	const [loaded, setLoaded] = useState<Loaded>(null);
	const [phase, setPhase] = useState<Phase>("idle");
	const [error, setError] = useState<string | null>(null);
	const [typing, setTyping] = useState(false);
	const [typed, setTyped] = useState("");
	const [dismissed, setDismissed] = useState(false);

	const wanted = Boolean(memberId) && sessionSettled && !signedIn;

	useEffect(() => {
		if (!wanted || !memberId) return;
		let live = true;
		setLoaded(null);
		getPickedMemberSignInTarget({ data: { clubId, memberId } })
			.then((t) => live && setLoaded(t))
			.catch(() => live && setLoaded("error"));
		return () => {
			live = false;
		};
	}, [wanted, clubId, memberId]);

	const nothingToOffer =
		wanted && (loaded === "error" || loaded?.kind === "ineligible");
	useEffect(() => {
		if (nothingToOffer) onUnavailable?.();
	}, [nothingToOffer, onUnavailable]);

	if (!wanted || !loaded || nothingToOffer || dismissed) return null;
	if (loaded === "error" || loaded.kind === "ineligible") return null;

	const target = safeRedirect(returnTo);

	async function sendToRoster() {
		if (phase === "sending") return;
		setPhase("sending");
		setError(null);
		try {
			const result = await sendPickedMemberSignIn({
				data: { clubId, memberId: memberId as string, returnTo: target },
			});
			if (result.kind === "sent" || result.kind === "cooldown") {
				setPhase("sent");
				return;
			}
			setPhase("idle");
			if (result.kind === "no_email") {
				setLoaded({ kind: "no_email" });
				return;
			}
			if (result.kind === "ineligible") {
				setLoaded({ kind: "ineligible" });
				return;
			}
			setError(SEND_FAILED);
		} catch {
			setPhase("idle");
			setError(SEND_FAILED);
		}
	}

	async function sendToTyped(e: FormEvent) {
		e.preventDefault();
		const email = typed.trim();
		if (!email || phase === "sending") return;
		setPhase("sending");
		setError(null);
		try {
			const result = await requestSignIn({
				data: {
					email,
					callbackURL: magicLinkCallbackURL(target),
					surface: "one-tap",
				},
			});
			if (result.ok) {
				setPhase("sent");
				return;
			}
			setPhase("idle");
			setError(result.message);
		} catch {
			setPhase("idle");
			setError(SEND_FAILED);
		}
	}

	const showForm = typing || loaded.kind === "no_email";

	const body = (
		<div className="space-y-3">
			{lead && phase !== "sent" ? (
				<p className="text-sm text-foreground">{lead}</p>
			) : null}
			{phase === "sent" ? (
				<output className="block text-sm font-semibold text-foreground">
					{CHECK_YOUR_EMAIL}
				</output>
			) : showForm ? (
				<form onSubmit={sendToTyped} className="space-y-2">
					<Label htmlFor={`one-tap-email-${variant}`}>Your email address</Label>
					<Input
						id={`one-tap-email-${variant}`}
						type="email"
						name="email"
						autoComplete="email"
						className="h-11"
						value={typed}
						onChange={(e) => setTyped(e.target.value)}
					/>
					<Button
						type="submit"
						className="min-h-11 w-full sm:w-auto"
						disabled={phase === "sending" || typed.trim() === ""}
					>
						Email me a sign-in link
					</Button>
				</form>
			) : (
				<div className="space-y-1">
					<Button
						type="button"
						className="h-auto min-h-11 w-full whitespace-normal py-2 sm:w-auto"
						disabled={phase === "sending"}
						onClick={() => void sendToRoster()}
					>
						<Mail aria-hidden className="size-4 shrink-0" />
						<span>
							Email a sign-in link to{" "}
							<span className="whitespace-nowrap">
								{loaded.kind === "ready" ? loaded.masked : ""}
							</span>
						</span>
					</Button>
					<div>
						<button
							type="button"
							className={LINK_BUTTON}
							onClick={() => setTyping(true)}
						>
							<PencilLine aria-hidden className="size-4 shrink-0" />
							Different email?
						</button>
					</div>
				</div>
			)}
			{error ? (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			) : null}
		</div>
	);

	if (variant === "sheet") {
		return (
			<Sheet open onOpenChange={(open) => !open && onClose?.()}>
				<SheetContent side="bottom" className="gap-3 p-4">
					<SheetHeader className="p-0">
						<SheetTitle>Sign in</SheetTitle>
						<SheetDescription>
							We email a link to the address your club has for you.
						</SheetDescription>
					</SheetHeader>
					{body}
				</SheetContent>
			</Sheet>
		);
	}

	if (variant === "card") {
		return (
			<section
				aria-label="Sign in"
				className="relative rounded-xl border border-border bg-card p-4 pr-12 text-card-foreground"
			>
				<button
					type="button"
					aria-label="Dismiss"
					className="absolute top-1 right-1 inline-flex size-11 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50"
					onClick={() => setDismissed(true)}
				>
					<X aria-hidden className="size-4" />
				</button>
				{body}
			</section>
		);
	}

	return body;
}

/**
 * Mounted once on a page that passes an identity to `showWriteError`: it
 * registers the opener the toast's "Sign in" action calls, and renders the
 * bottom sheet when it is called. Renders nothing until then.
 *
 * `write-error-toast.ts` cannot render a sheet itself (it is a `.ts` module),
 * so it holds a module-level opener and this component fills it in. With no
 * host mounted, the action navigates to `/signin` exactly as before.
 */
export function SignInSheetHost() {
	const [open, setOpen] = useState<{
		identity: SignInIdentity;
		returnTo: string;
	} | null>(null);

	useEffect(
		() =>
			registerSignInSheetOpener((identity) =>
				setOpen({
					identity,
					returnTo: `${window.location.pathname}${window.location.search}`,
				}),
			),
		[],
	);

	if (!open) return null;
	return (
		<OneTapSignIn
			variant="sheet"
			clubId={open.identity.clubId}
			memberId={open.identity.memberId}
			returnTo={open.returnTo}
			onClose={() => setOpen(null)}
			onUnavailable={() => {
				setOpen(null);
				assignLocation(signInHref(open.returnTo));
			}}
		/>
	);
}
