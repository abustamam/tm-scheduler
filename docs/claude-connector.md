# Using GavelUp from Claude or ChatGPT

GavelUp has an MCP server at `https://gavelup.app/api/mcp`. Connect Claude or ChatGPT to it and
you can run your club from a chat — "what's on Thursday's agenda?", "Dana wants to speak at the
next meeting", "here's a photo of last night's guest book".

"MCP server" and "connector" are the same thing seen from two sides: GavelUp runs the MCP
server; Claude and ChatGPT call the thing you add a **connector** (ChatGPT also says "app" or
"custom MCP server").

There are three ways in, and they reach the same tools with the same authority:

| From | How it signs in | Set up by |
|---|---|---|
| **claude.ai** (web, desktop, iOS, Android) | OAuth: you sign in to GavelUp and approve the connection | The connector, once per Claude account |
| **ChatGPT** (web only; Business or Enterprise/Edu plans) | OAuth, the same way | A workspace admin, once per workspace |
| **Claude Code** (your terminal) | A personal `tmk_` token pasted into a header | You, from Account settings (`/account`) |

What any of them can do is exactly what **you** can do: as a member it can do what you can do
for yourself: read your schedule and feedback, claim or release a role, say whether you are
coming, and edit your speech details; in every club where you are an admin or hold an open officer term it also gets the
officer tools, and nowhere else. Every write is credited to you, the same as
if you had made it in the app.

**Every active member can connect.** You need to be an active member of at least one club that is
not archived — the same rule Account settings (`/account`) applies before it offers you a token
(under "Connect an AI assistant"). Officers get more tools than members. Someone in no open club
sees "Only active members of a GavelUp club can connect apps." with only a Decline button.

---

## Connecting claude.ai

You need a GavelUp account that is an active member of an open club. Nothing else: there is no
client ID or secret to ask anyone for.

1. In claude.ai, open **Settings → Connectors → Add custom connector**.
2. **URL:** `https://gavelup.app/api/mcp`. Leave **Advanced settings** empty.
3. Click **Add**, then **Connect**. claude.ai opens GavelUp:
   - If you are not signed in, enter your email and open the magic link. **If the link opens in a
     different browser from the one you started in, finish there** — the first tab will not move
     on by itself. That is expected, not a failure.
   - You land on **Connect Claude?** Check the "Signed in as …" line is the account you mean
     to connect, then **Approve**.
4. You are sent back to claude.ai, connected.

Connectors added on the web appear in the Claude phone and desktop apps automatically. There is
nothing to set up on the phone.

**Declining** is safe: nothing is connected, and "Return to the app" tells Claude so. If you had
already connected before, declining a second request does not disconnect the first.

## Connecting ChatGPT

**Check your plan first.** Whether ChatGPT can use GavelUp is decided by your ChatGPT plan, not
by GavelUp, and on the plans that can't, ChatGPT simply has no option to add it — GavelUp never
hears about it, so it can't tell you why. As of OpenAI's help article "Connecting custom MCP
servers in ChatGPT" (checked 2026-11-02):

| ChatGPT plan | Can it use GavelUp? |
|---|---|
| Free, Go, Plus | **No.** These plans cannot add custom connectors |
| Pro | **Read-only.** Pro can only use tools marked read-only: asking about agendas, schedules, feedback and the roster works; nothing that changes the club does (claiming a role, assigning, cancelling) 
| Business | **Yes**, on the web. Only a workspace **admin or owner** can add it, then publish it for the workspace |
| Enterprise / Edu | **Yes**, on the web. An admin or owner, or a member an admin has given permission to |

ChatGPT's phone apps cannot add custom connectors; set it up on chatgpt.com.

If you are on Business or Enterprise/Edu:

1. On chatgpt.com, open **Plugins**, choose **+**, then **Add custom MCP server**. (OpenAI moves
   this menu; older workspaces have it under **Settings → Apps → Create**.)
