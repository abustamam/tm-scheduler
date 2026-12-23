/**
 * Connector parity table (#1564, child of #1560).
 *
 * One row per exported non-GET `createServerFn` under `src/server/`, saying
 * whether the connector (`/api/mcp`) can do what that function does. Without it
 * a gap is found the way #1560's was, by a user's agent hitting it mid-task.
 * `parity.guard.test.ts` fails when a write has no row (or its method cannot be
 * read), a row names a function that is gone or is listed twice, a `tool` row
 * names an unregistered tool or one whose audience disagrees with the row's, a
 * `tool` row has a `superadmin`, `public` or `areaDirector` audience, or a
 * registered tool is neither named by a row nor on the test's read-only /
 * gap-gate allowlist.
 *
 * ## The three outcomes (exactly one per row)
 *
 * - `tool`: the connector can do it, through the named tool(s). The tool and the
 *   function must reach the SAME underlying write (a shared `*Core` / `apply*`
 *   / logic function); a tool that does a different write is a `gap`.
 * - `gap`: it should be on the connector and is not yet. #1560 closes when none
 *   remain. When unsure, a row is `gap`, not `notOnConnector`: the maintainer
 *   decides exclusions in review.
 * - `notOnConnector`: deliberately excluded, with a `category` and a `reason`.
 *
 * ## Audience
 *
 * Read from the function's gate, as the WEAKEST caller it admits: `admin`
 * (`requireClubRole(["admin"])` or an admin-only editor guard), `member` (any
 * active member, or an admin-or-delegate gate such as the TMOD / ballot-counter
 * editors), `self` (the signed-in user's own account data, or a self-or-admin
 * gate such as path enrollment and progress marks), `areaDirector` (a current
 * Area Director term via `requireAreaDirector`, which is NOT club membership;
 * added beyond the issue's five audiences), `superadmin`, `public` (no
 * session). A `tool` row's audience must agree with a tool's: `admin` is exactly
 * an `"officer"` tool, `member` and `self` a `"member"` tool; `areaDirector`,
 * `superadmin` and `public` have no connector audience, so such a row cannot be
 * a `tool` row. A member-gated function whose only connector counterpart is an
 * officer tool is a `gap`: the
 * member-scoped tool is what is missing.
 *
 * Mixed-audience note: a `gap` row's audience is the maintainer's to confirm when
 * the tool is built.
 */
import type { McpToolAudience } from "./tool";

export type ParityAudience =
	| "admin"
	| "member"
	| "self"
	| "areaDirector"
	| "superadmin"
	| "public";

/** Why a function is deliberately not on the connector. */
export type NotOnConnectorCategory =
	| "credential management"
	| "file upload"
	| "extension ingest"
	| "public path"
	| "confirm-link step"
	| "UI-only state"
	| "session-bound ruling"
	| "sign-in flow"
	| "connector management"
	| "superadmin only";

/**
 * One outcome per row. The other two keys are `never` on each arm, so a row
 * naming two outcomes does not type-check (the checker repeats the test at run
 * time for a cast). `gap` may carry its child issue number.
 */
export type ParityOutcome =
	| {
			tool: string | readonly string[];
			gap?: never;
			notOnConnector?: never;
	  }
	| { gap: true | number; tool?: never; notOnConnector?: never }
	| {
			notOnConnector: { category: NotOnConnectorCategory; reason: string };
			tool?: never;
			gap?: never;
	  };

export interface ParityRow {
	/** Path under `src/server/`, no extension: `members`, `mcp/tools/foo`. */
	module: string;
	/** The exported `createServerFn` name. */
	name: string;
	audience: ParityAudience;
	outcome: ParityOutcome;
}

/** The connector audience a row audience maps to, or null when it has none. */
export function toolAudienceFor(
	audience: ParityAudience,
): McpToolAudience | null {
	if (audience === "admin") return "officer";
	if (audience === "member" || audience === "self") return "member";
	return null;
}

