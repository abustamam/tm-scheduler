/**
 * The shortest wait between two one-tap sign-in sends to the same member (#1862).
 *
 * Client-safe on purpose: the server cap (`picked-member-sign-in-logic.ts`) and
 * the control (`one-tap-sign-in.tsx`) both need the number, and the control
 * may not import the server module. A `cooldown` whose wait is at most this is
 * the "one went out moments ago" case; a longer one is the daily cap.
 */
export const PICKED_SIGN_IN_MIN_GAP_SECONDS = 120;
