# ADR-0004: Magic-link-only authentication (Better-Auth)

Status: Accepted

## Context

Users are Toastmasters club members, many non-technical and reluctant to adopt new tools.
Every bit of sign-in friction (passwords to create and forget, OAuth consent screens) is a
reason not to use the app at all — and adoption is the whole point of beating the spreadsheet.

## Decision

Use **Better-Auth** configured for **email magic link only**. No passwords, no OAuth.
Configured in `src/lib/auth.ts` with the `magicLink` plugin and the Drizzle adapter; mounted
at `src/routes/api/auth/$.ts`.

## Consequences

- A member signs in by entering an email and clicking a link — nothing to remember.
- In development, `sendMagicLink` logs the URL to the console; **a real email provider
  (e.g. Resend / SES) must be wired before production** (tracked as a Phase-2 / pre-launch
  issue).
- A session lasts 90 days and slides forward on use (#1860).
- Requires `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` in the environment.

## Extended by ADR-0027

`docs/adr/0027-oauth-authorization-server-for-mcp.md` (#842) makes the same Better Auth
instance an OAuth 2.1 authorization server, so claude.ai can reach `/api/mcp` from
Anthropic's cloud. "No OAuth" above stays true of **sign-in**: OAuth authorizes a *client*
against a session the person already has, and an authorization that finds no session lands
on `/signin` and the same magic link. What changes is that GavelUp now also issues access
tokens — a second credential type, with its own lifetime and revocation surface.

## Amended by #1861

Sign-in stays email-only, but the one email now carries the magic link and a 6-digit code (Better Auth `emailOTP`). Either completes the same sign-in; the code and the link expire after 15 minutes. The link needs one tap on `/signin/continue` before it signs the person in, so a mail scanner that prefetches the URL cannot spend it.
