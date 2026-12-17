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
