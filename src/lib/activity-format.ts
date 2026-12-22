import type { ActivityEntry } from "#/server/activity-feed";

/**
 * `detail.change` of the `member_merge` row a cross-club guest link writes
 * (#1175). The feed (`activity-feed-logic.ts`) reads it into `crossClubLink`, and
 * this file words it. One spelling, so the writer and the reader cannot drift.
 */
export const GUEST_CROSS_CLUB_LINK_CHANGE = "guest_cross_club_link";

/** `detail.change` of the `member_edit` row that ending a membership writes
 *  (#1328). The writer (`members-logic.ts`) and this formatter share the spelling. */
export const MEMBERSHIP_ENDED_CHANGE = "membership_ended";

/** `detail.change` of the `member_edit` row an undo of a guest conversion writes
 *  when it leaves the membership standing (#1698): nothing on the member changed,
 *  the guest was detached. The writer (`guest-pipeline-logic.ts`) and this
 *  formatter share the spelling. */
export const GUEST_CONVERSION_UNDONE_CHANGE = "guest_conversion_undone";

/** `detail.change` of the `club_default_template_set` row the connector's
 * `set_default_speaker_count` writes (#1766). That action has no enum value of
 * its own (it would need a migration), and the feed carries only `change`. */
export const DEFAULT_ROLE_COUNTS_CHANGE = "default_role_counts";

export interface FormattedActivity {
	actor: string;
	summary: string;
}

/**
 * Turn one enriched activity entry into a human sentence: `{ actor, summary }`.
 * Pure — no dates (the view formats `createdAt`/`meetingScheduledAt` separately)
 * and no React. Unknown/future actions fall back to the raw action string.
 */
