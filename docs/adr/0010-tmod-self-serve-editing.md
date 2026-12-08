# ADR-0010: TMOD self-serve meeting editing (interim, no-auth)

Status: Accepted; trust model amended by [ADR-0026](0026-unverified-picker-fills-blanks.md)

## Context

Meeting editing (meta + slot management) is `admin`/`vpe`-only, behind `requireUser()` +
`requireClubRole`. But the person actually running a meeting is usually the **Toastmaster of
the Day (TMOD)** — a roster member who does not sign in. In the self-serve model only the one
admin/VPE is authenticated; everyone else uses the public shareable meeting link and
self-asserts identity (a client-supplied `memberId`, trusted with no verification) to claim
roles, made safe by the activity log. See #67.

The founder wants the assigned TMOD to run their own meeting without waiting on the VPE, and
accepts self-assert trust "while we figure out auth" (real accounts are the eventual direction
— ADR-0008).

## Decision

Let the meeting's assigned TMOD edit that meeting's **agenda content** from the public page,
using the **same self-assert trust level as claiming** — no token, no session.

- **Authorization gate:** a per-meeting agenda write is allowed if the caller is a club
  `admin`/`vpe` **or** the self-asserted `memberId` equals the `assignedMemberId` of that
  meeting's **TMOD slot**. This is *tighter* than claiming: you must already hold the TMOD
  role, not merely pick a name. If the TMOD slot is unassigned, there is no self-serve
  editor and editing falls back to `admin`/`vpe` only.