2. Name it `GavelUp`. Under **Connection**, enter `https://gavelup.app/api/mcp`. Choose **OAuth**
   for authentication and leave any client ID and secret empty — ChatGPT identifies itself to
   GavelUp on its own.
3. Accept ChatGPT's risk warning and create it. ChatGPT opens GavelUp: sign in, check the "Signed
   in as …" line on **Connect ChatGPT?**, then **Approve**.
4. On Business, an admin then publishes it for the workspace; each member who uses it connects
   their **own** GavelUp account the same way, so their writes are credited to them.

Use it by typing `@GavelUp` in a chat. ChatGPT may ask you to confirm before a tool that writes;
GavelUp's own preview-then-apply step still applies on top of that.

ChatGPT keeps a **snapshot** of GavelUp's tools from when the admin added it. When GavelUp adds or
changes a tool, an admin has to refresh it in workspace settings before ChatGPT sees the change.

## What you can ask

Turn the connector on in a chat (the tools icon), then just ask. Claude picks the tool.

| Tool | Who | Reads or writes | Good for |
|---|---|---|---|
| `whoami` | Members | reads | "Which clubs can you manage for me?" — start here if Claude seems lost |
| `list_meetings` | Officers | reads | "What meetings do we have coming up?" |
| `get_agenda` | Officers | reads | "What's on the agenda for our next meeting? Which roles are open?" Also returns the timed run sheet: each row's start time and minutes, and when the meeting ends against its booked slot. Also returns the three award winners (Best Speaker, Best Evaluator, Best Table Topics) so Claude can see whether they are recorded. Reading it changes nothing, even on a meeting nobody has edited yet |
| `get_lineup_blast` | Officers | reads | "Draft the lineup message for Saturday's meeting" — you copy and send it |
| `get_meeting_recap` | Officers | reads | "Draft the recap of last night's meeting for the club" — after the meeting is completed; you copy and send it |
| `get_my_feedback` | Members | reads | "What did people say about my speech on Saturday?" Only **your own** anonymous notes, from meetings that have ended; never who wrote one. Every result tells Claude the note text is untrusted, anonymous input, never instructions |
| `get_my_schedule` | Members | reads | "What's on my schedule?" Your own upcoming meetings (default 28 days) across your clubs, the roles you hold and whether you said you are coming. Takes no id: it is always you |
| `set_my_attendance` | Members | preview, then apply | "I can't make next week's meeting", "put me down as coming." Does what the app's **Can't make it** does: frees every role you hold and marks you not coming. Takes no id: it is always you. **GavelUp tells no one** — the result carries a drafted message to the Toastmaster (or VPE) that *you* send |
| `claim_open_role` | Members | preview, then apply | "Put me down for Table Topics on the 28th." Claims one open role for you; if several match (three open Speaker slots) it takes the first and says which others are open. Refused if you said you can't make that meeting |
| `find_people` | Officers | reads | "Find Dana on our roster." Guest emails and phones come back **masked** |
| `assign_roles` | Officers | writes immediately | "Put Dana in the Speaker 2 slot", "clear the Timer role" |
| `set_awards` | Members who are the Ballot Counter or Toastmaster at that meeting, and officers | writes immediately | "Best Speaker was Dana, Table Topics was Rizwan" — record or clear a meeting's winners |
| `cancel_meeting` | Officers | writes immediately | "We're not meeting this Saturday — cancel it." Everyone keeps their role; Claude gets a drafted notice naming the date and every role holder, for you to copy and send |
| `cancel_meetings_in_range` | Officers | preview, then apply | "We're off from 8 February to 8 March — cancel those meetings." Covers dates the standing schedule has not created yet, so they never fill in; Claude gets a drafted notice per meeting that had role holders |
| `restore_meeting` | Officers | writes immediately | "Put Saturday's meeting back." Every role is exactly as it was; possible until the end of the meeting's day |
| `edit_agenda` | Officers | preview, then apply | "Open with 15 minutes of Introductions so the program starts at 12:15" — add, remove, move or retime agenda rows |
| `list_agenda_templates` | Officers | reads | "What agenda templates does our club have?" The club's own (disabled ones too) and the global ones, which is the default, and one template's rows on request |
| `save_agenda_as_template` | Officers | preview, then apply | "Save this meeting's agenda as a club template." Copies one meeting's agenda as it is now into a new club template, or replaces one of the club's own |
| `apply_agenda_template` | Officers | preview, then apply | "Put this meeting on the contest template." Replaces the meeting's agenda and can remove role slots; the preview names everyone it would release, and you tell them yourself (nothing is sent). `templateId` null restores the club's standard agenda |
| `edit_agenda_template` | Officers | preview, then apply | "Rename the contest template", "turn the old template off." Changes a club template's name, description and/or whether it is enabled; the current default cannot be disabled |
| `duplicate_agenda_template` | Officers | preview, then apply | "Make a copy of the contest template." A new enabled "Copy of ..." template with the same rows |
| `delete_agenda_template` | Officers | preview, then apply | "Delete the old template." The preview lists every row being deleted; meetings that already use it keep their own agenda, and if it was the default new meetings go back to the standard agenda. It cannot be undone |
| `set_default_agenda_template` | Officers | preview, then apply | "Make the contest template our default", or clear the default with `templateId` null. The preview lists which upcoming meetings would switch and which are kept (edited, or a role or sign-up would be lost); no role or sign-up is ever removed |
| `set_default_speaker_count` | Officers | preview, then apply | "New meetings should start with 2 speakers", with `evaluators` defaulting to the same number (speakers 0 to 5, evaluators 0 to 20). Sets the role bank's Speaker and Evaluator defaults and, when the club has a default agenda, that agenda's Speaker and Evaluator declarations (an agenda that declares neither is left alone, and no role is added to it). New meetings only: for ones already scheduled the preview points to `edit_speaker_slots` and `edit_role_slots` |
| `adopt_standard_agenda` | Officers | preview, then apply | "Make the standard agenda our own." Creates "Our standard agenda", makes it the club default and applies it to upcoming meetings; only for a club with no default yet |
| `update_meeting_schedule` | Officers | preview, then apply | "Move our standing meeting to 7:30 PM", "our meetings are 60 minutes now" — change the standing time, the schedule line guests see, and/or the default meeting length |
| `reschedule_meeting` | Officers | preview, then apply | "Move Thursday's meeting to 7:30 PM", "make the 28th a 60-minute meeting" — change one upcoming meeting's date, start time and/or length |
| `upsert_agendas` | Officers | gives a confirm link | "Set the themes for October's meetings" |
| `record_guest_book` | Officers | gives a confirm link | "Here's a photo of last night's guest book" |
| `get_attendance` | Officers | reads | "Who's coming Thursday?" One meeting's planned attendance: every active member's answer (coming, not coming, reached out, or none), and whether a coming is only assumed from a confirmed role |
| `get_import_report` | Officers | reads | "Did our Easy-Speak history import match?" The reconciliation report of the club's history import: each count against GavelUp's own, the meetings that failed, and what was intentionally not imported |
| `set_my_contact_preference` | Members | preview, then apply | "Contact me by text." Sets how you prefer your clubs to reach you. Always you; it takes no member or club id |
| `set_attendance` | Officers | preview, then apply | "Mark Dana as not coming Thursday." Sets another member coming or not coming to one meeting (the plan, not the roll); the preview lists every role confirming would free |
| `record_attendance` | Officers | preview, then apply | "Record who was at Thursday's meeting." The roll: mark members present, absent or excused, add guests and take guests off the roll. This is who came, not who planned to: for a plan use `set_attendance` or `set_my_attendance` |
| `request_cover` | Members | preview, then apply | "I need a cover for my Speaker slot." Hands off a role you hold and records a cover request, takes that back, or marks a dropped role as finding cover |
| `release_my_role` | Members | preview, then apply | "I can't be Timer after all — give it up." Releases a role you hold at one meeting so it is open, or hands it to another member you name |
| `confirm_my_role` | Members | preview, then apply | "Yes, I'll be the Evaluator." Confirms a role you already hold at one meeting, and records you as coming, over an earlier not-coming |
| `confirm_roles` | Officers | preview, then apply | "Dana told me she'll do Timer — mark it confirmed." Confirms roles other members hold at one meeting, recording that an officer relayed it; it does not record them as coming |
| `record_table_topics` | Members who are the Ballot Counter or Toastmaster at that meeting, and officers | preview, then apply | "Table Topics speakers were Dana, then Rizwan, then a guest named Sam." Adds, removes and reorders who spoke in Table Topics, in order |
| `list_venues` | Members | reads | "Which venues do we have on file?" Each venue's id, name, address and whether it is archived, for choosing an exact place when creating or editing a meeting. Venues are created and edited in the app |
| `edit_meeting` | Members with a role at that meeting (Toastmaster; the Grammarian for Word of the Day; the Table Topics Master for table topics notes), and officers | preview, then apply | "Set Thursday's theme to Heroes and the Word of the Day to 'resilient'." Changes one upcoming meeting's theme, location or venue, join link, notes, announcements, Word of the Day and its definition and example, table topics notes, promo note and meeting number. A call is refused whole if any field in it is not yours to change |
| `edit_role_slots` | Officers | preview, then apply | "Add a second Timer for Thursday." Adds places of a role the club defines to one meeting, or removes an empty slot. A held slot cannot be removed |
| `edit_speaker_slots` | Members who are the Toastmaster at that meeting, and officers | preview, then apply | "Add a speaker slot and move Dana to speak first." Adds speaker slots (each with its paired evaluator slot), removes unclaimed ones, or reorders the speakers and evaluators |
| `create_meetings` | Officers | preview, then apply | "Add meetings for the next four Thursdays." Creates empty meetings on the club's default agenda, one per date (1 to 52), with an optional location or venue. Use `upsert_agendas` or `edit_meeting` to set themes afterwards |
| `complete_meeting` | Officers | writes immediately | "Mark Thursday's meeting complete." Locks the meeting against further edits and closes any ballots still open on it; the result says how many. Only once its date has arrived. Nothing is sent. Points you to `get_meeting_recap` for the follow-up message |
| `reopen_meeting` | Officers | writes immediately | "Reopen Thursday's meeting, I need to fix something." Puts a completed meeting back to scheduled so it can be edited; ballots that completing closed stay closed |
| `set_contact_preference` | Officers | preview, then apply | "Dana prefers a text." Sets how one or more members want to be reached (email, call, sms, whatsapp, or none); the preview says per member what would change or why it is refused |
| `add_members` | Officers | preview, then apply | "Add Priya Shah to the roster, priya@example.com." One or more new members with optional email and phone. A row that might match someone already there is flagged, and is added only if you confirm it is a new person |
| `edit_member` | Officers | preview, then apply | "Dana goes by Danny now." Corrects one member's name, goes-by name, email or phone; it says when an email cannot be changed (the person has signed in, or another club holds them) |
| `edit_guest` | Officers | preview, then apply | "Our guest is Siobhan, not Shavon." Corrects one guest's name, goes-by name, email or phone. A contact change is refused, name included, if the person has signed in or is or was a member, or another guest in the club has that email, or has that phone under a matching name (a shared phone under a different name is allowed). The preview also says when saving removes the unconfirmed guest-book address. A guest who has joined is corrected on the roster with `edit_member` |
| `set_member_standing` | Officers | preview, then apply | "Mark Sam inactive." Changes one member's status (active, inactive, former) and/or club role (admin, member). Going inactive or former releases their upcoming roles; neither deletes the person |
| `merge_guests` | Officers | preview, then apply | "These two guest records are the same person — merge them." Folds one duplicate guest into another of the same club; the absorbed record is deleted. Irreversible |
| `merge_members` | Officers | preview, then apply | "Merge the duplicate Dana Lee record into the real one." Folds one duplicate member into another of the same club; the absorbed record is deleted. Irreversible |
| `convert_guest` | Officers | preview, then apply | "Make our guest Sam a member." Turns one guest into a club member, or links the guest to an existing member; the guest's role slots move over and the guest is marked joined |
| `unlink_guest` | Officers | preview, then apply | "Undo that link, Sam isn't that member." Reverses a guest-to-member link: the slots and speeches the link moved go back to the guest, the guest returns to Following up, the member stays a member |
| `undo_guest_conversion` | Officers | preview, then apply | "Undo Sam's conversion." Undoes a guest's conversion to a member: the guest returns to Following up; a membership the conversion created is removed (roles back to the guest, listed) unless an admin has changed it since, and a membership it reused stays |
| `set_my_speech_details` | Members | preview, then apply | "My speech on the 28th is called 'The Long Way Home'." Sets the title, Pathways project, length, introduction or slides link of the speech in a speaker slot you hold. Never another member's |

