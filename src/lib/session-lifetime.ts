/**
 * How long a sign-in lasts (#1860). Clubs meet weekly or fortnightly, so
 * Better Auth's 7-day default signed a member out after two missed meetings.
 *
 * `SESSION_LIFETIME_SECONDS` is a session's `expires_at` offset from its last
 * refresh; `SESSION_REFRESH_SECONDS` is how often use of a session slides that
 * expiry forward (Better Auth refreshes when `expires_at - lifetime + refresh`
 * has passed, so the trigger reads `expires_at`, not `updated_at`).
 */
export const SESSION_LIFETIME_SECONDS = 60 * 60 * 24 * 90;
export const SESSION_REFRESH_SECONDS = 60 * 60 * 24;
