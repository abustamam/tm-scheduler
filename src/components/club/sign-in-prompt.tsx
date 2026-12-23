import { type ReactNode, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { OneTapSignIn } from "./one-tap-sign-in";

/**
 * A "Sign in to …" dead end that becomes the one-tap control for a picked,
 * signed-out member (#1863), and is exactly what it was for anyone else.
 *
 * `lead` is the site's existing sentence, shown above the button. `fallback`
 * receives that same sentence and renders today's text or link: it is what a
 * guest, a visitor with no pick, a signed-in user, an ineligible member, and
 * the moment before the control has loaded all see. The fallback is shown
 * whenever `OneTapSignIn` has put nothing in the DOM, so no branch of its
 * (several) reasons for rendering nothing is re-derived here.
 */
interface SignInPromptProps {
	clubId: string | null | undefined;
	memberId: string | null | undefined;
	returnTo: string;
	lead: string;
	fallback: (lead: string) => ReactNode;
}

export function SignInPrompt(props: SignInPromptProps) {
	const { clubId, memberId, lead, fallback } = props;
	if (!clubId || !memberId) return <>{fallback(lead)}</>;
	return <Armed {...props} clubId={clubId} memberId={memberId} />;
}

function Armed({
	clubId,
	memberId,
	returnTo,
	lead,
	fallback,
}: SignInPromptProps & { clubId: string; memberId: string }) {
	const host = useRef<HTMLDivElement>(null);
	const [rendered, setRendered] = useState(false);

	useEffect(() => {
		const el = host.current;
		if (!el) return;
		const sync = () => setRendered(el.childElementCount > 0);
		sync();
		// Flushed: a scheduled render would leave one task in which the control
		// and the fallback are both in the DOM, and the browser may paint it.
		const observer = new MutationObserver(() => flushSync(sync));
		observer.observe(el, { childList: true });
		return () => observer.disconnect();
	}, []);

	return (
		<>
			{/* A box while the control is there, so the parent's `space-y-*` margin
			    lands on it; box-less while empty, so a viewer without the control
			    sees exactly today's layout. */}
			<div ref={host} className={rendered ? undefined : "contents"}>
				<OneTapSignIn
					variant="inline"
					clubId={clubId}
					memberId={memberId}
					returnTo={returnTo}
					lead={lead}
				/>
			</div>
			{rendered ? null : fallback(lead)}
		</>
	);
}