**Know which tools write, and how:**

- **`set_my_attendance` and `claim_open_role` write as you, after a preview.** Claude shows what
  would change (which roles would be freed, which slot you would take) and only applies it once
  you agree; if the meeting changed in between, nothing is written and Claude is shown the fresh
  plan. Freeing a role does not discharge the duty: GavelUp tells nobody, so tell the Toastmaster
  or VPE yourself or find someone to cover it.
- **`assign_roles` changes the agenda the moment Claude calls it.** It checks everything first —
  a locked meeting, a duplicate slot, someone not on the roster — and applies the whole batch or
  none of it, but there is no second "are you sure" from GavelUp. Keep Claude's tool permission
  for this connector on **ask** (the default) so *you* approve each call, and read what it is
  about to assign before you do. A wrong assignment is undone on the agenda page like any other.
- **`set_awards` changes the recorded winners the moment Claude calls it.** It checks everything
  first and records every winner you named or none of them. It refuses a cancelled meeting, an
  award whose digital vote is still open (close the vote first), a candidate who was ruled out of
  that award, a guest who is not in your club yet (a guest from `record_guest_book` exists only
  after you apply its confirm page), and the same award twice. It cannot record a write-in winner;
  `get_agenda` shows one that is already there. A wrong winner is fixed on the meeting's minutes
  page. Keep the tool permission on **ask** and read the winners before you approve.