export function formatActivity(entry: ActivityEntry): FormattedActivity {
	const actor = entry.actorName ?? "Someone";
	const role = entry.roleName ?? "a role";
	const to = entry.subjectName ?? "someone";
	const from = entry.fromName ?? "someone";

	let summary: string;
	switch (entry.action) {
		// An officer can claim/release on someone else's behalf; when the subject
		// isn't the actor, "claimed"/"released" would attribute the role to the
		// wrong person — say who it actually went to (or came off of).
		case "claim":
			summary =
				entry.subjectName && entry.subjectName !== actor
					? `assigned ${role} to ${entry.subjectName}`
					: `claimed ${role}`;
			break;
		case "release":
			summary =
				entry.fromName && entry.fromName !== actor
					? `removed ${entry.fromName} from ${role}`
					: `released ${role}`;
			break;
		case "reassign":
			summary = `reassigned ${role}: ${from} → ${to}`;
			break;
		case "availability_set":
			summary =
				entry.subjectName && entry.subjectName !== actor
					? `marked ${entry.subjectName} unavailable`
					: "marked themselves unavailable";
			break;
		case "availability_clear":
			summary =
				entry.subjectName && entry.subjectName !== actor
					? `marked ${entry.subjectName} available again`
					: "marked themselves available again";
			break;
		case "outreach_set":
			summary = `marked ${entry.subjectName ?? "someone"} contacted`;
			break;
		case "outreach_clear":
			summary = `marked ${entry.subjectName ?? "someone"} not contacted`;
			break;
		// One action for every rung of the ladder (D1, 2026-08-11); the rung
		// lives in `detail.status`/`entry.status`, not the action name. The four
		// legacy cases above still have their own cases because historical
		// activity_log rows still carry them.
		case "plan_set": {
			const isOfficerForOther =
				entry.subjectName && entry.subjectName !== actor;
			switch (entry.status) {
				case "coming":
					summary = isOfficerForOther
						? `marked ${entry.subjectName} as coming`
						: "said they're coming";
					break;
				case "not_coming":
					summary = isOfficerForOther
						? `marked ${entry.subjectName} as not coming`
						: "said they can't make it";
					break;
				case "reached_out":
					summary = `reached out to ${entry.subjectName ?? "someone"}`;
					break;
				case null:
					summary = isOfficerForOther
						? `cleared ${entry.subjectName}'s planned attendance`
						: "cleared their planned attendance";
					break;
				default:
					// Unrecognized rung (e.g. a future enum value not yet cased here) —
					// say something true rather than mis-describing it as a clear.
					summary = isOfficerForOther
						? `updated ${entry.subjectName}'s planned attendance`
						: "updated their planned attendance";
			}
			break;
		}
		case "member_add":
			summary = `added member "${entry.subjectName ?? "someone"}"`;
			break;
		case "member_edit":
			if (entry.change === MEMBERSHIP_ENDED_CHANGE) {
				summary = `ended ${entry.subjectName ?? "a member"}'s membership`;
			} else if (entry.change === GUEST_CONVERSION_UNDONE_CHANGE) {
				// `subjectName` is the guest (`detail.name`), as on the undo's other row.
				summary = `undid ${entry.subjectName ?? "a guest"}'s conversion to a member, and left the member in place`;
			} else {
				summary = "updated a member's details";
			}
			break;
		case "member_merge": {
			// Two different events share this action, deliberately: a member↔member
			// merge, and a guest↔member LINK (#635), which reuses the enum value so
			// it needs no migration. `guestLink` is the discriminator rather than
			// `guestName`, so a blank name cannot make a link read as a merge.
			if (entry.crossClubLink) {
				// #1175: a guest linked to the same person in another club. The acting
				// club's row only; it names no record of the other club.
				summary = `linked ${entry.guestName ?? "a guest"} to the same person in another club`;
			} else if (entry.guestLink) {
				const who = entry.guestName ?? "a guest";
				summary = entry.unlinked
					? `unlinked ${who} from their member record`
					: `linked ${who} to their member record`;
			} else {
				summary = "merged a duplicate member";
			}
			break;
		}
		case "member_remove":
			summary = "removed a member";
			break;
		case "meeting_create":
			summary = "created the meeting";
			break;
		case "meeting_edit":
			switch (entry.change) {
				case "speaker_added":
					summary = "added a speaker";
					break;
				case "speaker_removed":
					summary = "removed a speaker";
					break;
				case "speaker_reordered":
					summary = "reordered speakers";
					break;
				// #763 — `updateSpeakerDetails`, which rewrote a speech with no
				// trace before it needed a session.
				case "speaker_details":
					summary = "updated speech details";
					break;
				case "evaluator_reordered":
					summary = "reordered evaluators";
					break;
				case "role_added":
					summary = "added a role";
					break;
				case "role_removed":
					summary = "removed a role";
					break;
				case "template_sync":
					summary = "updated upcoming meetings to match the standard set";
					break;
				case "role_disabled":
					summary = "disabled a role for upcoming meetings";
					break;
				case "role_enabled":
					summary = "enabled a role for upcoming meetings";
					break;
				// #770 — the meeting's digital-voting switch.
				case "digital_voting_disabled":
					summary = "turned off digital voting for the meeting";
					break;
				case "digital_voting_enabled":
					summary = "turned digital voting back on for the meeting";
					break;
				// #1057 — cancelling a meeting and putting it back.
				case "cancel":
					summary = "cancelled the meeting";
					break;
				case "restore":
					summary = "restored the meeting";
					break;
				default:
					summary = "updated the meeting";
			}
			break;
		// A meeting was switched to a template, or back to the club's standard
		// shape (#agenda-templates). Deliberately does NOT name the template:
		// `ActivityEntry` carries no template name, and inventing one from
		// `detail.templateId` would need a join for a line nobody reads twice.
		// Without this case the `default` below renders the raw enum string.
		case "meeting_template_set":
			summary = "changed the meeting type";
			break;
		// Club-level actions (#495) — the first `targetType: "club"` entries an
		// ordinary admin can produce. Without these cases the `default` below
		// renders the raw enum string ("club_logo_set") on the Activity page.
		case "club_logo_set":
			summary = "updated the club logo";
			break;
		case "club_logo_removed":
			summary = "removed the club logo";
			break;
		// A role was removed from a meeting's own agenda editor (Task 8,
		// #agenda-templates). Without this case the `default` below renders the
		// raw enum string ("meeting_agenda_role_removed") on the Activity page.
		case "meeting_agenda_role_removed":
			summary = "removed a role from the agenda";
			break;
		// #909 — a meeting's agenda saved as a club template, new or replacing
		// one. One line for both modes, and it does not name the template, for
		// the reason `meeting_template_set` gives: `ActivityEntry` carries no
		// template name, and `detail` holds the id and the mode.
		case "club_template_saved":
			summary = "saved the agenda as a club template";
			break;
		// #910 — the club's default agenda set, cleared, or adopted from the
		// standard agenda. `detail` holds the template id and per-group counts.
		case "club_default_template_set":
			summary =
				entry.change === DEFAULT_ROLE_COUNTS_CHANGE
					? "set the default speaker and evaluator counts for new meetings"
					: "set the club's default agenda";
			break;
		// The club data export (#915): someone took a copy of every member's and
		// guest's contact details. Without this case the feed shows the raw enum.
		case "club_data_exported":
			summary = "downloaded the club's data export";
			break;
		// A club admin folded one guest record into another (#1609). `detail`
		// carries two ids and nothing else, so there is no name to show.
		case "guest_merge":
			summary = "merged two guest records";
			break;
		// A club's history imported from another tool (#1046 / #1054): one row
		// per applied bundle, and `detail` carries counts, never the records.
		case "history_imported":
			summary = "imported the club's history";
			break;
		// A platform superadmin opened an impersonation session on this club
		// (ADR-0020 / #185, #246) — read-only for `superadmin_viewed`, read-write
		// for `superadmin_acted`. `entry.actorName` is null for both (the actor
		// is a superadmin, not a club member, per the schema comment), so this
		// renders under "Someone" rather than naming them.
		case "superadmin_viewed":
			summary = "viewed the club as a superadmin";
			break;
		case "superadmin_acted":
			summary = "acted on the club as a superadmin";
			break;
		// Digital voting (#510): a vote window opened or closed. Deliberately
		// does not name the category — same reasoning as `meeting_template_set`
		// above: `ActivityEntry` carries no `detail.category`, and adding one
		// would need extending the read side for a line nobody reads twice.
		case "vote_open":
			summary = "opened a vote";
			break;
		case "vote_close":
			summary = "closed a vote";
			break;
		// #723 — the Vote Counter ruled a candidate out of an award, or undid it.
		// Names neither the candidate nor the reason, for the reason `vote_open`
		// above gives: `ActivityEntry` carries neither, and the feed is a "who
		// touched what, when" list. That is a sharper trade-off here than
		// elsewhere, because the reason IS the point of the feature — so the SET
		// writes it into `detail` (`{ category, reason }`), and that entry is what
		// survives the row's deletion. The UNDO carries `{ category }` only: by
		// then the reason is gone from the row, and the set's entry still holds it.
		case "vote_disqualify":
			summary = "disqualified a candidate from a vote";
			break;
		case "vote_disqualify_undo":
			summary = "undid a candidate's disqualification";
			break;
		// #730 — the Timer recorded (or corrected) a measured time. ONE line for
		// both, because the write is an upsert keyed on the slot and a reader of
		// the feed would have to re-derive which it was from the row's history
		// anyway.
		//
		// It names neither the segment nor the number, deliberately, and for the
		// reason `vote_open` above gives: `ActivityEntry` carries neither, the
		// feed is a "who touched what, when" list, and `detail` holds the
		// specifics — including `grantedVia`, which is the part that makes an
		// honour-system write auditable. `targetType` is "slot", so the entry
		// already resolves the ROLE beside this text.
		case "timing_record":
			summary = "recorded a time";
			break;
		// The DCP scoreboard (#690) — the club's official Distinguished Club
		// Program record. Two actions, split on WHO decided the number: a typed-in
		// value against an accepted derivation. The inner switch reads
		// `detail.change` through `entry.change`, the same seam `meeting_edit`
		// above uses, so neither action needed a new field on `ActivityEntry`.
		//
		// Neither names the goal or the year, deliberately, and for the reason
		// `meeting_template_set` gives: the feed is a "who touched what, when"
		// list, and `detail` holds the specifics for anyone who needs them.
		// Without these cases the `default` below renders the raw enum string.
		case "dcp_scoreboard_edit":
			switch (entry.change) {
				case "started":
					summary = "started the DCP scoreboard";
					break;
				case "base":
					summary = "corrected the DCP membership base";
					break;
				case "goal":
					summary = "updated a DCP goal";
					break;
				default:
					summary = "updated the DCP scoreboard";
			}
			break;
		case "dcp_suggestion_applied":
			switch (entry.change) {
				case "education":
					summary = "applied the Pathways suggestions to the DCP scoreboard";
					break;
				case "training":
					summary = "applied the officer-training suggestion to DCP goal 9";
					break;
				default:
					summary = "applied a suggestion to the DCP scoreboard";
			}
			break;
		// A page of the paper guest book, transcribed through the MCP endpoint
		// (#773). ONE entry per page rather than one per guest, so the wording is
		// deliberately plural-neutral: the count lives in `detail`, and the feed
		// is a "who touched what, when" list.
		//
		// It names NO guest, for the reason the detail carries no names either —
		// every member of the club can read this feed, and a visitor's identity is
		// not theirs to read. `targetType` is "meeting", so the entry already
		// resolves WHICH meeting beside this text.
		case "guest_visits_record":
			summary = "recorded guests from the guest book";
			break;
		// #1899 — the Timer fixes the Table Topics list. `subjectName` is the
		// speaker (`detail.name`), and `change` carries what the sentence needs:
		// the deleted time (absent when there was none), or the direction.
		case "tt_speaker_remove":
			summary = `removed ${entry.subjectName ?? "a speaker"} from Table Topics${
				entry.change ? ` (timed ${entry.change})` : ""
			}`;
			break;
		case "tt_speaker_move":
			summary = `moved ${entry.subjectName ?? "a speaker"} ${entry.change} in Table Topics`;
			break;
		default:
			summary = entry.action;
	}

	return { actor, summary };
}