- **Which slot is the TMOD slot is decided by `role_definitions.key`
  (`toastmaster_of_the_day`), not by the role's display name.** Clubs rename roles freely
  (#368), so a name match got it wrong in both directions: renaming "Toastmaster of the Day"
  to "MC" silently revoked the capability, and any club-invented role whose name merely began
  with "Toastmaster" — an assistant, a trainee — was granted it, server-side. A row whose
  `key` is still NULL falls back to an **exact** canonical-name match, never a prefix. One
  resolver (`findTmodSlot`, `src/lib/meeting-roles.ts`) backs both the client affordance and
  this gate. See #464.
- **Scope — TMOD may:** edit meta (theme, Word of the Day, notes, location (pick a venue of the club and set the room; managing venues is admin/vpe)); assign a member
  to any slot; unassign a member; and add/remove slots (change the speaker count). Everything
  is activity-logged via `actorMemberId`.
- **Scope — `admin`/`vpe` only:** reschedule (`scheduledAt`/`lengthMinutes`), cancel, and
  meeting status — these are club decisions, not the TMOD's.
- **Mechanics:** the existing per-meeting server fns gain a shared authorization helper
  (admin/vpe **or** meeting-TMOD self-assert) instead of a hard `requireClubRole`.

## Consequences

- The TMOD can run their meeting end-to-end without the VPE; edits are attributable and
  reversible via the activity log, and the admin/VPE can always override.
- The self-assert trust boundary widens from claiming to full agenda editing. The accepted
  residual risk: anyone who claims an *open* TMOD slot can then edit that meeting's agenda —
  tolerated in the self-serve model, mitigated by logging + admin override.
- **The gate fails closed on an unbackfilled rename, and no club is in that state.** Because
  the name fallback is exact, a club that renamed its TMOD role *before* `key` existed to
  something still containing the canonical word ("Toastmaster of the Evening") would have no
  self-serve editor until its `key` was backfilled. That population is empty — nothing was
  ever renamed before `drizzle/0044` ran — and it cannot grow, because
  `applyRoleDefinitionUpdate` never touches `key`, so every later rename keeps it. #466 was
  filed for a backfill migration and closed as unnecessary. If such a club ever appears, fix
  it by backfilling that row's `key`; do **not** widen the fallback back to a prefix, which is
  the exact hole #464 closed.
- **AMENDMENT (#576, v1.16.0.0): the Scope list above is the ORIGINAL scope, and it grew once.**
  The TMOD may now also run the meeting's **planned attendance** from the public page: set any
  member's rung — including `reached_out`, the officer's private record of having asked — and read
  the whole ladder plus member names. Deliberately NOT through `resolveMeetingAgendaAuthz`:
  planned attendance is not agenda content, and it carries its own three-arm ladder in
  `resolveActor` (`src/server/attendance-plan.ts`, admin → TMOD → self) plus its own read gate in
  `loadTmodPanelData`. The rationale is this ADR's, unchanged — the person running the meeting was
  already trusted to assign roles while being unable to see who had said they were coming, and
  availability is the INPUT to that assignment. Three bounds were added where the original scope
  had nothing to widen: **contact details never ride the claim** (phone and email need a real
  session whose own membership IS the TMOD, so an anonymous TMOD plans with the message drafts
  dark — `getPublicMeetingByKey`'s "the soft honor-system gate must never carry PII" rule);
  a TMOD write may only REPLACE `reached_out`, never a member's own `coming` / `not_coming`; and
  **clearing** another rung stays on the session-backed admin arm. Which arm granted a write is
  persisted as `activity_log.detail.grantedVia`, so "made safe by the activity log" above can now
  actually distinguish an honour-system TMOD write from an authenticated officer's — it could not
  before, and for a grant whose whole defence is after-the-fact attributability that was the gap.
- **Interim by design.** When real per-member auth lands (ADR-0008 convergence), the
  self-assert gate should be replaced by an authenticated identity check; this ADR is the
  marker for that follow-up.
- Reschedule/cancel/status remain a genuine `admin`/`vpe` boundary, so the destructive
  meeting-lifecycle actions never ride on self-assert.

## AMENDMENT (#761, 2026-09-20): the interim has a shape and a date

"Interim by design", above, said the self-assert gate should be replaced when real per-member auth
lands. It has landed — magic-link sign-in binds a session to a `Person` and a `Person` to a
membership (#756 / #758) — so [ADR-0026](0026-unverified-picker-fills-blanks.md) replaces "eventually,
all of it" with a line that can actually be drawn: **an unverified picker may fill a blank, and
anything that removes, overwrites or rules on somebody needs a session bound to that member.**

The adversary is named there and it is not a misbehaving member: it is an outsider holding the
public link, against whom an after-the-fact activity log is no defence at all.

Two things follow for the scope this ADR granted.

- **The TMOD, Grammarian, Timer and Vote Counter consoles move to sessions in Phase 2** (#747 /
  #752), not before. They are classified `console-asserted` in
  `src/server/write-proof.guard.test.ts` until then — which is the change #761 actually made to
  them: the debt is now recorded and swept rather than remembered.

  **AMENDED by #747, for the FOUR arms in `src/server/meeting-authz-logic.ts` only** — TMOD agenda
  meta, TMOD Word of the Day, Grammarian Word of the Day, and the Ballot Counter gate. The Timer
  and the TMOD attendance panel are untouched and remain as this bullet describes them. On those
  four, the gate above is narrower than "self-asserted `memberId` equals the slot assignee":
  requiring a session would have cost the account-less Toastmaster the whole workflow this ADR
  exists for, so #747 changed the asymmetry rather than the trust level. **A self-assert never
  overrides a session.** A caller with NO session and the slot holder's id is granted exactly as
  before. A caller WITH a session must assert a membership of their own in this club — any of them,
  not the one an ordering ranks first — and a session that resolves to no membership here, an
  outsider holding an account or a read-only impersonating superadmin, is refused rather than
  falling through to the anonymous arm. One seam decides it for all four
  (`resolveSelfAssertGrant`), because the defect was one shape copied four times and four in-place
  fixes would have left the fifth to inherit it. The 16 `console-asserted` rows stay; ADR-0026's
  Decision table carries the rule and the scope.
- **Member ids are public identifiers, not credentials.** They ship in the public sheet's payload
  because the sheet has to render the roster. Nothing in the self-assert model ever depended on
  one being hard to guess, and ADR-0026 says so explicitly so no future code mistakes
  `requireMemberInClub` for a session check.