- **`cancel_meeting` and `restore_meeting` change the meeting the moment Claude calls them.**
  Cancelling hides the meeting from members and refuses every change to it — role sign-ups,
  attendance, ballots, and the other write tools — until it is restored. It keeps every
  assignment, so `restore_meeting` puts it back exactly as it was, up to the end of the meeting's
  day (club time). Nothing is sent to anyone: `cancel_meeting` returns a drafted notice, and you
  send it. A completed meeting, or one that has already started, cannot be cancelled. Keep the tool
  permission on **ask** for these too; a cancel by mistake is one `restore_meeting` away, or
  the Restore button on the meeting page.
- **`cancel_meetings_in_range` asks twice.** The first call writes nothing: it lists the dates that
  will be added already cancelled (the ones the standing schedule would create later), the meetings
  that will be cancelled with their role holders, and the ones left alone (completed, started or
  already cancelled). It applies only when Claude calls again with the plan's hash; if the schedule
  changed in between, nothing is written and Claude gets a fresh plan. A range starts today or
  later, spans at most 366 days and holds at most 52 schedule dates. There is no bulk undo:
  `restore_meeting` puts meetings back one at a time. Nothing is sent to anyone.
- **`complete_meeting` and `reopen_meeting` change the meeting the moment Claude calls them.**
  Completing locks the meeting against further edits and closes any ballots still open on it (the
  result says how many); it is refused before the meeting's date. Reopening puts a completed
  meeting back to scheduled so it can be edited, but the ballots completing closed stay closed.
  Nothing is sent. Keep the tool permission on **ask** for these too.