/** The tool names a `tool` outcome names, as a list. */
export function toolNames(tool: string | readonly string[]): readonly string[] {
	return typeof tool === "string" ? [tool] : tool;
}

function row(
	module: string,
	name: string,
	audience: ParityAudience,
	outcome: ParityOutcome,
): ParityRow {
	return { module, name, audience, outcome };
}

export const PARITY_ROWS: ParityRow[] = [
	row("venues", "createVenue", "admin", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"venue management is admin UI only; the connector has the read-only list_venues tool and venueId/room pick inputs on create_meetings, edit_meeting and update_meeting_schedule, but cannot add a venue",
		},
	}),
	row("venues", "updateVenue", "admin", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"venue management is admin UI only; the connector has the read-only list_venues tool and venueId/room pick inputs on create_meetings, edit_meeting and update_meeting_schedule, but cannot rename or re-address a venue",
		},
	}),
	row("venues", "archiveVenue", "admin", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"venue management is admin UI only; the connector has the read-only list_venues tool and venueId/room pick inputs on create_meetings, edit_meeting and update_meeting_schedule, but cannot archive a venue",
		},
	}),
	row("venues", "unarchiveVenue", "admin", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"venue management is admin UI only; the connector has the read-only list_venues tool and venueId/room pick inputs on create_meetings, edit_meeting and update_meeting_schedule, but cannot restore a venue",
		},
	}),
	row("attendance-plan", "setPlannedAttendance", "member", {
		tool: ["set_my_attendance", "set_attendance"],
	}),
	row("attendance-plan", "clearPlannedAttendance", "member", {
		tool: "set_my_attendance",
	}),
	row("mentorship", "setMyWillingToMentor", "self", { gap: true }),
	row("mentorship", "setMyMentorBio", "self", { gap: true }),
	row("mentorship", "requestMentor", "self", { gap: true }),
	row("mentorship", "withdrawMentorRequest", "self", { gap: true }),
	row("mentorship", "decideMentorRequest", "self", { gap: true }),
	row("mentorship", "createMentorship", "admin", { gap: true }),
	row("mentorship", "endMentorship", "admin", { gap: true }),
	row("mentorship", "setMentorshipFocus", "admin", { gap: true }),
	row("api-tokens", "generateApiToken", "self", {
		notOnConnector: {
			category: "credential management",
			reason: "minting a token is a signed-in browser step",
		},
	}),
	row("api-tokens", "revokeApiTokenFn", "self", {
		notOnConnector: {
			category: "credential management",
			reason: "revoking a token is a signed-in browser step",
		},
	}),
	row("club-logo", "uploadClubLogo", "admin", {
		notOnConnector: {
			category: "file upload",
			reason: "an image upload is a browser step",
		},
	}),
	row("club-logo", "removeClubLogoFn", "admin", {
		notOnConnector: {
			category: "file upload",
			reason: "removing the logo pairs with the browser upload",
		},
	}),
	row("availability", "setAvailability", "member", {
		tool: "set_my_attendance",
	}),
	row("availability", "clearAvailability", "member", {
		tool: "set_my_attendance",
	}),
	row("availability", "markUnavailableReleasing", "member", {
		tool: "set_my_attendance",
	}),
	row("upload-members", "previewMemberUpload", "admin", { gap: true }),
	row("upload-members", "commitMemberUpload", "admin", { gap: true }),
	row("guest-merge", "previewMergeGuests", "admin", {
		tool: "merge_guests",
	}),
	row("guest-merge", "mergeGuests", "admin", {
		tool: "merge_guests",
	}),
	row("sync-tokens", "generateSyncToken", "admin", {
		notOnConnector: {
			category: "credential management",
			reason: "the extension's sync token is minted in the browser",
		},
	}),
	row("sync-tokens", "revokeSyncTokenFn", "admin", {
		notOnConnector: {
			category: "credential management",
			reason: "the extension's sync token is revoked in the browser",
		},
	}),
	row("pathways-sync", "ingestPathwaysProgress", "admin", {
		notOnConnector: {
			category: "extension ingest",
			reason: "the browser extension posts Pathways progress",
		},
	}),
	row("clubs", "resetDemoClubFromClub", "admin", { gap: true }),
	// A gap: name, district, mission and the other profile fields are not on the
	// connector. Only `defaultLocation` and `defaultJoinUrl` are, through
	// `update_meeting_schedule` (#1699), which follows the app: officers and
	// admins (an open officer term is full admin there).
	row("clubs", "updateClubProfile", "admin", { gap: true }),
	row("clubs", "updateClubAgendaSettings", "admin", { gap: true }),
	row("clubs", "updateClubTimezone", "admin", { gap: true }),
	row("clubs", "markChartered", "admin", { gap: true }),
	row("clubs", "updateCharterDate", "admin", { gap: true }),
	row("clubs", "applyDefaultJoinUrl", "admin", { gap: true }),
	row("voting", "submitVote", "public", {
		notOnConnector: {
			category: "public path",
			reason: "a voter may be anonymous and acts as their device",
		},
	}),
	row("voting", "openVoteFn", "member", { gap: true }),
	row("voting", "closeVoteFn", "member", { gap: true }),
	row("voting", "disqualifyCandidateFn", "member", { gap: true }),
	row("voting", "undoDisqualificationFn", "member", { gap: true }),
	row("path-enrollment", "addMyPath", "self", { gap: true }),
	row("path-enrollment", "removeMyPath", "self", { gap: true }),
	row("path-enrollment", "addMemberPath", "self", { gap: true }),
	row("path-enrollment", "removeMemberPath", "self", { gap: true }),
	row("role-definitions", "createClubRole", "admin", { gap: true }),
	row("role-definitions", "updateClubRole", "admin", { gap: true }),
	row("role-definitions", "setClubRoleEnabled", "admin", { gap: true }),
	row("role-definitions", "reorderClubRoles", "admin", { gap: true }),
	row("role-definitions", "deleteClubRole", "admin", { gap: true }),
	row("role-definitions", "syncTemplateToUpcomingMeetings", "admin", {
		gap: true,
	}),
	row("dues", "createDuesPeriod", "admin", { gap: true }),
	row("dues", "updateDuesPeriod", "admin", { gap: true }),
	row("dues", "deleteDuesPeriod", "admin", { gap: true }),
	row("dues", "recordDuesPayment", "admin", { gap: true }),
	row("dues", "waiveDues", "admin", { gap: true }),
	row("dues", "undoDues", "admin", { gap: true }),
	row("guest-book-pending", "patchGuestBookPendingPlan", "admin", {
		notOnConnector: {
			category: "confirm-link step",
			reason:
				"record_guest_book only stages the plan and hands back a link; correcting it is the signed-in human's step, by design",
		},
	}),
	row("guest-book-pending", "applyGuestBookPendingPlan", "admin", {
		notOnConnector: {
			category: "confirm-link step",
			reason:
				"record_guest_book does not call this: it stages the plan, and the signed-in human applies it from the link, by design",
		},
	}),
	row("area-visits", "recordClubVisit", "areaDirector", { gap: true }),
	row("area-visits", "clearClubVisit", "areaDirector", { gap: true }),
	row("meeting-templates", "applyTemplateToMeeting", "admin", {
		tool: "apply_agenda_template",
	}),
	row("meeting-templates", "saveAgendaAsClubTemplate", "admin", {
		tool: "save_agenda_as_template",
	}),
	row("auth-context", "setActiveClub", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "which club the browser session is viewing",
		},
	}),
	row("auth-context", "setViewAs", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "the superadmin-style view-as switch for the browser session",
		},
	}),
	row("guest-invite-template", "updateGuestInviteTemplates", "admin", {
		gap: true,
	}),
	row("guest-invite-template", "resetGuestInviteTemplate", "admin", {
		gap: true,
	}),
	row("people", "mergePeopleFn", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "merging Person records across clubs",
		},
	}),
	row("officer-training", "setTrainingWindow", "admin", { gap: true }),
	row("officer-training", "resetTrainingWindow", "admin", { gap: true }),
	row("officer-training", "addTrainingRecord", "admin", { gap: true }),
	row("officer-training", "removeTrainingRecord", "admin", { gap: true }),
	row("club-agendas", "renameClubTemplate", "admin", {
		tool: "edit_agenda_template",
	}),
	row("club-agendas", "duplicateClubTemplateFn", "admin", {
		tool: "duplicate_agenda_template",
	}),
	row("club-agendas", "setClubTemplateEnabled", "admin", {
		tool: "edit_agenda_template",
	}),
	row("club-agendas", "deleteClubTemplateFn", "admin", {
		tool: "delete_agenda_template",
	}),
	row("club-agendas", "setClubDefaultTemplate", "admin", {
		tool: "set_default_agenda_template",
	}),
	row("club-agendas", "adoptStandardAgendaFn", "admin", {
		tool: "adopt_standard_agenda",
	}),
	row("speech-requests", "submitSpeechRequest", "self", { gap: true }),
	row("speech-requests", "editSpeechRequest", "self", { gap: true }),
	row("speech-requests", "withdrawMySpeechRequest", "self", { gap: true }),
	row("speech-requests", "scheduleRequestedSpeech", "admin", { gap: true }),
	row("guest-rsvp", "submitGuestRsvp", "public", {
		notOnConnector: {
			category: "public path",
			reason: "session-less RSVP from the guest's own link",
		},
	}),
	row("timings", "recordTiming", "public", {
		notOnConnector: {
			category: "UI-only state",
			reason: "the live timer page records durations as a device",
		},
	}),
	row("timings", "addTableTopicsSpeakerAsTimerFn", "public", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"the live timer page adds a Table Topics speaker as a device; the connector's record_table_topics covers the minutes",
		},
	}),
	row("timings", "removeTableTopicsSpeakerAsTimerFn", "public", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"the live timer page removes a Table Topics speaker as a device; the connector's record_table_topics covers the minutes",
		},
	}),
	row("timings", "moveTableTopicsSpeakerAsTimerFn", "public", {
		notOnConnector: {
			category: "UI-only state",
			reason:
				"the live timer page reorders a Table Topics speaker as a device; the connector's record_table_topics covers the minutes",
		},
	}),
	row("timings", "listTableTopicsSpeakersForTimerFn", "public", {
		notOnConnector: {
			category: "UI-only state",
			reason: "the live timer page lists its own Table Topics speakers",
		},
	}),
	row("progress-marks", "markMyProject", "self", { gap: true }),
	row("progress-marks", "unmarkMyProject", "self", { gap: true }),
	row("progress-marks", "markMemberProject", "self", { gap: true }),
	row("progress-marks", "unmarkMemberProject", "self", { gap: true }),
	row("impersonation", "startImpersonation", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "impersonation is a console feature",
		},
	}),
	row("impersonation", "endImpersonation", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "impersonation is a console feature",
		},
	}),
	row("action-items", "addActionItem", "admin", { gap: true }),
	row("action-items", "editActionItem", "admin", { gap: true }),
	row("action-items", "closeActionItem", "admin", { gap: true }),
	row("action-items", "restoreActionItem", "admin", { gap: true }),
	row("action-items", "removeActionItem", "admin", { gap: true }),
	row("batch-meetings", "batchCreateMeetings", "admin", {
		tool: "create_meetings",
	}),
	row("guest-pipeline", "submitGuestBook", "public", {
		notOnConnector: {
			category: "public path",
			reason: "a visitor registers themselves at the meeting",
		},
	}),
	row("guest-pipeline", "submitMeetingGuestBook", "public", {
		notOnConnector: {
			category: "public path",
			reason:
				"an online guest adds themselves to one meeting's guest list; the officer's equivalent is record_guest_book",
		},
	}),
	row("guest-pipeline", "recordGuestInvite", "admin", { gap: true }),
	row("guest-pipeline", "setGuestStage", "admin", { gap: true }),
	row("guest-pipeline", "updateGuest", "admin", { tool: "edit_guest" }),
	row("guest-pipeline", "deleteGuest", "admin", { gap: true }),
	row("guest-pipeline", "convertGuestToMember", "admin", {
		tool: "convert_guest",
	}),
	row("guest-pipeline", "linkGuestToMember", "admin", {
		tool: "convert_guest",
	}),
	row("guest-pipeline", "unlinkGuestFromMember", "admin", {
		tool: "unlink_guest",
	}),
	row("guest-pipeline", "undoGuestConversion", "admin", {
		tool: "undo_guest_conversion",
	}),
	row("guest-pipeline", "addGuestToClub", "admin", { gap: true }),
	row("guest-pipeline", "separateGuest", "admin", { gap: true }),
	row("guest-pipeline", "linkGuestAcrossClubs", "admin", { gap: true }),
	row("outreach", "setContacted", "admin", { gap: true }),
	row("outreach", "clearContacted", "admin", { gap: true }),
	row("areas", "createDistrict", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "createDivision", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "createArea", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "renameDivision", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "renameArea", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "addAreaClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "linkAreaClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "removeAreaClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "findUserForDirector", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "assignAreaDirector", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("areas", "endAreaDirectorTerm", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("access-requests", "submitAccessRequest", "public", {
		notOnConnector: {
			category: "public path",
			reason: "a signed-out person asks a club for access",
		},
	}),
	row("agenda-plan-pending", "applyAgendaPendingPlan", "admin", {
		notOnConnector: {
			category: "confirm-link step",
			reason:
				"upsert_agendas does not call this: it stages the plan, and the signed-in human applies it from the link, by design",
		},
	}),
	row("onboarding", "provisionClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "updateConsoleAdminEmail", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "archiveConsoleClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "unarchiveConsoleClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "deleteConsoleClub", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "revertConsoleClubToChartering", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("onboarding", "resetDemoClubFromConsole", "superadmin", {
		notOnConnector: {
			category: "superadmin only",
			reason: "a console feature for the platform operator, not a club officer",
		},
	}),
	row("meetings", "createMeeting", "admin", { tool: "create_meetings" }),
	row("meetings", "updateMeeting", "member", {
		tool: ["edit_meeting", "reschedule_meeting"],
	}),
	row("meetings", "updateWordOfTheDay", "member", { tool: "edit_meeting" }),
	row("meetings", "updateTableTopicsNotes", "member", {
		tool: "edit_meeting",
	}),
	row("meetings", "completeMeeting", "admin", { tool: "complete_meeting" }),
	row("meetings", "setMeetingDigitalVoting", "admin", { gap: true }),
	row("meetings", "reopenMeeting", "admin", { tool: "reopen_meeting" }),
	row("meetings", "cancelMeeting", "admin", { tool: "cancel_meeting" }),
	row("meetings", "cancelMeetingsInRange", "admin", {
		tool: "cancel_meetings_in_range",
	}),
	row("meetings", "restoreMeeting", "admin", { tool: "restore_meeting" }),
	row("role-feedback", "leaveFeedback", "public", { gap: true }),
	row("role-feedback", "deleteMyFeedback", "self", { gap: true }),
	row("role-feedback", "markMyFeedbackSeen", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "marks feedback as read in the app",
		},
	}),
	row("whats-new", "markWhatsNewSeen", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "a dismissed what's-new banner",
		},
	}),
	row("whats-new", "markFeatureSeen", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "a dismissed feature tip",
		},
	}),
	row("members", "editMember", "admin", { tool: "edit_member" }),
	row("members", "mergeMembers", "admin", { tool: "merge_members" }),
	row("members", "removeMember", "admin", { gap: true }),
	row("members", "setMemberStatus", "admin", { tool: "set_member_standing" }),
	row("members", "setMemberRole", "admin", { tool: "set_member_standing" }),
	row("members", "bulkImportMembers", "admin", { tool: "add_members" }),
	row("account-invite", "inviteMember", "admin", { gap: true }),
	row("account-invite", "inviteAllMembers", "admin", { gap: true }),
	row("sign-in-request", "requestSignIn", "public", {
		notOnConnector: {
			category: "sign-in flow",
			reason:
				"sign-in is a browser flow, and a connector caller is already authenticated",
		},
	}),
	row("picked-member-sign-in", "sendPickedMemberSignIn", "public", {
		notOnConnector: {
			category: "sign-in flow",
			reason:
				"sign-in is a browser flow, and a connector caller is already authenticated",
		},
	}),
	row("account-invite", "finishAccountClaim", "self", {
		notOnConnector: {
			category: "sign-in flow",
			reason: "claiming an account after a magic link",
		},
	}),
	row("slots", "claimSlot", "member", { tool: "claim_open_role" }),
	// `release_my_role` is own-role-only by the 2026-11-09 decision (#1568): the
	// app lets any signed-in member release or reassign any role, the connector
	// tool acts only on a slot the token owner holds. Others stay `assign_roles`.
	row("slots", "releaseSlot", "member", { tool: "release_my_role" }),
	// Holder: `confirm_my_role` (token owner holds the slot). Officer relay:
	// `confirm_roles` (#1673, reversing #1283's session-only ruling for confirm).
	row("slots", "confirmSlot", "member", {
		tool: ["confirm_my_role", "confirm_roles"],
	}),
	row("slots", "unconfirmSlot", "admin", {
		notOnConnector: {
			category: "session-bound ruling",
			reason:
				"un-confirming is a session-bound ruling not yet on the connector (confirm is: #1673)",
		},
	}),
	row("slots", "reassignSlot", "member", { tool: "release_my_role" }),
	// Own-slot-only: the tool writes a speaker slot the caller holds. Editing
	// another member's or a guest's speech stays in the app (#1571).
	row("slots", "updateSpeakerDetails", "member", {
		tool: "set_my_speech_details",
	}),
	row("slots", "linkSavedSpeech", "member", { gap: true }),
	row("slots", "addSpeakerSlot", "member", { tool: "edit_speaker_slots" }),
	row("slots", "removeSpeakerSlot", "member", { tool: "edit_speaker_slots" }),
	row("slots", "moveSpeakerSlot", "member", { tool: "edit_speaker_slots" }),
	row("slots", "moveEvaluatorSlot", "member", { tool: "edit_speaker_slots" }),
	row("slots", "addRoleSlot", "admin", { tool: "edit_role_slots" }),
	row("slots", "removeRoleSlot", "admin", { tool: "edit_role_slots" }),
	row("speeches", "archiveSpeech", "member", { gap: true }),
	row("speeches", "rescheduleSpeech", "member", { gap: true }),
	row("speeches", "editSpeechFromLog", "self", { gap: true }),
	row("speeches", "addPastSpeechFn", "self", { gap: true }),
	row("speeches", "editPastSpeechFn", "self", { gap: true }),
	row("speeches", "deletePastSpeechFn", "self", { gap: true }),
	row("oauth-grants", "disconnectConnectedApp", "self", {
		notOnConnector: {
			category: "connector management",
			reason:
				"revoking an app's access is done in the app, not by the app itself",
		},
	}),
	row("orientation", "setMyBasecampSetup", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "the member's own Basecamp setup checklist",
		},
	}),
	row("orientation", "dismissMyOrientation", "self", {
		notOnConnector: {
			category: "UI-only state",
			reason: "a dismissed orientation card",
		},
	}),
	row("orientation", "startOrientation", "admin", { gap: true }),
	row("dcp", "startScoreboard", "admin", { gap: true }),
	row("dcp", "updateGoal", "admin", { gap: true }),
	row("dcp", "applyEducationSuggestions", "admin", { gap: true }),
	row("dcp", "applyTrainingSuggestion", "admin", { gap: true }),
	row("dcp", "updateBaseMemberCount", "admin", { gap: true }),
	// Covers the rule's time of day and location only (#1514, #1699); weekday,
	// pattern, keep-ahead and enabled stay in the app. The connector follows the app:
	// officers and admins may change any of these fields.
	row("recurrence-rule", "saveClubRecurrenceRule", "admin", {
		tool: "update_meeting_schedule",
	}),
	row("recurrence-rule", "deleteClubRecurrenceRule", "admin", { gap: true }),
	row("cover", "releaseOwnSlotForCover", "member", { tool: "request_cover" }),
	row("cover", "undoReleaseForCover", "member", { tool: "request_cover" }),
	row("cover", "askForCover", "member", { tool: "request_cover" }),
	row("history-import", "uploadEasySpeakBundle", "admin", { gap: true }),
	row("history-import", "previewEasySpeakImport", "admin", { gap: true }),
	row("history-import", "applyEasySpeakImport", "admin", { gap: true }),
	row("history-import", "importEasySpeakSpeechRequests", "admin", {
		gap: true,
	}),
	row("history-import", "importEasySpeakMentors", "admin", { gap: true }),
	row("contact-preference", "setMyPreferredContact", "self", {
		tool: "set_my_contact_preference",
	}),
	row("meeting-agenda-edit", "addAgendaRowFn", "admin", {
		tool: "edit_agenda",
	}),
	row("meeting-agenda-edit", "updateAgendaRowFn", "admin", {
		tool: "edit_agenda",
	}),
	row("meeting-agenda-edit", "removeAgendaRowFn", "admin", {
		tool: "edit_agenda",
	}),
	row("meeting-agenda-edit", "moveAgendaRowFn", "admin", {
		tool: "edit_agenda",
	}),
	row("meeting-agenda-edit", "addAgendaRoleFn", "admin", { gap: true }),
	row("meeting-agenda-edit", "removeAgendaRoleFn", "admin", { gap: true }),
	row("minutes", "setAttendance", "admin", { tool: "record_attendance" }),
	row("minutes", "addMinutesGuest", "admin", { tool: "record_attendance" }),
	row("minutes", "removeMinutesGuest", "admin", { tool: "record_attendance" }),
	row("minutes", "addTableTopics", "member", { tool: "record_table_topics" }),
	row("minutes", "removeTableTopics", "member", {
		tool: "record_table_topics",
	}),
	row("minutes", "moveTableTopics", "member", { tool: "record_table_topics" }),
	row("minutes", "setMinutesAward", "member", { tool: "set_awards" }),
	row("minutes", "clearMinutesAward", "member", { tool: "set_awards" }),
	row("charter", "updateCharterTarget", "admin", { gap: true }),
	row("charter", "startCharterChecklist", "admin", { gap: true }),
	row("charter", "addCharterStep", "admin", { gap: true }),
	row("charter", "renameCharterStep", "admin", { gap: true }),
	row("charter", "setCharterStepDone", "admin", { gap: true }),
	row("charter", "removeCharterStep", "admin", { gap: true }),
	row("charter", "reorderCharterSteps", "admin", { gap: true }),
	row("charter", "addCharterHelper", "admin", { gap: true }),
	row("charter", "removeCharterHelper", "admin", { gap: true }),
	row("promo", "updatePromoTemplate", "admin", { gap: true }),
	row("promo", "resetPromoTemplate", "admin", { gap: true }),
	row("guests", "assignGuestSlot", "admin", { tool: "assign_roles" }),
	row("guests", "updateGuestProfile", "admin", { gap: true }),
];
