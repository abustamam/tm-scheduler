# CONTEXT.md — tm-scheduler

A mobile-first web app for scheduling Toastmasters club meetings. Members claim meeting
roles from their phone in one tap; a VP Education / admin creates meetings, which auto-
generate the roles to be filled. It replaces a shared spreadsheet, whose real failings were
no reminders, no at-a-glance "what's still open," and edit conflicts.

## Glossary

Use these exact terms in issues, ADRs, tests, and code. They map Toastmasters vocabulary to
the nouns in `src/db/schema.ts`.

- **Club** — a Toastmasters club (`clubs`). A person can belong to several (see ADR-0006). A club
  can be **soft-archived** by a superadmin (`clubs.archived_at`; NULL = active): a reversible flag
  that blocks all reads and writes — authed writes (`requireMembership`), authed reads
  (`grantView`, behind `requireClubViewAccess` / `requireClubAdminView`, which do NOT route
  through `requireMembership` — #560) and public (every session-less reader gates itself; see
  **Invariants**) — except the
  superadmin console, retaining every row and keeping the slug reserved. `isClubArchived`
  (`src/lib/club-archive.ts`) carries the canonical list of enforcement points; this entry said
  there was one until #560, which is how the read gates came to be missed. Archiving is the platform **takedown** lever: it is how a club, and
  with it the club's own name, roster and uploaded logo, comes off GavelUp (ADR-0024). Writes are
  blocked too, and they THROW rather than collapsing into not-found (#555). See ADR-0016 / #186 / #544.
- **Club logo** — one image a club uploads for itself (`club_logos`; at most one row per club,
  bytes stored inline as `bytea`). PNG or JPEG, ≤256 KB **and** ≤2000px on each side — the pixel
  cap bounds DECODE cost, which the byte cap does not, and it matters because the role-sheet PDF
  decodes the image server-side on a public endpoint. Rendered on the four print layouts, the
  projected deck, the `.pptx` export, the Word of the Day poster and the club role sheets (HTML
  and PDF); a club with no logo sees every surface exactly as before. GavelUp supplies no image
  of its own and never shares one club's upload with another — see ADR-0024 and **Invariants**.
  Every one of those numbers and the MIME allow-list are declared once, in
  `src/lib/club-logo-limits.ts` (no `#/db` import, so the browser can read them too), and the
  admin help text interpolates them rather than restating them — a raised cap cannot leave
  "up to 256KB" behind as a lie. The client checks type, bytes **and** pixels before uploading,
  running the same `src/lib/image-dimensions.ts` header parser the server does, but that is a
  shortcut to the error message and never the gate: the server re-checks all three and adds a
  magic-byte sniff. Shipped #495 (print), extended to the remaining surfaces #496; limits
  consolidated and the client pixel pre-check added #504.
- **Club timezone** (`clubs.timezone`, an IANA id; default `America/Chicago`) — the club-local
  axis every date and deadline is measured on: meeting times and dates, the URL date key,
  **Meeting phase**, the agenda freeze, whether a meeting counts as over. A club `admin` sets it
  at **Club settings → Time zone** since #547; the column had no writer before that, so every club
  ran on US Central, and a club created today still starts there (`onboarding-logic.ts` writes no
  timezone, so the column default stands until an admin picks one). The two seams split the way
  the settings pages do: `updateClubTimezone` is `admin`-gated, `loadClubTimezoneSettings` only
  `requireClubViewAccess` — any active member may READ the zone. The
  allowlist is `CLUB_TIMEZONES` (`src/lib/club-timezone.ts`) — this runtime's
  `Intl.supportedValuesOf("timeZone")` plus `UTC` — built on the SERVER and shipped down to the
  picker, because two ICU builds disagree about which spelling of an alias pair is canonical, so a
  browser-built list would offer values the server rejects and would silently fail to display a
  saved one. **Changing it re-labels meetings that already exist:** stored `scheduled_at` instants
  do not move, but every club-local rendering is derived at read time, the URL date key included,
  and that key is stored nowhere (`meetingUrlKey` / `resolveMeetingKey`) — so a dated link shared
  before the change can 404, and on a double-header day can resolve to the OTHER meeting. That is
  accepted rather than an oversight (the uuid form of the key is what a durable link should use),
  but one consequence is not: the recurrence top-up dedups on a club-local date string, so a zone
  change can let it create a duplicate meeting (#659, open). `zonedWallTimeToUtc` resolves the zone
  offset TWICE for this column's sake — a single pass stores the wrong hour on DST-transition days
  in 14 zones, swept across all of them by `datetime-dst.test.ts`.
- **Person** — a human (`people`), keyed by their Toastmasters Customer ID (`PN-…`, nullable;
  unique when present, with email as a fallback match key). Holds the facts that are the same
  across *every* club a person belongs to: name, contact (phone and email live ONLY here —
  ADR-0029; a membership carries no contact), `original_join_date` (first-ever TM
  join), `preferred_name` (what they go by — see **Goes-by name**), enrolled Pathways paths, and
  the optional link to their sign-in account (`user_id`).
  `user_id` is **not unique**: one account can link several Person rows (duplicates predate the
  #329 dedupe-on-write and are merged by hand), so resolving a signed-in user to a Person is a
  deliberate choice, not a lookup — see **Invariants**. See ADR-0008 / #64.
  `people.email` is the Person's ONE address and the key a sign-in binds on (#907): a verified
  address binds the one unbound Person whose own address it is, if any club holds them and no
  other Person carries it — however many clubs hold them. A club may change it only while
  nobody has signed in as that Person AND the club is their sole holder; after sign-in it is
  theirs. See ADR-0029.
- **Membership** — a Person's participation in one Club (`members`; one row per person per
  club). Holds the *per-club* facts: role (`club_role` — `admin`/`vpe`/`member`; only
  `admin`/`vpe` may create meetings), `joined_at` ("member of *this* club since"), office
  (see #63), and status. This roster row is what meeting roles are claimed against. It holds
  no contact: phone and email are the Person's (ADR-0029). See ADR-0008.
- **Goes-by name** (`preferred_name`, #486) — what a human is actually CALLED, when it isn't the
  first token of their stored `name`. Every intake path gives one full-name string (the
  Toastmasters export has a single `Name` column, in both "First Last" and "Last, First" shapes),
  so "Abdul-Rasheed Bustamam" who goes by Rasheed cannot be greeted right by splitting. Nullable
  on `people`, `members` and `guests`. The **membership is authoritative for its club**; the
  read is `coalesce(members.preferred_name, people.preferred_name)`, so a value recorded in one
  club follows the human into the next unless that club records its own. Replication upward is
  one-way and NULL-guarded (a membership edit seeds the Person only when the Person has none);
  clearing a membership's value also clears the Person copy it seeded, or the coalesce would
  resurrect it. Resolved for display by `greetingName` (`#/lib/person-name`), which falls back to
  the first token. Used only to address people in nudge drafts — never as a display name.
- **Guest** — a club-scoped visitor (`guests`) who can be assigned to a role slot as an
  alternative to a member (real case: a visitor served as evaluator). **A guest is a Person**
  (#1124, ADR-0031): the `guests` row is the per-club guest RECORD (stage, kind, home club,
  who introduced them, the membership they converted to), as `members` is the per-club
  membership, and `guests.person_id` points at the human. A guest row's name stays per club
  and `people.name` is the fallback; **email and phone are the Person's** (#1125): written
  through `createGuestRecord`, an officer's edit (`guestContactWritable`) or the guest book's
  blank fill (`guestContactFillable`), and read by joining `guests.person_id`. The `guests.email`
  and `guests.phone` columns were dropped by migration 0118 (#1126). A guest is **not** a Membership: no login, no Pathways, no roster/officer presence,
  and NOT a `members` status. Created ONLY through `createGuestRecord` (Person and row in one
  transaction; `guest-insert.guard.test.ts`). `person_id` is NOT NULL (#1125). A Person held by guest rows only is **guest-only**
  (`unboundGuestOnlyPerson()`), and the superadmin merge tool labels it "Guest". A slot references at most one
  assignee — a member (`assigned_member_id`) OR a guest (`assigned_guest_id`), never both
  (enforced in logic + a DB check constraint). Guests never appear in the member roster/picker;
  guest-held slots render the name with a subtle "· Guest" marker and count as filled. Admin-only
  to assign (not on the public/TMOD view). A guest also carries a pipeline `stage` and, once
  promoted, a `converted_membership_id` — see **Guest pipeline**. See ADR-0013 / #151.
- **Guest merge** (#1609) — a club admin folds one guest record of the SAME club into another
  (`applyMergeGuests`, `src/server/guest-merge-logic.ts`; the dialog's "Merge with another guest…").
  Not a **Person** merge: `mergePeople` is the superadmin's, cross-club, and leaves both guest rows
  in the club. A guest merge deletes the absorbed guest row, so every row naming it (attendance,
  roles, speeches, awards, Table Topics, votes and ballots, disqualifications, invites, RSVPs,
  `import_refs`) is re-pointed to the kept record first, and on a same-meeting duplicate the
  keeper's row wins. The kept record keeps its name, kind and stage; a blank goes-by, home club,
  introducer or book email is taken from the other. Two guests on different Persons merge only when
  the absorbed Person is guest-only and held by that one row (it is deleted, and fills the keeper
  Person's blank email and phone through `guestContactWritable`); otherwise it refuses and a
  site admin merges the people first. A joined or converted record is refused. Irreversible; one
  `guest_merge` activity row with the two ids and nothing else.
- **Guest kind** — what sort of non-member a guest row is (`guests.kind`, `guest_kind` enum,
  #1046). Two kinds. `visitor` (the default, and every guest that existed before the column did) is
  someone checking the club out — the prospect the **Guest pipeline** exists for; it is labelled
  **"Guest"** everywhere (the stored value is historical). `visiting_toastmaster` is a Toastmaster
  from ANOTHER club, attending or speaking: a guest here, but never a prospect. They are outside the
  follow-up funnel (#1608): no VP Membership lane, no invite, no stage move (the server refuses both
  and leaves the stored `stage` alone); the board lists them in a collapsed "Visiting Toastmasters"
  section. They still take roles and sign the guest book. A club's sponsor, mentors and nearby-club
  helpers are recorded this way. A **guest speaker**
  is not a kind (#1208): it is a guest holding a **Speech**, and a Toastmaster from another club who
  speaks is a `visiting_toastmaster` (Easy-Speak's "Guest Speaker" section imports as one). `home_club` is free text naming their own club, and `introduced_by_member_id`
  the member who brought them (SET NULL when that member is deleted). A guest may OWN a
  **Speech** (see there). The FK cascades (so deleting the club takes it), but deleting a guest
  who owns a speech is REFUSED (`applyDeleteGuest`, `GUEST_HAS_SPEECHES_MESSAGE`): it is club
  history, not a mistake. A guest's speeches stay guest-owned through convert-to-member and
  link-to-member until the importer defines the policy (#1051). Storage only for now: imported
  history (below) is where the visiting-Toastmaster kind first appears.
- **Guest pipeline** — the VP-Membership funnel over the `guests` entity (ADR-0018 / #208):
  **capture → stage-tracked prospect list → convert-to-member**. A guest's **stage**
  (`guest_stage` enum) is `prospect → following_up → joined → lost`: new guests default
  `prospect`, `following_up`/`lost` are manual admin transitions, and `joined` is set **only**
  by convert-to-member (alongside `converted_membership_id`). Each guest's **visit count** and
  **first-visit date** are *derived* from `meeting_attendance` (never a stored counter). The
  admin pipeline view lives at `/admin/vp-membership`; the assign-guest picker excludes `joined`
  and `lost` guests (`stage in (prospect, following_up)`). Convert with no member of THIS club
  to match puts the membership on the **guest's own Person** only if it is **pristine** (#1124,
  ADR-0031, `pristineGuestPerson`): never signed in, never a member anywhere, no speech,
  enrolment or charter-helper row, no other guest row, no roster-identity column (Customer ID,
  Base Camp id, join date, invite stamp), and no `member_remove` naming it; contact is NOT tested
  (a guest's own is on its Person). Then no `people` row is inserted (`createdPerson` is `false`)
  and the guest row's name and goes-by name are written onto it before the membership insert.
  Otherwise convert mints a **fresh Person** carrying the guest row's name and, only when the old
  Person is a guest's own (guest-only, no past as a member), the contact it carries, points the guest at it,
  and leaves the old Person exactly as it is (it is someone's history, or a #875 release target).
  Undo leaves the contact and the guest's Person alone.
- **Guest book** — the public, no-auth capture front door (ADR-0018, absorbing #239):
  `/club/:clubId/guest-book`, escaping the member-identity shell. A visitor self-enters
  name + optional email/phone; the server **creates-or-finds** the guest (dedup club-scoped, by
  email, then by phone whose stored name AGREES — `namesAgree`, since a household sharing a
  number is two prospects; phone normalized to E.164 digits on both sides).
  A `meeting_attendance` visit is recorded **only while a meeting is in progress** — an
  ABSOLUTE-time window, `[scheduledAt − 90 min, end + 60 min]` (`isAtMeetingNow` /
  `GUEST_BOOK_GRACE_*`, `src/lib/guest-book-window.ts`), never a club-local calendar-day compare.
  Signing outside the window (or with no meeting at all) still creates the guest at `prospect`,
  so the VP Membership sees the prospect; there is simply no visit to count until they turn up.
  **Attendance means "was in the room"** — the row reaches the meeting's official minutes, which
  read `meeting_attendance` with no date gate. See ADR-0018's amendment / #319.
  **Two front doors:** a **stable per-club QR** on the VP-Membership view (printable table-tent),
  and the "Planning a visit?" invitation on the public club page (#319), which is hidden from
  anyone who already has a club identity — signed-in **or** anonymous roster pick. The QR never
  needs regenerating because the route resolves the current meeting itself.
- **Membership status** (`members.status`: `active | inactive | former`) — `inactive` = did not
  renew this season: hidden from pickers, still on the roster under its own segment, may renew.
  **`former`** (#1239) = the membership ENDED: on no roster segment, picker, dues list, DCP
  active-member count, season grid or officer list, but its history (past agendas, profile, speeches,
  awards, exports) stays. `members.ended_at` is the club-local day it ended, or NULL when unknown
  (imports); it clears on reactivation. A former member has exactly an inactive member's access.
  Ending a membership closes every open officer term that day, in the same transaction as the
  status (`applySetMemberStatus`); the admin reaches former members via the roster's "Former
  members (N)" dialog (`listFormerMembers`). One exception, by DCP's own
  definition: the new-member goals count everyone who JOINED this program year, status unfiltered,
  so a member who joined this year and later left still counts (`dcp-logic.ts`). Test a status for **active**, never for "not
  inactive" (`membership-status.guard.test.ts`).
- **Convert-to-member** — the admin action that promotes a guest into a Membership (ADR-0018):
  dedup/link the Person (phone → email), create the club Membership (`clubRole: member`,
  `joinedAt` today) or reuse the person's existing one, re-point the guest's role-slot
  assignments to the new member, stamp the guest `stage: joined` + `converted_membership_id`
  (the guest row persists as history — its past attendance stays), and log `member_add`.
  **Reusing a LAPSED membership REACTIVATES it** (#501) — it does not refuse and route the
  admin to the roster. `inactive` hides a membership from the roster, the sign-up sheet, the
  season grid and every picker, so reusing one untouched produced a "member" nobody could see,
  holding re-pointed role slots the picker could not display. Converting asserts they are a
  member now, so the wake-up is the admin's intent; it is never SILENT, because Person dedup
  can match the wrong human (#561) and the notice is the moment that becomes visible. The
  result carries `reactivated` (true only for reuse of a row that was not already active — reuse
  of a live one is ordinary dedup), the board shows one line on the existing success toast
  (`CONVERT_REACTIVATED_MESSAGE`), and the `member_add` detail records `reactivatedFrom` so the
  log is distinguishable from a fresh join. **Undo reverses it**: `reactivatedFrom` is what
  `applyUndoGuestConversion` restores, since a reused row is deliberately never deleted — the
  key is OPTIONAL, so conversions recorded before #501 still parse and stay undoable.
  **The wake-up restores VISIBILITY, never AUTHORITY.** `members.status = 'active'` IS the
  write-authorization gate (`requireMembership` sends a non-active membership to
  `requireReadWriteImpersonation`) and deactivation never cleared `club_role`, so waking a row
  that lapsed as `admin` used to hand back full club-admin access from a guest card showing no
  role — on a row chosen by dedup that can match the wrong human. The same statement therefore
  writes an elevated `club_role` back down to `member`, records `demotedFrom` beside
  `reactivatedFrom`, and says so in the toast (`CONVERT_DEMOTED_MESSAGE`) with the member page
  as the one-click remedy. Undo restores the role with the lapse, which grants nothing: the row
  returns to `inactive` in the same write. **Reuse of an ALREADY-ACTIVE admin is left alone** —
  that is ordinary dedup of a sitting admin, and demoting there would be a real regression.
  **The wake-up ends any open officer term too** (#805). Effective-admin (#202) grants admin for
  any open `officer_terms` row whatever `club_role` says, and deactivation closes a term no more
  than it clears a role — so a membership that lapsed while holding office used to come back a
  full admin through the term, with `CONVERT_DEMOTED_MESSAGE` saying the access had been removed.
  Convert now closes those terms in the same transaction (`closeOpenOfficerTerms`, the exact
  inverse of the seam `guards.ts` grants from), reports them as `closedOfficerPositions` driving
  `CONVERT_OFFICER_TERM_CLOSED_MESSAGE`, and records them in the `member_add` detail. **This is
  not convert vacating a live office:** everywhere the GATE and the AGENDA look, the office was
  already vacant — `currentOfficersForClub` skips an inactive holder, so the printed agenda showed
  the position as Open, and `loadOfficerSeats` filters on `status = 'active'`, so the COT seats
  never listed them — and what the wake-up silently did was REINSTATE it on a row Person dedup
  chose (#561). Not every reader, and the difference is visible: `currentOfficersByMember` (roster,
  member profile) and `getOnboardingChecklist` are status-unaware, so a lapsed President HAS been
  rendering as President on the roster, and the checklist's "Assign officer roles" row goes from
  complete to incomplete for a club whose only open term was that one. Both movements are the
  correct direction. Scoped to the wake-up branch only: reuse of an ALREADY-ACTIVE membership
  never reaches it, so a sitting President who is deduped keeps their office. **Nothing reverses it, and nothing has to:** undo refuses any
  membership carrying an `officer_terms` row open OR closed, and terms are closed rather than
  deleted (#100), so every conversion this touches was already un-undoable before the close and
  still is. The remedy is the member edit form's office checkboxes, which the notice names —
  though `applyImportMembers` re-opens a term from a members CSV that still names them, silently
  and with no activity row (#819).
  `guest-convert-privilege.integration.test.ts` pins all of it in the gate's own terms, including
  that coupling.
- **Orientation** (#940) — a Membership's first-weeks checklist on the member's dashboard,
  five items: **choose a path** (any live `path_enrollments` row for the Person), **schedule your
  Ice Breaker** (any speaker slot assigned to the Membership), **take a supporting role** (any
  non-speaker slot), **set up Base Camp**, and **get a mentor** (#939: an ACTIVE **Mentorship**
  with focus `new_member`; once ticked it names the mentor with their contact). All but Base
  Camp are DERIVED from records the club already keeps, past or future, and a slot in a
  **cancelled** meeting counts for nothing. Base Camp is the one **self-tick**
  (`members.basecamp_setup_at`), allowed because nothing is suppressed by it (the
  no-unverifiable-ticks rule, `src/lib/role-duties.ts`). The derivation is pure, in `src/lib/orientation.ts`, for mentorship (#939) and the VPE stalled view (#942) to reuse.
  A Membership is **in orientation** when `members.orientation_started_at` is set, and the
  checklist shows until every item is done or the member dismisses it ("I'm all set",
  `orientation_dismissed_at`, permanent). **Who starts in it** (maintainer decisions): a
  Membership INSERTED after migration 0102 through the column's `DEFAULT now()` — convert-to-member
  and the roster's one-row **Quick add** (which sends `startOrientation: true` to
  `bulkImportMembers`). Everything else sets an explicit null: memberships that existed before
  0102, a **roster CSV import** and a **pasted bulk roster** (both bring in long-standing members;
  the bulk fn treats an OMITTED flag as null, so a stale tab fails safe), and the **founding admin**
  a new club is provisioned with, chartered or not. Reusing an existing Membership (a convert that
  reactivates a lapsed one) inserts nothing and keeps what it had. "Choose a path" counts only
  LIVE (non-archived) enrollments. An **admin can start it** for any ACTIVE member from the member
  page (logged as `member_edit`), and starting it again re-shows a checklist the member had
  dismissed. The member's tick and dismiss write only their OWN row, resolved from the session;
  nobody can tick or dismiss for someone else. Adding the fifth item re-showed the checklist to
  members still in orientation who had finished the first four (intended; veterans, with
  `orientation_started_at` null, never see it).
- **Mentorship** (#939, `mentorships`) — a pairing of two Memberships of the SAME club: a
  **mentor** helping a **mentee**. Optional **focus** (`new_member`, `contest`, `leadership`,
  `other` with free text), `started_at`, and `ended_at` (null ⇒ **active**; an ended pairing is
  kept as history and disappears from both dashboards). Nothing else is tracked: no check-ins,
  no notes. A member may have several active mentors and a mentor several mentees; the same
  mentor, mentee and focus may be active only once (a partial unique index), and a member cannot
  mentor themselves (a CHECK). **Admins** create, end and re-focus pairings, only between two
  ACTIVE members of the club (the write path checks both), each logged as `member_edit`. **Willing
  to mentor** (`members.willing_to_mentor`) is the member's own flag, set from their dashboard,
  so the VP Education can see who is available; it approves nothing. Visible in-app only, to the
  mentee, the mentor and admins, and on no public page; each party sees the other's contact, the
  same contact any club member already sees on a member page. **Not the charter club mentor:**
  a **Club mentor (charter)** (`club_charter_helpers.role = 'club_mentor'`, #1043) is an
  experienced Toastmaster, often from outside the club, assigned to a CHARTERING CLUB as a whole.
  The two share no table, row or label, and nothing converts one into the other.
  A **member merge** (`collapseMemberships`, which `mergePeople` also uses) keeps pairings on the
  keeper: a pairing between the two merged memberships is dropped (it would be self-mentoring),
  an active one duplicating the keeper's (same other member, same focus) is dropped in favour of
  the keeper's, and everything else, ended history included, is re-pointed. When the dropped
  duplicate is an `other`-focus pairing with different free text, the absorbed pairing's text is
  lost and the keeper's stays. A pairing **counts** (shown on dashboards, ticks "get a mentor",
  keeps a mentee off the unpaired list) only while BOTH parties are active members: deactivating
  one leaves the row untouched and dormant, and reactivating restores it, while an admin cannot
  create or re-focus a pairing with an inactive party.
  **Mentor bio and Find a mentor** (#945): `members.mentor_bio`, 1-500 characters or null, is the
  mentor's own short bio, written only by the member from the Mentoring card (shown while "willing
  to mentor" is checked, and kept when it is unchecked) and shown ONLY on **Find a mentor**
  (`/mentors`). That page lists the club's ACTIVE willing members other than the viewer, by name,
  each with the bio and how many people they mentor now (active pairings, any focus, both parties
  active). There is no cap: a full mentor turns "willing" off. Every active member of the club may
  browse it; it is never public and carries no contact details. A **mentor request**
  (`mentorship_requests`, #945, flow #1209) is a
  mentee's pick of a mentor: `status` is `pending`, `accepted`, `declined` or `withdrawn`, with
  the `focus` the mentee chose (default `new_member`), ONE pending request per mentee (a partial
  unique index), and decided requests kept as history. A member asks a LISTED mentor of the same
  club from Find a mentor; the mentee may withdraw while it is pending. The mentor, or an admin
  for them, accepts or declines; the actor's right is re-checked under the club write lock.
  Accepting creates the pairing (`mentorship_id`, or links the identical active one an admin
  already made) and is refused while either party is inactive; declining writes only the request,
  and an admin may decline one whose party went inactive. The app sends nothing: the mentee gets
  a draft to send the mentor, and the mentor a "say hi" draft for a mentee paired in the last 14
  days. A member merge keeps requests on the keeper like pairings: a request between
  the two merged memberships is dropped, and when both have a pending request as mentee the
  absorbed one becomes `withdrawn`. The merge keeps the keeper's bio, else the absorbed one's.
  Undoing a guest conversion refuses when the membership has any request, as for a pairing.
- **`club_memberships`** — legacy auth-only link (signed-in `user` ↔ club) that today still
  resolves `club_role` in the auth path; being absorbed into Membership (ADR-0008, follow-up
  to #64). Not the roster.
- **Officer position** — a Person's elected club job on a Membership, drawn from the standard
  Toastmasters club officers: President, VP Education, VP Membership, VP Public Relations,
  Secretary, Treasurer, Sergeant at Arms, Immediate Past President. A structured enum
  (`src/lib/officers.ts`) replacing the old free-text `office`; in-app editing is authoritative
  (CSV import only fills empties). Distinct from `club_role` (permission) — though President /
  VP Education *default* a linked account to `admin`. See #63.
- **Officer term** (`officer_terms`) — the source of truth for who holds which office (#100):
  one row per office a Membership holds, over a span (`term_start` … `term_end`). A Membership's
  **current office(s)** are DERIVED as its open terms (`term_end IS NULL`) — it may hold several
  concurrently (e.g. Secretary + Treasurer). Removing an office closes its term (sets `term_end`),
  retaining it as history (officer recognition / term reporting); rows are never deleted on
  removal. Replaced the single `members.officer_position` column. See #100.
- **`club_role`** — the app **permission** on a Membership: `admin` (may create/edit meetings,
  manage roster/roles) or `member`. Bound to the sign-in account, enforceable independent of
  roster metadata; defaulted from Officer position but stored explicitly (ADR-0008). (`vpe`
  was a third value that behaved identically to `admin`; it collapses into `admin`.)
- **Superadmin** — a **platform-level** capability (`user.is_superadmin`), ORTHOGONAL to `club_role`
  and layered on top of club membership (a superadmin still earns per-club admin rights the normal
  way). Provisioned, not self-serve: reconciled two-way from the `SUPERADMIN_EMAILS` env allowlist
  (case-insensitive) on every sign-in — adding an email grants on next sign-in, removing it revokes;
  unset ⇒ nobody (fail closed). Enforced by `requireSuperadmin` (a separate guard — it does NOT
  bypass `requireClubRole`; no ambient cross-club access). Surfaced by `getAuthContext.isSuperadmin`.
  See ADR-0016 / #183. (Console UI #182, impersonation #185.)
- **Impersonation session** (`impersonation_sessions`) — a superadmin's time-bounded, single-club
  grant to a club they aren't a member of (ADR-0020 / #185, #246). The durable audit record of
  cross-club access, and the ONLY thing that grants such access. Not ambient: no active session ⇒
  no access. Starting one forces the club active in `getAuthContext` (rendering a persistent
  banner) and writes a start entry to the club's activity feed. Two `mode`s:
  - **`read_only`** — "View as this club" (60-min TTL). Consulted only by the read-access guards
    (`requireClubViewAccess` / `requireClubAdminView`, used by GET server fns); the mutating guards
    resolve real memberships only, so read-only holds **by construction** — a superadmin with an
    active read-only session passes the read guards but still fails `requireClubRole` /
    `requireMembership`. Start logs `superadmin_viewed`.
  - **`read_write`** — "Act as admin" (#246; 15-min TTL, a required `reason`). The **deliberate
    inversion**: the mutating guards ALSO honor an active read-write session as a **memberless
    effective-admin** (`requireMembership` / `requireClubRole` return a synthetic admin with `id:
    null`; no roster row is created), so the superadmin can do anything a club admin can. Every
    write is attributed to the real superadmin via `activity_log.impersonated_by` (with
    `actor_member_id` null), stamped by `logActivity` from a request-scoped marker the guards set.
    Start logs `superadmin_acted` with the reason. The banner turns danger-styled ("changes are
    live").
- **Provisioned onboarding** — a new club is created only by a **superadmin** through the
  console (`/superadmin`, #182), never self-serve: one atomic transaction writes the club (unique
  number + derived slug) + the 9 standard role definitions + a first admin (a Person with
  `user_id` NULL and an `admin` Membership); the admin's account links on their first sign-in
  (#188), and their email is editable in the console only while still unclaimed. See ADR-0016.
- **Dues period** — a club-defined membership-billing window (`dues_periods`): a `label`, a
  `due_date`, and an optional `default_amount_cents`. Periods are DATA, not a hardcoded cadence,
  because clubs bill differently (annual, semi-annual, custom); the default is semi-annual with the
  Toastmasters Apr 1 / Oct 1 renewal presets one click away. The **active** period (the Treasurer
  view's default) is the one whose window — its own `due_date` up to the next period's — contains
  today, else the nearest upcoming. Managed by the Treasurer (a club `admin`). See ADR-0017 / #206.
- **Dues status** — a member's payment state for a period (`member_dues`, keyed on
  `(membership_id, dues_period_id)`): `paid` or `waived`. **Unpaid is the ABSENCE of a row** — the
  table is never pre-seeded, so a member owes a period exactly when they have no `paid`/`waived`
  row for it. A **full-year** pre-payment is two `paid` rows (this period + the next) sharing one
  `paid_at`. **Overdue** = an active member owing a period whose `due_date` has passed (full-year
  payers are excluded for free). Amounts are integer cents, optional. Deliberately DECOUPLED from
  Membership `status`: no dues action ever changes roster/renewal state. See ADR-0017 / #206.
- **Meeting** — a single club session (`meetings`) with a date, theme, and word of the day.
  Its `status` follows a lifecycle: `scheduled → completed` (admin **Complete**, only on/after
  the meeting date) and `completed → scheduled` (admin **Reopen**, any time). A **completed**
  meeting is **locked** — read-only, every agenda mutation is rejected server-side and shows a
  "This meeting is locked." banner. Speech-delivered stays date-derived (ADR-0009). Completing a
  meeting also force-closes any open **Digital vote** session (#510). See ADR-0012.
- **Meeting phase** — a *separate axis* from `status`, and UI-only: `upcoming` / `today` /
  `completed` (`meetingPhase`, `src/lib/meeting-lifecycle.ts`, #541), at club-local day
  granularity. It re-weights the meeting view's chrome — which action is primary — and never
  grants or removes a SERVER-side capability. What it does do is SWITCH one surface's job. The
  officer's attendance panel is one component in every phase but not one tool:
  `panelMode = phase === "upcoming" ? "plan" : "roll"` is the only place that choice is made (one
  expression in `club.$clubId.meeting.$meetingId.tsx`, pinned by
  `attendance-panel-wiring.guard.test.ts`), so phase `upcoming` writes RUNGS
  (`meeting_attendance_plan`) while `today` and `completed` write the RECORD (`meeting_attendance`)
  — see **Attendance / Presence**. Phase still gates the plan half outright
  (`showPlanPanel = runsThisMeeting && phase === "upcoming"`, v1.15.0.0): there is no rung-writing UI
  on meeting day even though `setPlannedAttendance` still accepts the write. Before v1.20.0.0 that
  left the later phases with no panel at all. The overlap is deliberate but confusing: a meeting
  whose day has passed that nobody pressed **Complete** on is phase `completed` while its
  status is still `scheduled`, unlocked, and an admin may still edit it. Phase `completed` ≠ locked.
- **Role definition** — a club's template for a fillable role (`role_definitions`), e.g.
  Toastmaster of the Day (TMOD), Speaker, Evaluator, Table Topics Master, General Evaluator
  (GE), Timer, Ah-Counter, Grammarian, Vote Counter. Carries `default_count`, `sort_order`, and
  `enabled` — false means new meetings generate no slot for it (a "skeleton crew" club retiring
  a role it doesn't run); already-generated slots are untouched. See #368.
- **Role name vs role key** — a club renames any role freely (`role_definitions.name`, via
  `updateClubRole`); identity lives in `role_definitions.key`, the immutable snake_case handle
  for one of the 9 standard roles (`ROLE_TEMPLATE`), NULL for a club-invented one. Agenda beats
  bind to roles by `key` (`matchesRole`), so a rename never breaks the binding — and every
  surface DISPLAYS the club's own `name`: the roster, the projected legend, and every row of the
  printed run sheet. Our canonical name survives in one spot only, a beat for a role the club
  runs none of, where there is no club name to read. **Three roles' PERMISSIONS key off it too** —
  the TMOD's self-serve agenda editing and planned-attendance panel (ADR-0010 / #576), the
  Grammarian's Word-of-the-Day edit (#296),
  and the Vote Counter's control of the digital ballot (#510, see **Digital vote**) — so a rename
  never moves a capability and a club-invented role that merely *sounds* like one never gains it.
  See #367 / #368 / #445 / #464 / #510.
- **Role duty** — a pre-meeting job a role's holder owes, resolved from the same
  `role_definitions.key` (`dutiesForRole`, `src/lib/role-duties.ts`). Exactly three exist: the
  TMOD owes the meeting **theme**, the Grammarian owes the **Word of the Day**, and a speaker
  (`speaker`, or a contest `contestant_prepared`) owes their **speech details**. Each carries a
  `done` predicate over a plain caller-supplied context — never a db handle — so the checklist
  and the nudge draft ask ONE question and cannot disagree about whether a job is finished. (A
  reminder email used to ask it too; ADR-0028 removed reminders, #902.) A NULL key falls back to
  an **exact** canonical-name match, never a prefix, for the #464 reason the entry above gives. **Every other role owns ZERO duties** and gets
  `ROLE_CONFIRM_PROMPT`, which deliberately has no `done`: their prep is real but nothing records
  it, and an unverifiable self-report must never be able to SUPPRESS a nudge. No consumers yet —
  #667 (nudges), #665 (personal confirm page) and #666 (theme / Word-of-the-Day subroutes) land
  behind it, and the composite helpers all three need are recorded in TODOS.md. See #660.
- **Role slot** — one concrete, claimable agenda row for a meeting (`role_slots`). Generated
  from role definitions when a meeting is created. THE source of truth and history — see
  ADR-0005. A slot is `open`, `claimed`, or `confirmed`.
- **Claim / release** — a member takes (`claimSlot`) or gives up (`releaseSlot`) a slot.
  Claiming a speaker slot captures a **Speech** (or leaves it TBA to attach later).
- **Cover request** — a member-driven handoff of their OWN role (`slot_cover_requests`, #1438).
  The member releases the role (`releaseOwnSlotForCover`, refused for anyone but the holder) and
  the slot goes back to `open`, so the ordinary fill-blank claim works unchanged and nobody takes
  a role someone else holds. The row records who left, when, whether they are finding cover
  (`finding_cover`) or the role was simply dropped (`dropped`, also written by a late "Can't make
  it" under 48h away), who covered it, and what the release wiped (`prior_*`, so Undo restores it
  exactly). **The app suggests and drafts; the member sends** (ADR-0028): it offers up to five
  names, never their contact, and writes the message, and the member shares it from their own
  phone. `finding_cover` turns into `dropped` at 06:00 club-local on the meeting day, derived and
  never written. Every writer that fills an open slot closes the request
  (`closeCoverRequest`). A roll Absent release does not create one.
- **Speech** — a prepared speech a **Person** owns (`speeches`): title, optional introduction,
  Pathways path/project/level, and min/max minutes. Durable and independent of the schedule —
  a speaker slot *references* one via nullable `role_slots.speech_id` rather than embedding it,
  so reassigning or rescheduling a slot never destroys the speech. Person-owned and *club-less*
  (a delivery's club comes from the slot it's attached to). Replaces the old slot-bound
  `speaker_details`. Scheduling state (unscheduled / scheduled / delivered) is **derived** from
  slot linkage, not stored. `title` is `NOT NULL`, so "no title decided yet" is stored as the
  literal **`TBA`** sentinel; `isRealSpeechTitle` (`src/lib/speech-title.ts`) is the one answer to
  "has this speaker actually named their speech?", shared by the write path (`normalizeSpeech`) and
  every reader, because a plain non-blank check reads the app's own placeholder as a finished
  speech. See ADR-0009 / #79 / #660.
  **Exactly one owner** (#1046): a Person (`person_id`) OR a **Guest** (`guest_id`), held by the
  `speeches_single_owner` CHECK. A guest's speech is a visiting Toastmaster's, from imported
  history; it has a NULL `person_id`, so every reader that means "a Person's speeches" filters
  `person_id IS NOT NULL` (or reaches speeches through a Person, which excludes it anyway). It never
  counts toward Pathways progress, a member's speech log, a Person merge, or DCP, and it is not in
  the reschedule pool. The club export lists it in `speeches.csv` with `speaker_type = guest`.
- **Imported history** — a club's past records brought in from another tool (epic #1054; the
  source today is `easy_speak`, the `import_source` enum). Two tables hold the bookkeeping, both
  cascading from the club. `club_imports` keeps each uploaded bundle RAW for good (`bundle` jsonb,
  `bundle_sha256` unique per club, `applied_at` NULL until applied), so an import can be re-read
  without asking the club to export again. `import_refs` maps a source id to the row it became,
  keyed `(club_id, source, kind, source_id)`, so a re-run UPDATES rather than duplicating;
  `kind` is text validated by `IMPORT_REF_KINDS` (`src/lib/import-refs.ts`) rather than a pgEnum,
  so a new kind needs no migration, and `target_id` is deliberately not a foreign key because it
  points into a different table per kind. Applying one logs a single `history_imported` activity
  row. `meeting_attendance.mode` (`in_person` / `online`, NULL = not recorded) arrived with it.
- **Minutes** — the post-meeting *record of what actually happened*, distinct from the agenda
  (the plan). Not its own table: the `meetings` row is the header, and the record is the three
  child sets below (attendance, Table Topics speakers, awards). Admin-authored on the meeting
  view; members see it read-only, and only once the meeting is `completed`. Editable through and
  after completion — **not** covered by the ADR-0012 lock. Exportable as a PDF. See ADR-0014 / #152.
  One of the three is no longer authored HERE: since v1.20.0.0 attendance is recorded in the
  attendance panel's roll mode, and the Minutes card holds no attendance control at all — an admin
  gets a one-line pointer to the panel, and a member who cannot edit gets `AttendanceRecord`, the
  read-only counts plus every member's status. Two recorders for one row is how a club ends up
  present on one screen and absent on another; `absorbed-surfaces.guard.test.ts` fails if
  `meeting-minutes.tsx` names `setAttendance`, `addMinutesGuest` or `removeMinutesGuest` again.
- **Attendance / Presence** — per-meeting record of who was there (`meeting_attendance`), the
  RECORD half of the plan-vs-record boundary in **Planned attendance** below. A member's presence
  status is `present` / `absent` / `excused`; the column defaults `absent`, but **no row at all is
  the fourth state — "unmarked"** (#218), and a role slot never infers presence (`hasRole` on the
  payload is informational only; the "pre-filled to `present` for anyone holding a role slot" rule
  this entry used to state was removed). **Guests** present are added to the same record (present by
  definition — no absent/excused). Rows reference a member **or** a guest, never both (XOR check
  constraint, like `role_slots`). See ADR-0014 and its v1.20.0.0 amendment.
  **Where it is taken:** the officer's attendance panel in **roll** mode, from phase `today`
  onward, by a signed-in club `admin` or a read-write impersonation session
  (`showRollPanel = effectiveCanManage && minutes.canEdit`) — note the TMOD arm that reaches plan
  mode does NOT reach roll, since `showRollPanel` is deliberately not built on `runsThisMeeting`.
  `buildRollPanel` (`src/lib/roll-panel.ts`) is the derivation, a SIBLING of `buildPlanPanel` rather
  than a flag inside it, and rows sort alphabetically because a register is read down and plan
  mode's chase-worthy-first order would reorder the list under the officer's finger.
  Three properties are worth knowing before touching it. A row carries a recorded `status`
  **or** a dashed `suggestion`, never both — `coming → Present?`, `not_coming → Excused?`,
  `reached_out → nothing` — which is what makes a plan physically unmistakable for a record (the
  guard against #548); a suggestion writes nothing and counts as `unmarked` until it is tapped.
  Roll mode deliberately IGNORES the completed-meeting lock (`writesLocked = roll ? false : locked`)
  because correcting a mis-marked member days later is a normal club task and Reopen would otherwise
  be the only route; the server never gated on `status` either — `setAttendance` checks the club
  `admin` role and `assertAttendanceRecordable` (has the meeting DAY arrived), and nothing more.
  And a member who has since LEFT the roster still appears, twice over: `loadMinutes` returns the
  active roster ∪ any member with a saved row, and `deriveRollRoster` appends the same rows
  client-side tagged `departed: true` (they skip the contact affordance — a `departed` row carries no
  phone or email, and "No contact on file" is advice for an ACTIVE member and noise for someone who
  has gone, which a null-check at the render site cannot tell apart).
  Three more things about roll mode are easy to miss. **Guests are added and removed here too**
  (`AttendanceGuestsGroup`), picked from the club's own guest list with the ones already present
  filtered out, so a repeat visitor stays one `guests` row instead of three; their add/remove ride the
  same queue ops as a member's status. **Contact affordances vanish for EVERY roll row once the phase
  is `completed`** (`hideContact = roll && phaseCompleted`), which is a different rule from the
  `departed` tag — nobody is being chased about a meeting that is over. And **the message copy
  changes**: on meeting day a row's nudge uses a fourth `NudgeMode`, `arriving` — "we've started our
  `<date>` meeting, are you on your way?" — because asking whether someone *can* make a meeting that
  has already begun is the wrong question. That copy reaches a member and is in no other doc.
  What a MEMBER is told about their own attendance reads this record, never their plan — that
  confusion was #548. `MeetingPersonalStrip`'s `myAttendance` is three-valued on purpose:
  a status gives one of three sentences (including "You were excused from this meeting."), `null`
  means a session exists and nobody recorded a row, and `undefined` means there is no session to
  resolve "my" against. Both of the last two render NOTHING, because guessing was the bug.
  Separately, roll writes go through the **Offline write queue** below
  — the panel is used standing up in a hall, so the queue, not the server, is the write channel.
- **Planned attendance** — where the outreach for an UPCOMING meeting got to, one row per
  (member, meeting) in `meeting_attendance_plan` carrying `reached_out` | `coming` |
  `not_coming`. **Row absent = "no answer"**; there is no fourth value, because a row meaning
  "nothing is known" is one every reader has to remember to ignore. Deliberately NOT
  **Attendance / Presence** above: that is the RECORD written after the meeting, and a plan must
  never be storable as a record. It replaced two presence-means-true tables
  (`member_availability`, `meeting_outreach`) that answered overlapping questions, could
  disagree, and between them could not express "she replied, she's coming" — so `not_coming` is
  now the ONLY encoding of unavailable, and row presence answers nothing. Consequence for
  readers: filter on the STATUS, never on the row existing. `reached_out` is the private record
  of having asked, kept from MEMBERS rather than from everyone who runs the meeting; `coming` and
  `not_coming` are the member's own answer and are self-serve.
  Since #663 a `not_coming` written from the MEETING PAGE can also free every role slot the member
  holds on that meeting, in the same transaction — so the rung is no longer confined to this table.
  It is opt-in on the request (`releaseHeldRoles`, default false, so a client loaded before that
  deploy still gets the plain rung write), it is withheld from a self-asserted Toastmaster acting on
  someone else's row, and it is refused once the meeting is over. The seam is
  `attendance-decline-logic.ts`; `setAvailability` (the season grid's own toggle) still writes the
  rung and releases nothing.
  All three rungs are STORED values;
  since v1.19.0.0 the officer's rail also DERIVES one, and the two must not be confused.
  `buildPlanPanel` (`src/lib/attendance-panel.ts`) resolves a DISPLAY status per member: an
  explicit `coming` / `not_coming` wins, because their own word outranks anything inferred; else a
  **confirmed role slot** on this meeting reads as `coming` with the row flagged `assumed`; else
  the stored `reached_out`, else nothing. It writes NOTHING — the table still has no row. The rail
  and roll mode share the rule (`resolveEffectiveRung`, fed by `buildPanelRoleMap`, #664), so the
  panel's two modes give one answer to "who is coming". The inference is deliberately
  CLIENT-SIDE: the seam's readers (`listComingForMeeting`, `listPlanForMeetings`) report stored
  rungs only, so the rail's coming COUNT is a superset of theirs and a server consumer asking "who
  is coming" gets the narrower answer. Two properties hold it together. A derived
  Coming must never render identically to an answered one, which is what `assumed` carries to the
  row; and ranking a confirmed slot ABOVE `reached_out` is load-bearing rather than cosmetic — a
  confirmed member has no plan row, so messaging them inserts `reached_out`, and ranked the other
  way an officer would watch the Toastmaster they just confirmed fall from Coming back to Asked.
  On the meeting payload that boundary is
  TWO arrays rather than one filtered at each consumer: `plan` (the whole ladder,
  admin-only) feeds the attendance panel, and `answeredRungs` (`coming` / `not_coming` only,
  public) is what the personal strip reads to show a member their OWN answer. The server cannot
  resolve "my" — the viewer is known only on the client, since the anonymous roster pick is the
  dominant identity here — so the public array must never carry `reached_out` in the first place
  (v1.15.0.0). The meeting's Toastmaster reads the same ladder through a THIRD path (#576):
  not the payload, but `getTmodPanelData`, which verifies a self-asserted member id against the
  meeting's TMOD slot. Deliberately separate, because widening the payload's `canManage` gate to
  accept a client claim would put the private rung behind a forgeable flag on the array every
  anonymous visitor already receives. That reader splits its two halves by TRUST: the ladder and
  member NAMES ride the self-asserted claim (names are already public), but phone and email need a
  real SESSION whose own membership is the Toastmaster. The claim is not a secret — the id ships
  as `assigneeId` on the public payload and the roster picker hands any visitor any id — so an
  anonymous Toastmaster plans attendance with the drafts dark and signs in to message. See
  `getPublicMeetingByKey`: "The soft honor-system gate on `/club/:clubId` must never carry PII." Reached
  through one seam (`src/server/attendance-plan-logic.ts`), which owns actor attribution and the
  predicates that stop one rung overwriting another — but NOT the archive gate or the write
  ladder, which live in the callers. See the 2026-08-11 spec.
  Since v1.20.0.0 the same panel has a second mode that writes the RECORD instead
  (**Attendance / Presence** above), so the plan now has a consumer downstream of itself: a rung is
  what roll mode SUGGESTS on meeting day. Two things not to assume about that. The seam is
  untouched by roll mode (`attendance-plan-logic.ts` has zero changes in v1.20.0.0), and the
  DERIVED `assumed` Coming reaches roll through the same `resolveEffectiveRung` (#664): a
  confirmed role-holder who never replied reads `Coming · assumed` in the rail on Monday and gets
  a muted dashed `Present?` on Wednesday, flagged `suggestionAssumed` and announced as "their
  confirmed role suggests". Still a suggestion — nothing is recorded until the officer taps it.
- **Table Topics speaker** — an impromptu participant who answered a Table Topic
  (`table_topics_speakers`), captured as an ordered list of member-or-guest (XOR) + optional
  topic text. Distinct from the **Table Topics Master** role (the role definition that runs the
  segment). See ADR-0014.
- **Table Topics window** — the club's own speaking limits for the Table Topics segment
  (`clubs.table_topics_min_seconds` / `_max_seconds`, #443), in SECONDS because the rule a club
  states is "2:30" and float minutes would round it. **Both columns or neither**: either NULL
  means the club has stated nothing and every surface falls back to the standard 1–2 minute
  window. `#/lib/table-topics-limits` owns the fallback and all four derivations
  (`hasTableTopicsLimits`, `resolveTableTopicsMarks`, `formatTableTopicsTiming`,
  `formatTableTopicsWindow`); nothing re-derives them locally. Since #679 the invariants are also
  a DB `CHECK` (`clubs_table_topics_window_check`), so a script writing directly cannot store a
  half-stated, inverted, negative or over-ceiling pair.
  Two things about it are easy to get wrong. **The window is a CLUB rule, not per-meeting data.**
  Materialising a meeting's agenda template freezes the marks into
  `meeting_template_beats.mark_*`, and until #679 that snapshot was what rendered — so a club that
  edited its window afterwards kept the old numbers on the agenda while the Timer's printed role
  sheet, which reads the live columns, printed the new ones. `refreshTableTopicsMarks`
  (`agenda-template-rows.ts`) now re-derives that ONE row at render, applied at the two seams that
  hold a club (`resolveAgendaRows` and `loadAgendaDraft`); the agenda editor shows that row's
  window as read-only clock text, with a link to Club settings, rather than accepting an edit the
  render path would discard.
  **WHICH row is a stored fact, not a guess** (`meeting_template_beats.club_governed`, #683).
  `materialiseRunOfShow` marks exactly one beat, a partial unique index holds it at one per
  template, and `isTableTopicsSegment` is a read of that column. It used to be inferred from the
  row's own contents — the role key plus all three marks present — and the marks are the officer's
  field: the run of show gives THREE beats `table_topics_master` (the segment, the Best Table
  Topics vote, the GE hand-off), so timing the vote row made it start matching and the refresh
  overwrote it, on a row nobody was editing, with no way back. The editor now offers both doors on
  that row — "Use a different window for this meeting" and "Follow the club's Table Topics window"
  — so a per-meeting override is a deliberate choice rather than an accident, and `isClubGovernable`
  is the one predicate saying which rows may be offered it. **And the cap is a hard one, unlike a speech's.** A club that states
  its own window gets no ±30s qualifying grace — but the surfaces say so in two shapes, and only
  one of them is that sentence. The STANDARD deck projects `formatTableTopicsTiming`'s
  "1:00 minimum · 2:30 maximum · 2:31+ disqualified", and is its only caller; the TEMPLATED deck
  (`beatTimingText`) and the Timer's printed role sheet (`standardTimingRows`) both print
  `formatTableTopicsWindow`'s bare span "1:00–2:30" in the cell where a speech row shows its
  graced one. The graced form survives only for a club that has stated nothing, including on the
  committed blank role sheets, which serve every club and so cannot adopt one club's rule.
- **Award** — a meeting's ribbon winner (`meeting_awards`): Best Speaker, Best Evaluator, or Best
  Table Topics, each an optional member-or-guest (XOR). Set directly by an admin, or confirmed by
  the Ballot Counter from a **Digital vote**. See ADR-0014. The MCP `set_awards` tool writes through
  the same row helpers as the minutes (`upsertAwardRow`, `deleteAwardRow`) and cannot record a write-in.
- **Digital vote** — the QR-reachable public ballot (#510) for Best Speaker, Best Evaluator and
  Best Table Topics, run by whoever holds the meeting's **Vote Counter** slot (the "Ballot
  Counter" in the UI — the third capability role, see **Role name vs role key**). A **vote
  session** (`meeting_vote_sessions`, one row per `(meeting, category)`) is the open/close window:
  `closed_at IS NULL` means open, and re-opening a closed vote clears it on the same row rather
  than inserting a second one. A **ballot** (`meeting_votes`) is one vote per voter per category —
  member-or-guest voter XOR, member-or-guest candidate XOR — enforced by a pair of plain
  (non-partial) unique indexes, so re-voting inside an open window upserts the pick instead of
  duplicating. The Ballot Counter alone sees the running count; everyone else sees only that a
  vote is open. Nothing writes `meeting_awards` automatically — the Ballot Counter taps the winner
  in, the same table the minutes and printed awards beat already read. Completing a meeting
  force-closes any open vote session. A guest may vote only after joining THIS meeting's ballot
  (`meeting_ballot_guests`, a `(meeting_id, guest_id)` link) — a guest id from any other surface
  (the guest book, an officer's manual add) is not itself a ballot identity, which is what bounds
  the public per-meeting guest cap to actual ballot joins rather than `guests` row inserts.
  Reached from a QR on the present-mode vote slides and all four printed agenda layouts, or
  directly at `/club/:clubId/meeting/:key/vote`. See
  `docs/superpowers/specs/2026-08-08-digital-voting-design.md`.
  **Two switches turn it off (#770)**: the club's `digital_voting_enabled` (default on, set in
  Club settings) and one meeting's `digital_voting_disabled` (default off, set by a signed-in club
  admin from that meeting's Ballot Counter console — never by the self-asserted Toastmaster). A
  meeting can only switch it further OFF: a club with it off is off for every meeting.
  `isDigitalVotingOn` (`src/lib/digital-voting.ts`) is the one statement of that rule. "Off" removes
  the digital part only — no ballot QR on any printed layout or slide (every ballot URL comes from
  `ballotUrlFor`, which answers null), no vote panel in the console, the public ballot says voting
  is off, and `openVote`, `castVote` and `joinBallotAsGuest` refuse. It keeps what a paper-ballot
  club still uses: the deck's vote slides with the nominees, the agenda's "opens voting for Best
  Speaker" lines, Table Topics speaker capture, and recording winners in the minutes. Switching
  either one off closes every open vote session in the same transaction, like completing a meeting;
  votes already cast are kept, and closing a vote or reading its tally still works while off.
- **Love note (role feedback)** — an anonymous note left for a PERSON at one meeting, under a role
  label (`role_feedback_notes`, #981 / #984 / #1021): "Speaker 2", "Timer", "Table Topics speaker",
  "General".
  Two optional prompts, "What went well" and "One thing to try", at least one filled, each ≤ 500
  characters after trimming, under the norm line "Don't write anything you wouldn't say to them in
  person." The WRITER chooses the recipient (#1021): someone on the agenda (a member-held role slot
  or a member Table Topics speaker, "At this meeting") or any other ACTIVE member of the club
  ("Someone else"), then picks the role from a list — a role that person holds at this meeting, any
  enabled role of the club (unnumbered), "Table Topics speaker", or "General". The server admits the
  recipient only as a member of the meeting's club, active unless the agenda row they are named
  under is theirs (so an inactive member who held a slot can still be thanked for it), and derives
  the stored `role_label` from the chosen kind, never from text the caller sends. So a last-minute
  swap is handled by the writer choosing the person who actually did the role; a note is never
  moved afterwards. **Guests are never recipients**. Left from the public page
  `/club/…/meeting/…/feedback`, linked from the meeting page and the in-room strip while it is open.
  **Anonymity is structural**: the table has no column for the writer — no user, member, device, IP
  or guest id — and the write (`leaveFeedbackLogic`) takes none and returns only `{ ok }`, not even
  the row id. `created_at` is stored at DAY granularity (midnight UTC) and notes are ordered by it
  and then a random id, so a note's time cannot be matched to who held a phone when. The page's
  "Sent ✓" reminder lives in `sessionStorage`, so it ends with the tab rather than leaving a
  durable who-wrote-to-whom record on a shared device. A failure the caller is not meant to read
  (a driver error names columns and ids) reaches them only as a generic message
  (`publicFeedbackError`). The `role_label` is a snapshot taken at write time (a numbered slot keeps
  the number the agenda showed), and the link to the slot or Table Topics row is set only when the
  chosen role is one the recipient holds. The page's "Sent ✓" is per person. **Window**
  (`feedbackWindow`, `src/lib/feedback-window.ts`): writable from the meeting's start
  (`scheduled_at`) until three days after its scheduled end (`scheduled_at + length_minutes`), on
  the SERVER's clock; readable by the recipient from that scheduled end. A cancelled meeting has no
  feedback page, and an archived club takes no new notes (checked under the club lock) while its
  members can still read the ones they were given. **Caps**: 20 notes per recipient per meeting (across
  every label, so choosing a different role cannot get round it) and 300 per meeting, counted under the club write lock so concurrent writers cannot overshoot, and
  checked first on an unlocked read so a refusal never queues on that lock. In front of the lock, a
  process-local speed bump of 60 notes a minute per client address (a room on venue Wi-Fi shares one) (`x-real-ip`), held in memory as a
  salted hash, never stored or logged. Officers
  never see notes; the recipient reads (and, from part 2, deletes) their own. **Removal runbook**:
  v1 has no superadmin UI. On request, a superadmin verifies the note WITH THE RECIPIENT, then runs
  `DELETE FROM role_feedback_notes WHERE id = '…'` by hand. There is no report queue.
- **Disqualification** — the Vote Counter's record that a candidate cannot win one award on one
  meeting, with the reason the room is told (`meeting_candidate_disqualifications`, #723). Eligibility
  is not derivable: a speaker can have spoken and still be out, because they ran outside the
  qualifying window or never used the Word of the Day. The Timer's printed report cue already tells
  the room the first ("Anyone outside their qualifying window is not eligible for the vote",
  `role-sheet-layout.ts`); the Word of the Day is the GRAMMARIAN's sheet and club convention rather
  than printed rule. Until this the app could act on neither. It is a
  human judgement the app RECORDS; nothing derives it from timing data. A ruled-out candidate **stays
  on the ballot**, struck through and carrying its reason, and cannot be voted for — a name vanishing
  from a voter's screen mid-meeting reads as a bug, and a console-only flag leaves people spending
  their one vote on someone who cannot win. Enforcement is server-side and has exactly TWO halves, both in
  `castVote`: `isEligibleCandidate` (`award-candidates-logic.ts`) refuses a member-or-guest vote, and
  the write-in arm consults `disqualificationFor` directly, because a write-in has no derived list to
  be absent from. The hidden button is a courtesy to a phone that has polled; these two are what
  refuse. Ballots already cast are KEPT in `meeting_votes`
  and dropped on the READ side (`loadTally` splits `results` from `disqualified`), which is what makes
  undo a pure DELETE with the prior votes intact. Per `(meeting, category, candidate)` — the same
  person can be out for Best Speaker and eligible for Best Table Topics — addressed by the same three
  mutually-exclusive candidate columns `meeting_votes` uses, with two deliberate asymmetries the
  schema comment states: `num_nonnulls(...) = 1` rather than `<= 1` (both id columns cascade, so a
  candidate-less row is unreachable), and `candidate_write_in` holding the FOLDED `writeInKey` rather
  than the display spelling (so ruling out "Bob Smith" also refuses a ballot typed "bob smith", and so
  the unique index enforces "not twice" in the database). Logged to
  `activity_log` on both the set and the undo — the reason travels in `detail`, because it is gone
  from the row once undone. Deliberately NOT on the printed agenda or the projected deck: it is
  live-meeting state.
  **Gated more narrowly than open/close since #752: the ruling and its undo need a SESSION**
  (`requireSignedInVoteCounter`, `guards.ts`), where the console's other five capabilities still
  answer the account-less Ballot Counter ADR-0010 was written for. The cut falls inside the Vote
  Counter arm rather than between the four self-assert arms, and this record is why: it is the one
  capability in that set that publishes free text about a NAMED third party, and the log line above
  is the half that outlives it — the undo deletes the row and cannot delete the entry, so a forged
  ruling leaves a permanent record naming an innocent member as its author. The GRANT keeps the
  officer retry — any club admin, any elected officer with an open term, a `read_write`
  impersonating superadmin, or the Ballot Counter signed in as themselves — but the refusal copy
  (`RULING_NEEDS_SESSION_MESSAGE`, `lib/write-proof.ts`, rendered by the console in place of the two
  controls) names only the admin and the Ballot Counter, because an elected officer keeps the
  console after signing in (`canManageClub` admits them since #1383), so the copy's shorter list is
  still true for them.
- **Offline write queue** — the single write channel for a meeting's minutes record (attendance,
  Table Topics speakers, awards) on the venue wifi this product actually runs on (#176; hardened and
  made load-bearing by roll call in v1.20.0.0). One IndexedDB store
  (`src/lib/offline-minutes-queue.ts`: DB `gavelup-offline`, object store `minutes-kv`) holds two
  keys per meeting — `queue:<meetingId>`, an ordered array of `MinutesOp`s (eight variants, one per
  minutes mutation), and `snapshot:<meetingId>`, the last server state seen. What every surface
  RENDERS is `projectMinutes` (`src/lib/project-minutes.ts`): the snapshot (or the live payload when
  online) with the queue replayed over it by `deriveMinutes`, so the panel and the Minutes card
  cannot disagree about a queued tap. `projectMinutes` keeps a ONE-ENTRY memo in module-level
  mutable state, keyed on the reference identity of all four inputs — the four same-render callers
  would otherwise pay four `structuredClone`s of the snapshot per tap. Deliberate impurity in a
  `lib/` module, and safe on the server for a stated reason rather than by luck: `minutes`, `snapshot`
  and `queue` are all per-request objects, so two requests cannot key alike. The projection replays
  **even when online**, because a write abandoned at its deadline queues with `navigator.onLine`
  still true. Five properties hold it together, and all
  but the drain's ordering were written after something went wrong without them. **While a queue
  exists the queue is the only channel**
  (`if (!online || queue.length > 0) queueOp(...)`, `src/hooks/use-offline-minutes.ts`) — otherwise a
  direct write races a queued one for the same member and the OLDER answer wins on reconnect.
  **Every write has a deadline** (`ONLINE_WRITE_TIMEOUT_MS`, `src/lib/offline-write-deadline.ts`),
  applied to the online write and to each drain dispatch, because `navigator.onLine` is TRUE for a
  phone associated to an access point that routes nowhere; without it a tap hung forever with every
  control disabled and no message. Nothing is ABORTED at the deadline, so **every op must converge
  on replay** — which is why `moveTableTopics` carries an absolute destination (`toIndex`) as well as
  its relative `direction`. `toIndex` is optional only for ops already sitting in a device's
  IndexedDB from before it existed, which keep the old relative semantics; it is the one op field
  whose absence is a correctness hazard rather than a back-compat nicety, so every op minted now
  carries it.
  **The drain stops at the first failure** (`drainMinutesQueue`, `src/lib/drain-minutes.ts`) and
  leaves that op and every successor queued in order; there is no per-op retry, and retrying is the
  caller's job (automatic on reconnect, or the indicator's Retry). And **one `useOfflineMinutes` per
  meeting** — two instances own separate `draining` flags over one read-modify-write IndexedDB key,
  so `use-offline-minutes-instance.guard.test.ts` pins the caller set rather than trusting the
  optional `offline` prop. `SyncStatus` (`src/components/club/sync-status.tsx`) is what the officer
  sees: syncing, a pending count, an assertive error with a Retry, or nothing. Offline **auth** is
  still not built — see ADR-0015's amendment for what that ADR now gets wrong.
- **Pathways** — Toastmasters' education program. A **path** (e.g. *Presentation Mastery*) is
  enrolled and owned by a **Person**, independent of any club; a person may work several paths
  at once. When a path **level** is completed, the credit is attributed to *one* of the
  person's clubs — the only club-scoped Pathways concept. Base Camp exposes neither the
  completion date nor the crediting club, so both are **inferred at sync time** and stored
  write-once on `path_level_progress` as `completed_at` (first sync that witnessed `approved`
  flip false→true) and `credited_club_id` (the syncing club; first-syncer-wins). Both are null
  for levels already approved before we ever synced the enrollment — an *observed* completion,
  not a Base Camp mirror field. Consumed by DCP education-goal derivation (#245). See ADR-0022.
  A speaker's project belongs to a path.
- **Evaluator → speaker link** — an evaluator slot points at the speaker slot it evaluates
  via `role_slots.evaluates_slot_id` (self-reference). **POSITIONAL** since v1.26.0.0:
  Evaluator N evaluates Speaker N, and `realignEvaluatorPairs` (`src/server/slots-logic.ts`)
  re-derives it inside the four `slots-logic.ts` mutations that own that lineup (add speaker,
  remove speaker, move speaker, move evaluator) — which is what makes reordering the evaluator
  cards the way an officer decides who evaluates whom. Do NOT read that as "every path that
  changes a paired role's slots": `addAgendaRole` / `removeAgendaRole`
  (`meeting-agenda-edit-logic.ts`) and `applyTemplateToMeeting` (`meeting-templates-logic.ts`)
  insert and delete slots without realigning, and the template path links only its
  freshly-inserted batch — so a role added through the agenda editor that then wins
  `pickSpeakerAndEvaluatorRoles` carries NULL links until the next speaker add/remove/move
  heals them. Still **persisted, not
  inferred on read**, so the readers of `evaluates_slot_id` need no role resolution, and a
  meeting predating the rule keeps its stored answer until its next edit heals it. It replaced
  a link written once at slot creation and never re-derived, on the reasoning that the two
  roles' indices could legitimately drift apart; the drift was the bug — crossed
  "Evaluates …" lines on a reordered agenda.
- **Evaluation resource** — the official Toastmasters evaluation form for a Pathways
  project: one PDF per project, published by TI and LINKED to — never hosted, mirrored,
  cached or proxied (`src/lib/evaluation-resources.ts`). The 64-row table is **pinned by
  hand, not derived** from `pathways-catalog.ts`, which the file deliberately does not
  import so a test can cross-check the two: TI's own library disagrees with itself on 4 of
  its 73 published items — title and description name different projects — and no rule
  resolves all four correctly, only a hand audit does. A project on a **retired path**
  carries `pathways-catalog.ts`'s `(Legacy)` suffix; the one shared `normalize` function
  strips it before matching, because TI publishes only the CURRENT edition of each form —
  the UI surfaces that gap as a "current edition" note rather than silence. An
  **evaluator's** own project is usually blank; the resource they need is the SPEAKER's,
  reached through **Evaluator → speaker link** above (`evaluates_slot_id`), resolved by one
  self-join inside `loadMyCommitments` / `listMemberCommitments` rather than per row. The
  generic `8053` form is the one entry that maps to no project; `EvaluationResourceLinks`'
  `fallback` prop makes rendering it an explicit, per-call-site OPT-IN (default false) —
  unconditionally showing it would hand an unmatched or TBA project an authoritative-looking
  WRONG form. Surfaced on the project picker, all three commitment cards (`/me`,
  `/dashboard`, the public club page), and the searchable index at
  `/resources/evaluation-resources`.
- **Distinguished Club Program (DCP)** — Toastmasters International's annual club-recognition
  program: 10 standardized goals across a **program year** (Jul 1 – Jun 30). Recognition tiers
  are **Distinguished** (5 goals), **Select Distinguished** (7), **President's Distinguished**
  (9), each also requiring the **membership base** (≥20 active members OR net growth of +5). The
  President owns the club's progress. In GavelUp it's a **President-owned scoreboard** — every
  goal is hand-entered, with roster, Pathways and officer-training assists offered as editable
  suggestions rather than applied automatically. The goal catalog (labels + targets) is static
  code (`src/lib/dcp.ts`); only per-club progress is stored, and the tier/base are DERIVED,
  never stored. See ADR-0019 / #207, #245 for the education assist and #531 for the officer
  training one.
- **Program year** — the Toastmasters year, Jul 1 – Jun 30, keyed by its **starting calendar
  year** (e.g. 2026 = Jul 1 2026 – Jun 30 2027).
- **DCP scoreboard** (`dcp_scoreboards`) — a club's DCP record for one program year: the parent
  row holding the auto-snapshotted, President-editable `base_member_count` (for the net-+5 base
  test). **DCP goal progress** (`dcp_goal_progress`) is one hand-entered `achieved` value per
  catalog goal (`met = achieved ≥ target`; composite goals 9 & 10 are a 0/1 toggle). The two
  new-member goals are roster-derived (pre-filled at start from `members.joined_at` in the
  program-year window); the six education goals carry a live Pathways **suggestion** the
  President reviews and applies (#245). Stored progress remains the only thing that scores —
  a suggestion counts toward nothing until applied.
- **Education award** — the atomic unit the DCP education goals count: **one approved Pathways
  level, credited to this club, completed inside the program year**. Counted per completion,
  NOT per member — one person finishing the same level in two paths is two enrollments and so
  two awards. Levels whose `completed_at` is null (approved before this club first synced) are
  excluded and need entering by hand. Awards map onto goals as n(L1)→g1, n(L2)→g2/g3 (cap 2
  each), n(L3)→g4, n(L4)+n(L5)→g5/g6 (cap 1 each); "a Path" in the goal 5/6 wording ≡ Level 5,
  as the count-based mirror carries no separate path-complete signal. See #245 / ADR-0022.
- **Club Officer Training (COT)** — the record behind **DCP goal 9**, and the THIRD assist
  (#531). TI runs **two training periods** per program year and needs **four officers trained
  in each**. Two tables, and they are shaped differently on purpose.
  **`officer_training_periods` is a SPARSE OVERRIDE**: TI's own windows — Jun 1 – Aug 31, and
  Nov 1 – Feb 28/29 — are the defaults, derived in code from the program year, so **row absent
  = TI's window** and a club gets a correct deadline having configured nothing. A row appears
  only where an admin edited the dates because their district deviated, and
  `resetTrainingWindow` deletes it back to the default. Scoped to `(club, program_year)` rather
  than to `dcp_scoreboards.id`, because the windows must be readable BEFORE a club has started
  a scoreboard — which is exactly when the deadline reading is worth having. Period 1 starts a
  month before the program year does (Jun 1), which is TI's design, not an off-by-one.
  **`officer_training_records` is one row per `(membership, office, program_year, period)`** —
  the club's claim that this person was trained for this office in that window. Keyed on the
  MEMBERSHIP and the office rather than on an `officer_terms.id`, because a term row closes and
  reopens on re-election while the credit does not: a record survives its officer's term ending
  mid-window and their membership going inactive. `trained_on` is NULLABLE (a club often knows
  someone attended without knowing the day) and the score never reads it — the view compares it
  against the window and FLAGS a mismatch rather than voiding the claim, since TI is the arbiter.
  **The bar counts distinct trainable OFFICES with at least one record** — a direct
  transcription of TI's rule, not a proxy for it: "four club officer roles trained", with
  "credit given only for one person per officer role". A member holding two offices and
  trained for both covers TWO of the four; four members all trained as Secretary cover ONE.
  It arrived as an instruction to count distinct PEOPLE (2026-09-04), to guarantee the app
  "can only under-count, never tell a club it cleared a goal it did not", and went through a
  `Math.min(people, offices)` stage before landing here. Counting heads is wrong in both
  directions and the table is worth keeping, because each row is a real club shape:

  | Shape | TI credits | offices | people |
  |---|---|---|---|
  | 4 people, 4 offices | 4 | 4 | 4 |
  | 4 people, all Secretary | 1 | 1 | **4** — over-counts, suggested goal 9 MET |
  | 1 person, 2 offices | 2 | 2 | **1** — under-counts |
  | 2 people, 4 offices | 4 | 4 | **2** — under-counts, told the club it failed |

  Row 2 is what ruled counting heads out (reachable: the unique index is (membership, office,
  year, period) and the picker offers all seven offices to any member on purpose). Rows 3-4
  are why the people ceiling did not survive as a SECOND ceiling either — a ceiling with no
  basis in TI's rule can only subtract, and both shapes are the double-hatting small club,
  normal below ~15 members. Counting offices satisfies the original guarantee outright.
  A duplicated HUMAN is no longer a counting hazard at all: two `members` rows for one person
  on two different offices are two roles, which is what TI credits. (`members_club_person_unique`
  makes membership and person 1:1 within a club, so that state needs two Person rows;
  `collapseMemberships` merges them.)
  What this does NOT check is whether the person actually held the office recorded against
  them, which TI requires. Deliberate: a record must survive its officer's term ending
  mid-window, and the club's claim is the club's to make.
  The DISPLAY grain is different, keyed on `(membership, office)`, so a dual-office holder
  trained for one office reads as done on that seat and open on the other:
  `countTrainedOfficers` scores over offices, `untrainedSeats` displays over seats.
  **The panel's program year is not always `currentProgramYear()`.** That rolls on Jul 1 while
  period 1 opens Jun 1, so for the whole of June the open window belongs to the NEXT program
  year — `trainingProgramYearForDate` names it, and the year picker offers it. Without that the
  panel showed both windows shut in the one month incoming officers are actually trained, and
  June training recorded anyway was filed against the previous year's already-scored goal 9.
  **Seven countable offices, not eight** — `immediate_past_president` is in the enum but not in
  TI's list, so the seam refuses to record one and the count filters it out anyway (defence in
  depth: an import or raw statement cannot smuggle one in). All the rules are pure and
  client-safe in `src/lib/officer-training.ts`; the queries are `src/server/officer-training-logic.ts`;
  every server fn is admin-gated (`requireClubRole(["admin"])`, ADR-0019 §4). Goal 9 stays a
  hand-toggled 0/1 — nothing here writes `dcp_goal_progress`
  (`officer-training-wiring.guard.test.ts` enforces that), and the President applies the
  suggestion explicitly with a button that names the value it will write.
- **District** (`districts`) — a Toastmasters International district, identified by its TI number
  as text (`"39"`). One row for ever: it persists across program years while its divisions are
  redrawn. Set up by the superadmin console (#1116, part of #1115); nothing reads it for anyone
  else until #1118 and #1119.
- **Division** (`divisions`) — a district's division for ONE program year: unique on
  `(district_id, program_year, letter)`. **The program year lives only here.** Areas, area clubs,
  terms and visits inherit it through the chain, so there is no second `program_year` column to
  disagree with this one. A division may be created for the current program year or the next
  (so a June realignment can be staffed before July 1), and never for a past one.
- **Area** (`areas`) — an area within a division, unique on `(division_id, number)`. Its label is
  the division letter followed by the area number, `"C3"` (`areaLabel`,
  `src/lib/area-health-fields.ts`). **The chain is immutable:** no fn moves an area to another
  division, or a division to another district or year. July realignment is NEW rows for the new
  year; last year's areas keep their clubs, terms and visits as they were. A letter or number typo
  is fixed in place (`renameDivision`, `renameArea`); districts, divisions and areas are never
  deleted in v1 (every parent link is RESTRICT).
- **Area club** (`area_clubs`) — a club listed in an area: either a GavelUp club (`club_id`,
  with `name` and `club_number` copied from it) or a **name-only** row for a club that is not on
  GavelUp. `club_id` is ON DELETE SET NULL, so permanently deleting a club (#914) leaves the row
  as a name-only one and keeps its visits. A name-only row with a club number is offered a link
  to the GavelUp club carrying that number. **One area per club per program year:** placing or
  linking a club that already sits in another area of a division with the same `program_year` is
  refused, in one transaction that first locks the `clubs` row so two concurrent placements
  serialize; a name-only row typed with a GavelUp club's number takes the same check. The same
  club in areas of two different years is fine. **An archived club cannot be placed.**
- **Area Director (term)** (`area_directors`) — the person who holds an area's office for a span
  of time, the way `officer_terms` records an office. `ended_at IS NULL` means the term is
  **open**; the database allows one open term per area. A term is **current** only while it is
  open AND its area's division is in the current program year, which is asked in one place
  (`src/server/area-terms-logic.ts`: `isCurrentTerm`, `loadCurrentDirector`,
  `loadCurrentAreasForUser`) so the notice and the access cannot disagree. A past year's open
  term is never ended and needs no ending: the year check retires it on July 1, and the console
  shows it as "ended with 2026–27". So **a past year's area takes no new Area Director**; an
  area staffed ahead of July 1 for the next year shows its director as upcoming. `user_id` is NO ACTION, not CASCADE, deliberately:
  `deleteClubPermanently` keeps an account only when a NO ACTION key makes its delete fail, so
  permanently deleting a director's only club must not delete the director. `display_name` is
  typed by the superadmin at assignment, because `user.name` is `""` for a magic-link account and
  a director with no club has no roster name; the Area Director is found by an exact,
  case-insensitive match on a VERIFIED email.
- **Club visit** (`club_visits`) — one Area Director visit to an area club, `round` 1 or 2 (two a
  year), unique on `(area_club_id, round)`. `area_club_id` is RESTRICT: an area club with a visit
  cannot be removed, by the console or by the database. The visits UI is #1120.
- **Program-year rule (area hierarchy)** — the hierarchy has ONE program year per chain, stored as
  the starting calendar year on `divisions.program_year` (as `dcp_scoreboards` does) and read as
  `currentProgramYear()` (`src/lib/dcp.ts`) on the SERVER, never from a browser clock. Three
  things hang on it, and only on it: a division may be created for this year or the next; a club
  sits in one area per year; a term is current only in this year's division. Nothing is copied
  forward on July 1 and nothing needs a scheduled job: the year check alone changes what is current.

**Range cancel** (#1855) — one admin action that cancels every meeting between two club-local dates, both inclusive, including dates the standing schedule has not generated yet. Meetings already in the range get the ordinary cancel (roles kept, restorable); each date the rule would generate gets a meeting created already cancelled, so the top-up treats the date as taken and never fills it. It stores no range: re-running a range writes nothing, and a rule edit leaves the placeholders where they are. It previews first (a plan with a hash, shared by the app and the connector's `cancel_meetings_in_range`) and drafts a notice per meeting that had role holders; a human sends it (ADR-0028).

**Venue** — a club-level place meetings happen: a familiar name and one free-text address (at least one of the two). The club default, the standing schedule and each meeting point at a venue live, so editing its address changes every meeting that uses it, past ones included. Admin or VP Education adds, edits and archives venues (Club settings); a venue is archived, never deleted, and the club default's venue and the schedule's venue cannot be archived. Active venues' labels are unique within a club, ignoring case. A meeting's TMOD may pick any active venue of the club but never manage one (#1703, #1700).

**Room** — free text beside a venue (at most 200 characters) at each level: club default, schedule, meeting. It never exists without its venue: "No venue" clears it. Rendered after the venue's label, `Hall · Room B`.

**Meeting template** — a named bundle of a role set plus a flat run-of-show, letting a meeting
run a shape other than the club's standard night (today: **Speech Contest**).
`meetings.template_id` NULL is the standard meeting and reads the code-derived `RUN_OF_SHOW`;
a templated meeting reads `meeting_template_beats` through `resolveAgendaRows`, which builds
`AgendaRow[]` **directly** rather than going through `Beat` / `expandRunSheet` — `Beat` exists
to GATE on which roles a club runs and to FAN OUT one beat across a role's slots, and a
template needs neither.

A template's roles are COPIED into `role_definitions` with `template_id` set, because
`role_slots.role_definition_id` is NOT NULL and restricting, so a claimable contest role has to
be a real row. Copy-once: a later seed edit does not reach a club that already used the
template, exactly as editing `ROLE_TEMPLATE` never reaches an existing club.
There is no escape hatch yet — a `resync-template-roles` script is specified but not
written (TODOS.md, "Agenda templates").

**NINE readers select role definitions by club, and every one is choosing a slot source** —
`role-definitions-logic`, `meetings-logic`, `batch-meetings-logic`, `schedule-topup-logic`,
`slots-logic` (twice), `meetings.ts`'s "+ Add role" picker, and `meeting-agenda-edit-logic`
(twice, resolving the old and new definition sets when a first edit forks a shared template).
SIX of them route through `roleDefScope` / `roleDefScopeOnly`; the other three —
`meetings-logic`, `batch-meetings-logic`, `schedule-topup-logic` — inline
`and(clubId, isNull(templateId))` because they are unconditionally the STANDARD scope, each
carrying the same explanatory comment. That split is worth stating rather than rounding to
"they share `roleDefScope`", which is what this line said while the two newest readers were
inlining their own copy of the predicate (corrected in the configurable-agendas fix wave).
Leave any unscoped and every standard meeting created after a club runs one contest gains that
contest's roles, because `generateSlotRows` filters on `enabled`, not `template_id`. The two
club-scoped bulk syncs additionally EXCLUDE templated meetings from their meeting sets.

Templates are GLOBAL (`meeting_templates.club_id IS NULL`) in Phase 1. Phase 2 — per-meeting
agenda editing — has landed: see the private-copy paragraph below.
See `docs/superpowers/specs/2026-08-19-agenda-templates-design.md`.

**The seeded contest describes ONE contest, and that is load-bearing rather than a content
choice.** It shipped covering prepared speeches, impromptu speaking and speech evaluation as
three segments, and a club running one of them could not remove the other two: deleting the
contestant slots collapses their repeat blocks, but the section bands, the chair's briefings,
the break and the evaluation-prep window bind to no contestant role, so nothing an officer
could do reached them — a prepared-speeches-only club printed two phantom segments and 28
minutes of a contest that was not happening. Beats get no gating by design (Phase 1 D1), so a
template must describe an event that actually happens. One further consequence: the template
declares exactly ONE `isSpeakerRole` def, which is what makes the agenda's +/- speaker
controls able to change the contestant count at all (`pickSpeakerAndEvaluatorRoles` takes the
lowest-sortOrder speaker role, so any others are frozen at their `defaultCount`).

**`repeats_role_key` IS the once/per-holder flag — there is no separate column.** A block's row
is "once" when its own `repeats_role_key` is null, and "per holder" when the row carries its own
key (which a repeat block's binding rows must equal, per-holder rows repeating over the exact
role they name — see the configurable-agendas spec's D4). That equality is **enforced**, in two
places, because it was asserted here for a release while nothing checked it: the editor's Role
select patches both keys together, and `assertRepeatBinding` (`meeting-agenda-edit-logic.ts`)
refuses the MERGED row at the writer so a crafted request cannot author it either. The check is
keyed on `kind`, which is the part worth remembering: a NON-role row inside a block — the
contest's ballot minute, `repeats_role_key` set with no `role_key` of its own — is legal and
shipped, so "the two keys must always match" is the wrong rule and would make the seeded contest
unwritable. What the illegal row did while unenforced: it printed once per holder of the OLD
role, numbered and naming nobody, while the editor's own label read "One row". A non-repeating role beat now emits
**one row naming every holder**, where it used to emit one row per slot — the earlier shape
printed a joint activity like tallying or the timers' report once per slot-holder, double-
counting its minutes when the role held two slots (fixed by binding those two beats back to
`ballot_counter` / `contest_timer` rather than routing around the bug by leaving them roleless
or single-slot-owned).

**A templated meeting owns a PRIVATE copy of its template, since per-meeting agenda editing
landed.** `meeting_templates.meeting_id` (nullable, unique when set) is that ownership pointer.
Converting a meeting to a template deep-copies the source template's row, roles and beats into a
fresh private row scoped to that one meeting (`copyTemplateForMeeting`), so editing one night's
agenda never touches another club's meeting or the next occurrence of this one. Reverting a
meeting to the standard shape (or re-converting it to a different template) DELETES the outgoing
private copy — detached first (its `meeting_id` cleared) so the unique index never sees two rows
claiming the same meeting, then fully removed once the role_slots that referenced its
materialized `role_definitions` are reconciled — and re-converting to the same template key makes
a FRESH copy rather than reusing the retired one, which is what keeps an edited contest from
leaking into the next one. `ensureAgendaDraft` is the read/write seam: a meeting still pointing at
a SHARED (non-private) template is upgraded to a private copy on its first edit rather than
refused, returning `{ templateId, forked }` so callers know whether to re-locate a caller-supplied
row by id (unchanged) or by `sortOrder` (just forked, so ids are new). `listAvailableTemplates`
excludes private per-meeting copies from the picker in the QUERY (`isNull(meetingTemplates.meetingId)`),
not by a caller-side filter, so a club's meeting-specific agenda can never be picked as another
meeting's starting shape.

**Post-fork invariant (task-8b): a fork leaves the meeting FULLY on its own private template for
every role the template still declares, never half-migrated.** `ensureAgendaDraft`'s copy used to
move the `meeting_templates` / `_roles` / `_beats` rows into the private copy while leaving the
materialized `role_definitions` — and therefore every `role_slots` row referencing them — under the
OLD shared template, so the "+ Add role" picker (`listRoleDefinitions`, scoped to the new,
definitions-less private id) came back empty the moment a pre-deploy-converted meeting was edited
for the first time. The fork now also calls `materializeTemplateRoles` on the new private copy and
re-points THIS MEETING's own `role_slots` from the old definitions to the freshly materialized
ones, matched by `key` — or, for a definition with no key (data predating #368, or `seedClub`'s own
"Timer" fixture role), by `name` INSTEAD, a strict either/or rather than the fallback `matchesRole`
(`agenda-runsheet.ts`) uses: a keyed old definition whose key the new set lacks is left unmatched,
never guessed at by name, and a name match that is itself ambiguous (two new definitions sharing a
name — no unique index stops that) is skipped rather than picked nondeterministically. The OLD
definitions are left alone rather than moved: `role_definitions` is keyed per (club, template), not
per meeting, so a SIBLING meeting still on the shared template may still need them. A slot's own id
never changes, only its `role_definition_id`, so `evaluates_slot_id` pairings, `speech_id` and any
assignment survive re-pointing untouched. Treat "after a fork, every slot whose definition the new
template still declares is migrated to its private copy" as an invariant a future role mutator may
rely on — note the qualifier: an old definition with no match at all (key removed from the
template's declarations, or an ambiguous/no name match) is left pointing at its old, still-valid
definition rather than migrated, so the invariant is exact only for the "still declared" case.
`removeAgendaRole` (Task 8) predates this fix and deliberately does NOT rely on it, resolving which
`role_definitions` to touch via `roleSlots.meetingId` directly rather than by matching `templateId`
against `ensureAgendaDraft`'s resolved pointer, precisely because the invariant did not hold when it
was written.

The five caps in `src/lib/meeting-template-limits.ts` (200 beats / 40 roles / 20 repeat slots /
120-point labels / 400-point details) were re-measured now the editor lets a club officer, not
just the seed, decide how big a template gets. The cost curve found **no knee** across the tested
range — linear all the way to 16x the beat cap — and the worst legal all-axes-hostile template
(every cap maxed at once, emoji-heavy strings) renders in ~33-35ms against a 250ms budget. The
ceilings were confirmed, not lowered; see that file's docblock for the full curve and the fixture
construction.

Global templates reach a database from the **deploy**, not from a human: `.output/seed-templates.mjs`
runs in the Dockerfile `CMD` after migrations, beside the Pathways catalog seeder. It was a
manual script until v1.23.0.0 and production was never seeded, so "Change meeting type" offered
every club an empty picker for two releases.

**Club template / Club default agenda** (#909, #910) — a **club template** is a
`meeting_templates` row with `club_id` set and `meeting_id` NULL: the club's own agenda shape,
saved from a meeting (#909's Save as club template) or made by adopting the standard agenda. It
is never edited in place — there is no template editor (spec D14); an officer changes a meeting's
agenda and saves it back. Applying one to a meeting COPIES it into that meeting's private row
(D11), so nothing a club does to its templates later reaches a meeting already on one.
The **club default agenda** is `clubs.default_template_id` (D6): the club template new meetings
start on a private copy of, from every creation path (`generateMeetingSlots`). NULL means the
club runs GavelUp's standard agenda, and **"adopted" means exactly `default_template_id IS NOT
NULL`** (D13). Setting a default also moves each upcoming meeting still on the standard agenda —
`template_id` NULL, or a materialised copy nobody changed (`agendaMatchesStandard`, because
merely opening the editor materialises one) — but ONLY where that releases no claimed role and
drops no speech, and deletes no slot at all, open ones included (D12); every other meeting is
named back to the officer, never silently changed. A materialised standard agenda declares every
role the club runs, not only the five its beats name (`declareStandardRoles`), so a template saved
from one keeps the functionaries.
Adopting creates a club template from the standard agenda as it would materialise for the club
that day and makes it the default in one step, and from then on standard-agenda improvements do
not reach it (spec R1, said in the adopt dialog). While a default is set the "General Evaluator
introduces the functionaries" setting is locked (D5): it shapes only the standard agenda. The FK
cannot say "a club-owned row of THIS club", so every writer checks that in its own query
(`club-agendas-logic.ts`). See `docs/superpowers/specs/2026-08-25-club-owned-agendas.md`.

**Proven actor** — a member id that came from the caller's OWN active membership in the club being
written to, resolved from a magic-link session. Its opposite is an **asserted** actor: a member id
that arrived on the wire and was validated only as a real, active member of this club.
`resolveWriteActorWithProof` (`src/server/write-actor-logic.ts`) returns which one answered
(`proof: "session" | "asserted"`), and `requireSessionActor` beside it is the gate that accepts
nothing else — refusing with `SIGN_IN_REQUIRED_MESSAGE` for no session and `NOT_ON_ROSTER_MESSAGE`
for a session that is not on this roster (`#/lib/write-proof`, where the client matches both by
TEXT, because an `Error` subclass does not survive a `createServerFn` round trip). **Member ids are
public identifiers, not credentials** (#574): they ship in the public meeting payload because the
sheet has to render a roster for somebody to pick their name out of, so an asserted actor carries
exactly the weight of a name written on a paper sign-up sheet. `requireMemberInClub` validates that
a member id is on this roster and reads no session at all — it must never be mistaken for one.

**Fill a blank** — the one thing an unverified picker may still do (ADR-0026): write a value where
there is currently none, taking nothing away from anyone. Claiming an OPEN role, giving a first
attendance answer, confirming a role you hold and casting a first vote all fill a blank. Releasing,
reassigning, editing someone's speech details, changing or clearing an answer, and changing a vote
do not, and need a proven actor. Two qualifiers carry their own weight: filling a blank is refused
when the caller's OWN recorded answer is `not_coming` (otherwise an outsider marks a member absent
and then claims roles in their name — two blanks filled, real damage done), and a vote may be
changed unverified only from the device that cast it. The adversary the rule is drawn against is an
outsider holding the club's public link, against whom the activity log — an after-the-fact record —
is no defence. `write-proof.guard.test.ts` classifies every POST server fn against it.

**Self-assert** — a caller telling the server which roster member they are, by sending that
member's id, with nothing backing the claim. It is the identity model of every public meeting
surface (ADR-0010): pick your name out of "Who are you?" and write. It is **not** the same as an
**asserted actor** (above) even though both start from an id off the wire — an asserted actor is an
attribution question ("who does this row credit"), a self-assert is an authorization one ("may this
caller do the thing"). The difference has a home each: `resolveWriteActorWithProof`
(`src/server/write-actor-logic.ts`) for the first, `resolveSelfAssertGrant`
(`src/server/meeting-authz-logic.ts`) for the second.

A self-assert grants only where a SLOT backs it. **Identify the slot by `role_definitions.key`,
never by display name** (#464) — a club that renames its Toastmaster still has one, and a club that
invents "Toastmaster Assistant" does not get the capability.

**A self-assert never overrides a session** (#747, ADR-0026) — and the scope of that sentence is
exactly the four role-console arms in `src/server/meeting-authz-logic.ts`: agenda meta and Word of
the Day for the Toastmaster, Word of the Day for the Grammarian, and the Ballot Counter gate. On
those four, with no session the grant is unchanged, a signed-in caller must assert a membership of
their own in this club, and a session with no membership here is refused rather than falling back
to the anonymous arm. Before that, an ordinary signed-in member could assert anyone's id — and
since `actorMemberId` records the ASSERTED identity, the forged write landed in the club's
permanent audit trail under the innocent member's name. Member ids are public (see **Proven
actor**), so nothing here ever depended on one being hard to obtain.

**The rule is not yet repo-wide, and the boundary is the module.** Other surfaces still take an
asserted member id on its own terms — the TMOD attendance panel's own three-arm ladder
(`resolveActor`, `src/server/attendance-plan.ts` / `attendance-actor-logic.ts`) is the nearest
one, and it resolves through `resolveWriteActorWithProof`, whose asserted arm accepts any active
member of the club. Read the sentence above as scoped to the module its guard sweeps, not as a
property of every self-assert in the tree. `self-assert-binding.guard.test.ts` keeps the decision
in one place *within that module*, which is the durable half there: the defect was one shape copied
four times, so four in-place fixes would have left the fifth arm to inherit it.

## Scope

**MVP (built):** magic-link auth, schedule view, meeting detail with one-tap claim, speaker-
detail capture, `/me` commitments with release, admin meeting creation with slot generation,
seed data.

**Out of scope (schema must not block, but build no logic):** swapping one held role for
another (a **cover request** hands a role off; it is not a swap).

**Reminders were built and then removed.** Role-reminder emails (#271 / #272 / #274) were taken
out in #902 under ADR-0028: **humans send every message**. GavelUp drafts and templates (the nudge
drafts, the lineup blast, guest invites) and an officer sends from their own app; the app never
mails a member, guest or prospect on its own. The only app-sent mail is account-security mail to
the account's own address (the magic link, and the change-of-address emails pending in #1091 /
ADR-0030), the officer-sent roster invite (a sign-in link only, no meeting content), and operator
alerts to the maintainer (request-access, #866). The in-process poller (ADR-0023) still runs, for
the request-access delivery pass and the retention sweeps; `/unsubscribe` is a static page so old
reminder links do not 404. Multi-club switching is built (`club-switcher.tsx`).

## Invariants

- A slot moves to `claimed` only via a conditional update guarding against double-claims
  (ADR-0005). Never set `assigned_user_id` without that guard.
- Only an active member of a meeting's club may claim its slots. **Release is sheet-parity: ANY
  member of the club may release or clear any slot**, and the activity log records who did
  (`releaseSlot`, `src/server/slots.ts`; `reassignSlot` mirrors it). This line said "only the
  assignee or a club `admin`/`vpe` may release" until #761 checked it against the code, where it
  had not been true for some time — a paper sign-up sheet is the model, and anybody standing at
  one can cross a name out. ADR-0026 is what narrows it: from its children on, release needs a
  SESSION bound to a member of the club, because it takes something away from somebody.
- A meeting's **agenda content** — meta (theme, Word of the Day, notes, location (pick a venue of the club and set the room; managing venues is admin/vpe)) and slot
  assignment / count — may be edited by a club `admin`/`vpe` **or** by the self-asserted
  member holding that meeting's Toastmaster (TMOD) slot. **Reschedule, cancel, and status
  stay `admin`/`vpe`-only.** TMOD self-serve editing is an interim self-assert measure pending
  real auth (ADR-0010).
- A meeting's **Word of the Day** alone may also be edited by the self-asserted member holding
  that meeting's **Grammarian** slot — a narrower capability than the TMOD's, on the same
  self-assert trust (#296).
- A meeting's **planned attendance** rides that same self-assert trust since #576, and is NOT
  agenda content, so it has its own ladder: `resolveActor` (`src/server/attendance-actor-logic.ts`,
  called from `attendance-plan.ts` — it was extracted and this line kept pointing at the caller) has
  three arms — club `admin` → this meeting's TMOD → self — and `viaManager` (either of the first
  two), not a session, is what admits a write of ANY member's rung including the officer-private
  `reached_out`. Three things stay narrower than the write. **Clearing** a rung that is not the
  caller's own answer stays on the OFFICER arm (`via === "officer"`, which requires a session),
  because deleting someone else's record of having asked is not what the panel is for. A TMOD
  write **of `reached_out` itself** may only ever REPLACE `reached_out` — `demoteFrom` is set only
  when `status === "reached_out"` (`attendance-plan.ts`), so a TMOD writing a member's `coming` or
  `not_coming` is NOT floored and overwrites whatever is there. This line claimed the floor covered
  every TMOD write until #761 read the predicate. ADR-0026 is where that gap gets closed, by the
  attendance child: changing an existing answer stops being something an asserted caller can do at
  all. And on
  the read (`getTmodPanelData` → `loadTmodPanelData`) the rungs and member NAMES ride the claim
  while phone and email require a real session whose own membership IS the TMOD — see the
  **Planned attendance** entry above and `getPublicMeetingByKey`'s PII rule. Which arm granted a
  write is persisted as `activity_log.detail.grantedVia`, which is what makes ADR-0010's "made
  safe by the activity log" true for an honour-system grant.
- All three capability slots are resolved by `role_definitions.key`, **never by the club's display
  name**: renaming a role must not move a capability, and a club-invented role whose name merely
  resembles one must not gain it. A row whose `key` is still NULL falls back to an **exact**
  canonical-name match, never a prefix. One resolver family (`findTmodSlot` / `findGrammarianSlot`
  / `findVoteCounterSlot`, `src/lib/meeting-roles.ts`) serves both the route affordance and the
  server check for all three, so the button and the mutation cannot disagree (#464 / #510).
- A **Digital vote** ballot is not anonymous in the database — `meeting_votes` stores the voter,
  because the voter is exactly what the one-vote-per-person-per-category unique index enforces.
  Secrecy is a query-shape property only: `loadTally` (`src/server/voting-logic.ts`) returns
  counts, never rows, and the Ballot Counter is the only reader of even that. Paper slips are
  genuinely anonymous; this trades that for enforceability — a deliberate, stated property of the
  design, not an oversight. See #510.
- A **completed** meeting is **locked**: every agenda mutation (assign/claim/takeover,
  confirm/unconfirm, move/add/remove role/speaker, move evaluator, availability /
  planned-attendance write, meta edit) is rejected server-side, regardless of surface or capability. Only an admin **Reopen** (→ `scheduled`)
  lifts the lock. Enforced at `resolveMeetingAgendaAuthz` / `assertMeetingNotLocked`, not the UI
  (ADR-0012). The **minutes record** is outside that list on purpose (ADR-0014), and since v1.20.0.0
  that includes attendance: `setAttendance` gates on the club `admin` role plus
  `assertAttendanceRecordable` — has the meeting DAY arrived — and has never had a view of `status`,
  while the panel drops the lifecycle gate in roll mode alone
  (`writesLocked = roll ? false : locked`). A club writes its minutes up days later, so
  making a mis-marked member require Reopen would make the replacement stricter than the Minutes-card
  recorder it absorbed. Plan mode keeps respecting the lock.
- `src/server/*` touches `db`/`pg` and must never be imported by client components.
- Every **public, session-less** club reader gates on `clubs.archived_at` **itself**, through
  `isReadableClub` / `isReadableClubForMeeting` / `isReadableClubForMember`
  (`src/server/club-readable-logic.ts`), and returns its own not-found shape — `null` for a row,
  `[]` for a list — so an archived club answers exactly like one that never existed. Archiving is
  the takedown lever (ADR-0016 / ADR-0024): a reader that skips the gate makes the lever do
  nothing. The `/club/$clubId` shell's `beforeLoad` is **not** this gate — it guards the caller,
  and a `createServerFn` is addressable with no session and no router. Reading it as coverage is
  why fourteen readers stayed open, including three keyed by a meeting or member id rather than a
  club id, so closing the club-keyed ones alone left a side door (#544).
  `public-readers-archive-gate.guard.test.ts` derives its candidate set from `src/server/*.ts`
  instead of listing one, so a new public reader must be gated or waived with a reason; the
  wiring half reads comment-blind for "must call" and raw for "must not call" (`guard-source.ts`).
- Every `club_logos` access — read, join, update or delete — is scoped to one club with
  `eq(clubLogos.clubId, <this club's id>)`. There is no shared library, template gallery or
  cross-club reuse of an upload, and adding one collapses ADR-0024's whole posture (constraint 2).
  A join condition is not scoping: `.innerJoin(clubLogos, eq(clubLogos.clubId, clubs.id))` with no
  `WHERE` returns an arbitrary club's bytes. Two further rules ride on every *public* read: it
  passes `isReadableClub` (the archive-gate invariant above — ADR-0024 constraint 4), and any path
  that decodes the bytes **inside the Node process** passes `isDecodeSafe` first, since compression
  ratio is unbounded and the role-sheet PDF endpoint is public and `no-store`. `club-logo-scope.guard.test.ts` sweeps `src/` for the
  cheap regressions, but it is a lexical net, not a proof — the real guarantee is the two-club
  seeding in `club-logo-logic.integration.test.ts`. See #495 / #496.
- Every user-controlled value that reaches the **role-sheet PDF** passes a cap. Its route
  (`/api/meetings/:id/role-sheets/:sheet/pdf`) is public and `no-store`, and react-pdf lays the
  document out **synchronously** inside the one Node process that serves everything else
  (ADR-0007) — so an oversized value is not a slow download, it is the event loop and therefore
  every other request stopped. Two layers, the same shape as the logo's byte cap plus
  `isDecodeSafe`: the write schemas bound what can be **stored** (`WOD_LIMITS` / `WOD_FIELDS`,
  `src/lib/wod-limits.ts`, plus `SPEAKER_LIMITS` for the speech title — see below), and `capFill`
  bounds what is **laid out** (`RENDER_CAPS`,
  `src/server/role-sheet-layout.ts`), so a row predating the cap — or arriving by import,
  migration, or a future write path — is truncated rather than fatal. `buildRoleSheetDoc` applies
  `capFill` at the single entry point, so a new field on `RoleSheetFill` needs a cap there; a
  consumer reading the **fill** instead of the document does NOT get one, which is why
  `renderRoleSheetPdf` separately caps the club name and date it hands back for the
  `content-disposition` filename. `cap` itself lives in `src/lib/cap.ts` (re-exported from
  `role-sheet-layout.ts` for its existing callers) because three layers now need it and two of
  them are client-safe. Two invariants hold it together, and #522 broke on the second. Its cost
  must stay bounded by its `max`, not by its input — spreading the whole string before deciding
  whether to truncate recreates the same DoS. And it must bound CODE POINTS, not UTF-16 units:
  slicing by unit cuts a surrogate pair in half and emits a lone surrogate, which react-pdf draws
  as a tombstone and which is invalid in a PDF text string. Those two pull against each other, so
  the fit check reads a bounded PREFIX **and** the raw length. Dropping the length half passes an
  all-astral value of any size straight through — a 20,000-emoji club name cost 7,848ms of blocked
  event loop on the public role-sheets GET, against 156ms for the same length in ASCII. See
  #519 / #522 / #496.
- The Word-of-the-Day write caps **reject** on the narrow paths and **truncate** on the wide one;
  reconciling them re-breaks one of the two. `createMeetingSchema` (word only — it accepts no
  definition or example) and `updateWordOfTheDaySchema` reject (`WOD_FIELDS`): those edits touch
  nothing else, so the error costs only the field being typed, and truncating there would silently
  drop the tail of a legacy definition the moment someone opened the editor and pressed Save.
  `updateMeetingSchema` truncates (`WOD_UPDATE_FIELDS`), because the whole-meeting form prefills
  and resubmits all three fields — rejecting would lock an admin out of saving the meeting's theme,
  date and location over text they cannot see. The columns are unbounded `text` and no backfill
  shipped, so such a row is possible. See #519.
- The **speaker-detail** fields (`SPEAKER_LIMITS` / `SPEAKER_FIELDS` / `SPEAKER_UPDATE_FIELDS`,
  `src/lib/speaker-limits.ts`) follow that same reject/truncate split, for the same reason.
  `claimSlot` **rejects**: nothing is prefilled there, so an error costs only what was just typed,
  and truncating would silently drop the tail. `updateSpeakerDetails` **truncates**, because
  `edit-speech-sheet.tsx` resubmits every field it renders, so one pre-cap value would block edits
  to the rest of the row — and that form is the only way to repair it. `presentationUrl` rejects on
  **both** paths: `normalizePresentationUrl` checks only scheme and hostname, so a cut link still
  validates and still looks like a link while 404ing. Two sizing constraints are not obvious from
  the speeches table: `projectName` must clear the Pathways catalog's widest project name (56),
  because `applyProjectDisplay` overwrites that field from the catalog *after* this schema runs;
  and the speech window is clamped only **after** the both-or-neither refinement, since clamping
  inside the field turns an inverted pair like `{700, 650}` into a valid-looking `{600, 600}`
  nobody typed. Every cap carries a human message — the claim sheet renders `ZodError.message`
  straight into a toast, and zod's default is a JSON dump of its issues. See #522.
- The **minutes PDF** (`/api/meetings/:id/minutes/pdf`) is the second synchronous react-pdf surface
  and is bounded the same two ways (`MINUTES_RENDER_CAPS`, `src/lib/minutes-render-caps.ts`). It
  needs a session and club membership, so it is narrower than the public role sheets, but it lays
  out in the same one process, so any club member can stall every other request. Both halves are
  load-bearing: per-string caps, **and** ROW-COUNT caps (`programRows` 60, `tableTopicsRows` 40,
  `nameRows` 100). react-pdf's cost is super-linear in row count even when every row is short
  (40 rows → 112ms, 500 → 285ms, 5,000 → 19,581ms), and the count is attacker-controlled with no
  session — `addSpeakerSlot` inserts two `role_slots` per call with no ceiling. The row caps are
  sized against ASTRAL text rather than ASCII, which is why they are tens and not hundreds. A cap
  that hides data prints `+N more` rather than stopping silently. Several of the fields it caps
  (`theme`, `topic`, `roleName`) are still unbounded on write, which is the point of a render cap:
  see #525.
- **Humans send every message** (ADR-0028). No feature delivers a message to a member, guest or
  prospect on its own: it builds a draft and the officer sends it from their own app. The three
  exemptions are closed, not examples: account-security mail to the account's own address, prompted
  by that account's own action (magic link; the change-of-address verification and notice pending
  in #1091 / ADR-0030); the officer-sent roster invite (`account-invite.ts`), a magic link to the
  invitee's own address that only lets them sign in and carries no meeting content; and operator
  alerts to the maintainer. A new sender needs a new ADR first.
- App-sent mail that IS allowed is delivered **at most once**: the poller claims a request-access
  row with a conditional update (bump its attempts counter / stamp its last-attempted time
  `WHERE` unsent `AND` attempts `= <read>`) before sending, then stamps it sent on success. Never
  send without claiming first (ADR-0023; the constants live in `src/server/mail-delivery.ts`).
- A signed-in user may map to **several Person rows** (`people.user_id` is not unique — ADR-0008).
  Never resolve one with a bare `where(eq(people.userId, …))`: with no `ORDER BY` and no `LIMIT`
  that returns an ARBITRARY row, and two such queries in one request can disagree. Three
  resolvers in `src/server/person-identity-logic.ts` answer three different questions — pick the
  one that matches yours:
  - `resolveUserPersonId` — the ONE canonical Person (most memberships, then oldest, then id).
    For a person-level write that must land on a single record, e.g. declaring a Pathways path.
  - `userPersonIds` — EVERY linked Person. For self-checks ("is this roster row me?"), which a
    single arbitrary Person can answer "no" about the user's own record.
  - `userMemberIds` — EVERY roster membership across every linked Person and every club (#437).
    For "what have *I* got?" surfaces: the speech log, upcoming commitments.
  `userMemberIds` deliberately OMITS the `members.status = 'active'` filter that `auth-context.ts`
  applies to the club switcher, so it is a strict **superset** of the switcher, not a match for
  it: leaving a club does not un-give the speeches you gave there. Do not "reconcile" the two by
  adding a status filter — that silently re-breaks #437 for anyone whose old membership lapsed.
- Member and guest **contact** (email, phone) reaches a payload only behind
  `requireClubViewAccess` — the club's own signed-in members, never a session-less caller. The two
  roster/profile queries that carry it live in `src/server/club-logic.ts` (`loadClubMembers`,
  `loadMemberProfile`) and gate on nothing themselves: the gate is the caller's, so a new importer
  is a new place a whole roster's contact can escape. `club-contact-gate.guard.test.ts` ENUMERATES
  `club.ts`'s server fns rather than listing the two it found, and holds that module to one
  importer. The season grid is the one surface with both an authed and a public reader over the
  same query, so it carries its own switch: `loadSeasonGrid` takes an explicit `includeContact`,
  `getSeasonGrid` sets it true behind `requireUser` + `requireClubViewAccess`, and
  `loadPublicSeasonGrid` hard-codes it false. The anonymous roster pick on `club/$clubId` is an
  identity, not a session — it must never turn contact on.
- Every **rendered** phone number opens a WhatsApp chat, never `tel:`. Surfaces render
  `WhatsAppPhoneLink`, whose href comes from the single copy of the mobile-`wa.me` /
  desktop-`web.whatsapp.com` rule in `src/lib/whatsapp.ts` (#485); the chat opens BLANK, since only
  the meeting page has the role context a prefilled draft would need (#37). A payload that DISPLAYS
  a phone coalesces it (`coalesceToE164`, `#/lib/phone`), which preserves an un-normalizable value
  ("call the office") so the component renders it as plain text instead of a dead link; a payload
  that only supplies a MESSAGE TARGET uses bare `toE164`, so "no contact on file" stays honest.
  Never bind an EDIT FORM to a coalesced value — coalescing is a country-code guess, and a form
  that round-trips it writes the guess back over what is on file (`phoneRaw` exists for that).
  `no-tel-links.guard.test.ts` sweeps `src/` for a literal `href="tel:"`; it does not, and cannot,
  see a number rendered as bare text. See
  `docs/superpowers/specs/2026-08-10-whatsapp-phone-links-design.md`.
- Every **rendered** email address goes through `mailtoHref` (`src/lib/mailto.ts`). Everything after
  the first `?` in a `mailto:` URL is HEADERS the mail client honours, so an address stored as
  `a@b.com?bcc=…` interpolated raw produces a link that silently blind-copies a third party — and on
  the VPE nudge, the one draft the user taps to SEND rather than reads first, `&subject=`/`&body=`
  can put words in their mouth. Not every writer of these columns validates the value
  (`bulkImportSchema` still does not), and rows written before a validator was added persist
  regardless, so the read-side escape is what neutralizes them. There are FOUR sinks;
  `mailto.guard.test.ts` fails on a fifth.

## Where decisions live

`docs/adr/` — read the ADR for an area before changing it. If a change contradicts an ADR,
say so explicitly rather than silently overriding.