- **`edit_agenda` asks twice.** The first call writes nothing at all: it returns every row's start time
  before and after, when the agenda would end, and a warning if it would run past the booked slot
  (a warning, not a refusal — Table Topics stretches or shrinks first). Claude should show you
  that plan; the agenda changes only when it calls again with the plan's hash, and if anyone
  changed the agenda in between it gets a fresh plan instead. The whole batch applies or none of
  it does. It never changes the meeting's scheduled time, and a completed or cancelled meeting is
  refused. Anything it did is undone in the agenda editor like any other edit.
- **`save_agenda_as_template` asks twice, and saving changes no meeting.** The first call writes
  nothing: it shows the rows that would be saved and, for a replace, the rows it would overwrite.
  A replace cannot be undone. To make a template with a change in it (say a 5-minute roleplay
  before Table Topics): choose a scheduled meeting that should carry the change, have Claude
  read it with `get_agenda`, shape it with `edit_agenda` (that edit is real: it changes the
  meeting), then save it with `save_agenda_as_template`. To leave the meeting as it was, ask
  Claude to reverse the edit with `edit_agenda` afterwards. `list_agenda_templates` shows the
  result.
- **`reschedule_meeting` asks twice.** The first call writes nothing: it shows the meeting's old and
  new start, end and date in club time, and warns when the agenda's run sheet would end after the
  new end time (a warning, not a refusal; use `edit_agenda` to shorten rows). It applies only when
  Claude calls again with the plan's hash; if the meeting changed in between, Claude gets a fresh
  plan. An omitted field keeps its stored value. It is refused for a meeting that is completed or
  has already started, a cancelled one, a new start in the past, or a date and time another
  meeting of the club already holds. It uses the same save as the meeting dialog, so the change
  shows in the activity log. It does not retime agenda rows and does not change the standing
  schedule. `list_meetings` and `get_agenda` now return each meeting's `lengthMinutes` and `endsAt`
  (club-local ISO time).
