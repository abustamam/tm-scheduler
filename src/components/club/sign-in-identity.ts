import { useEffect, useState } from "react";
import type { SignInIdentity } from "#/components/write-error-toast";

/**
 * The identity a refused write hands `showWriteError` (#1863): the member this
 * page resolved (the identity gate's, a session's or a stored name-pick; never
 * `?as=` read directly), with the club's uuid. `undefined` for a guest or a
 * visitor with no pick, so the toast's "Sign in" navigates to `/signin` as it
 * always did.
 */
export function pickedIdentity(
	clubId: string | null | undefined,
	memberId: string | null | undefined,
): SignInIdentity | undefined {
	return clubId && memberId ? { clubId, memberId } : undefined;
}

/** Query keys that name a person or carry a credential: never part of a return
 *  address, which ends up in a sign-in email's callback URL. */
const PRIVATE_QUERY_KEYS = ["as", "token", "t"];

/** `pathname` + `search` with the person-naming and credential keys dropped. */
export function returnPathFrom(pathname: string, search: string): string {
	const params = new URLSearchParams(search);
	for (const key of PRIVATE_QUERY_KEYS) params.delete(key);
	const rest = params.toString();
	return rest ? `${pathname}?${rest}` : pathname;
}

/**
 * Where a sign-in should bring the visitor back to: this page, query included.
 * Safe to call in render: server-side and on the first client render it is `/`
 * (the same on both, so hydration agrees), then the effect swaps in the real
 * address before anyone can tap a send.
 */
export function useReturnPath(): string {
	const [path, setPath] = useState("/");
	useEffect(() => {
		setPath(returnPathFrom(window.location.pathname, window.location.search));
	}, []);
	return path;
}