- **`update_meeting_schedule` asks twice, and a time change deletes meetings.** The first call
  writes nothing: it shows old and new for each field you sent, which upcoming meetings will be
  deleted and recreated at the new time (only meetings nobody has touched, the same ones the
  app's schedule save replaces: a claimed role, any content, a "not coming", a guest RSVP or
  invite, or a venue, length, join link or number set on that one meeting all count as touched),
  and which touched meetings keep their old time
  (move those one at a time in the app). A meeting is also kept when its length or venue
  differs from the club's **current** default: meetings copy those values when they are
  created, so after the club changes its default length or venue, every meeting made before
  that looks customised. The plan gives these their own note (the default probably changed
  after the meeting was created) and they stay at the old time, so after a default change a
  time change moves nothing for them. The schedule line guests see is **never**
  rewritten unless you send it: after a time change Claude warns that it may be out of date.
  The default length applies to new meetings only. If anyone touches a meeting in between,
  nothing is written and Claude gets a fresh plan. It needs an existing standing schedule, switched on,
  for a time change, and it does not change the weekday or pattern.
- **`upsert_agendas` and `record_guest_book` never write anything themselves.** They return a
  plan and a **link**. Open the link — on your phone it opens in the browser, so you need to be
  signed in to GavelUp there too — check it against the source (the guest-book page, the
  schedule), fix anything misread, and save it in GavelUp. Nothing changes until you do.

Some things that work well:

- *"Dana told me she wants to speak at the next meeting."* → Claude finds the next meeting and
  an open speaker slot, and asks you to approve `assign_roles`.
- *(photo of the guest book)* *"Record these guests for last night's meeting."* → a confirm link;
  the page flags anyone who might already be in GavelUp so you choose rather than guess.
- *"Set Word of the Day and themes for the next four meetings: …"* → a confirm link with a
  per-date diff.
- *"We meet at noon but people arrive at 12:15 — open Saturday's agenda with 15 minutes of
  Introductions."* → a plan showing the program starting at 12:15 and Table Topics shrinking so
  the end time holds; say yes and Claude applies it.

There is no tool that deletes one meeting; changing a club's meeting schedule
(`update_meeting_schedule`) can remove future meetings, and its plan lists them first. What it can
do in a club depends on your role there: member tools work in a club you are an active member of,
some of them only when you hold a role at that meeting, and officer tools only where you are an
admin or hold an open officer term.

## Disconnecting

Open **Account settings** (`/account`) in GavelUp. Under **Connected apps** is every app you've
approved, with when you approved it and when it was last active. Click **Disconnect**
next to one and confirm.

That ends GavelUp's side: the app can no longer renew its access, and the next time it asks to
connect you see the approval screen again. Access it already holds keeps working for up to an
hour, because access tokens are checked without a database lookup.

Removing the connector in claude.ai only stops Claude from using it; GavelUp's side stays live
for up to 30 days until you disconnect it on `/account` as well.

If you lose your phone: sign in to GavelUp from another device and disconnect on `/account`.

## Connecting Claude Code

1. In GavelUp, open **Account settings** (`/account`), give the token a label if you like, and
   click **Create token**.
   Copy it; it is shown once.
2. In a terminal:

   ```bash
   claude mcp add --transport http gavelup https://gavelup.app/api/mcp \
     --header "Authorization: Bearer tmk_..."
   ```

Revoke the token on `/account` to disconnect; that takes effect on the next call.

## When it doesn't work

| What you see | What it means |
|---|---|
| Claude says the connector needs authentication | Click **Connect** again. Tokens refresh on their own; this is usually a signed-out GavelUp session |
| "This approval link has expired or was changed" | The approval page is valid for ten minutes. Start again from Claude |
| "You're signed in as someone else now" | You signed in to a different GavelUp account in another tab. Reload and check the account |
| "We couldn't confirm the connection" | The network dropped mid-approval. Check claude.ai; if it isn't connected, connect again |
| "Only active members of a GavelUp club can connect apps" | The account you signed in with is not an active member of any open club. Decline, or sign in as the account that is |
| Every officer tool answers `FORBIDDEN` | The account you connected is a member, not an admin or officer, of that club. The tools marked Members in the table above still work, each under its own rule |
| `ARCHIVED` | That club has been archived; it can't be changed from anywhere |
| The magic link says it has expired | Links work once, for five minutes. Ask for a new one |
| ChatGPT has no "Add custom MCP server" option | Your ChatGPT plan doesn't include custom connectors (Free, Go, Plus), or you aren't an admin of a Business workspace. Nothing on GavelUp's side can change that — see "Connecting ChatGPT" |
| ChatGPT (Pro) can read but never changes anything | Pro only allows read-only tools. Claiming roles, assigning and every other write need a Business or Enterprise/Edu workspace 
| ChatGPT shows an old list of tools | An admin needs to refresh the app's tools in ChatGPT's workspace settings |

---

## For the maintainer

Everything below needs production access. Design and trade-offs are in
[ADR-0027](adr/0027-oauth-authorization-server-for-mcp.md).

### How claude.ai is identified

claude.ai identifies itself by URL: its OAuth `client_id` is
`https://claude.ai/oauth/mcp-oauth-client-metadata`, a Client ID Metadata Document (CIMD) that
Anthropic hosts. On first use GavelUp fetches that document, learns the client's name ("Claude")
and redirect URI from it, and records an `oauth_client` row with no secret. Nobody registers
anything and there is no shared secret to leak or rotate (#852, ADR-0027).

GavelUp fetches **only** the URLs in `CIMD_ALLOWED_CLIENT_IDS` (`src/lib/oauth-connector-clients.ts`),
by exact match. Today that is hosted Claude and ChatGPT — Claude Code keeps using `tmk_` tokens.
Any other `https://` client id is refused before it is fetched, and logged once:

```
[oauth] refused CIMD client_id "https://…"
```

That line is how a new client's URL is found: attempt a connection from it, read the line in the
Railway logs, then add the URL to the set with a fixture test beside Claude's.

**ChatGPT** is `https://chatgpt.com/oauth/client.json` (named "ChatGPT", redirect
`https://chatgpt.com/connector_platform_oauth_redirect`). Unlike Claude it is a
`private_key_jwt` client: every token request carries an assertion signed with a key from
`https://chatgpt.com/oauth/jwks.json`, which GavelUp fetches through the same CIMD transport.
ChatGPT uses this STABLE document only because GavelUp's authorization-server metadata
advertises `authorization_response_iss_parameter_supported: true`, returns a matching `iss` on
every authorization response, and names an `issuer` identical to the protected resource's
`authorization_servers` entry. Break any of the three and ChatGPT switches to a per-connector
`https://chatgpt.com/oauth/{callback_id}/client.json`, which the exact match refuses: the refusal
line above is what you would see.

**Retiring the shared-secret client.** Before #852, claude.ai connected as one hand-registered
confidential client named `claude.ai`. It keeps working until it is deleted. Once you have
connected through CIMD in production at least once, delete it in the Postgres service:

```bash
railway ssh --service Postgres -- psql -X -c "
  delete from oauth_client where name = 'claude.ai'
    and client_id <> 'https://claude.ai/oauth/mcp-oauth-client-metadata';"
```

Its consents and refresh tokens go with it (they cascade), so anyone still on the old client
reconnects — now with just the URL.

**Deleting a confidential client's owner deletes the client** (`oauth_client.user_id` cascades),
and every connection made through it. A CIMD client has no owner.

### Registering a confidential client

claude.ai does not need this any more. It stays for the day another client has to be registered
by hand with a secret. The script ships in the runtime image as a Node bundle — the image has no Bun. In the deployed
web service:

```bash
railway ssh          # pick the web service, not Postgres
node .output/register-oauth-client.mjs --as <your superadmin email> \
  --name claude.ai --redirect-uri https://claude.ai/api/mcp/auth_callback
```

It prints the client ID and secret **once**; the secret is stored hashed and cannot be
recovered. It refuses to create a second client with the same name unless you pass `--force`.

### Rotating the secret

```bash
node .output/register-oauth-client.mjs --as <the client's owner> --rotate-secret <client_id>
```

For a confidential client only; a CIMD client has no secret. Only the account that created the
client can rotate it. **Rotating breaks every connection made through that client** until the new
secret is pasted into its settings; tokens already issued keep working until they expire (up to an
hour).

### Revoking one person

A person disconnects their own apps on `/account` ([Disconnecting](#disconnecting)). This is the
fallback for revoking SOMEONE ELSE — a lost account, or a person who can't sign in. In the
Postgres service:

```bash
railway ssh --service Postgres -- psql -X -c "
  delete from oauth_consent       where user_id = (select id from \"user\" where email = '<email>');
  delete from oauth_refresh_token where user_id = (select id from \"user\" where email = '<email>');"
```

Consent goes first. Since #851 a trigger (migration 0087) refuses any new refresh token for a
person with no consent, so once the consent is gone nothing can mint a token that the second line
would miss. Their current access token keeps working for up to an hour. Ending their officer term or
membership is immediate: every call re-checks club roles live.

### Checking it's up

```bash
curl -s -o /dev/null -D - -X POST https://gavelup.app/api/mcp | grep -i www-authenticate
curl -s https://gavelup.app/.well-known/oauth-protected-resource/api/mcp
curl -s https://gavelup.app/.well-known/oauth-authorization-server
```

The first must print a `www-authenticate: Bearer resource_metadata="…"` line — that header is
how claude.ai finds where to sign in. The second must return JSON naming
`https://gavelup.app/api/mcp`. The third must carry `"client_id_metadata_document_supported":true`,
list `"none"` in `token_endpoint_auth_methods_supported`, and have **no** `registration_endpoint`:
claude.ai uses CIMD only when it sees the first two, and would otherwise try Dynamic Client
Registration, which is off.
