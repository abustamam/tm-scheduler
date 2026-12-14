/**
 * `get_meeting_recap` — draft the follow-up message after a completed
 * meeting (#1761).
 *
 * Read-only, so it takes no planHash. It returns the SAME draft the Meeting
 * recap sheet copies: both build it with `buildMeetingRecap` from the same
 * `loadPublicMeetingRecapData`.
 *
 * Authorized against the club derived FROM THE MEETING
 * (`authorizeTokenForMeeting`), like `get_lineup_blast`: an admin or an
 * officer of the club and nobody else. NARROWER than the sheet, deliberately
 * (a Toastmaster who is neither cannot hold a working token).
 *
 * Guests appear by first name only; no contact details.
 */
import { z } from "zod";
import { buildMeetingRecap, mayDraftMeetingRecap } from "#/lib/meeting-recap";
import { loadPublicMeetingRecapData } from "#/server/meeting-recap-logic";
import { authorizeTokenForMeeting } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";

const inputSchema = { meetingId: z.string().uuid() };

export const getMeetingRecapTool: McpToolDefinition = {
	name: "get_meeting_recap",
	audience: "officer",
	annotations: { readOnlyHint: true },
	config: {
		title: "Get meeting recap",
		description:
			"Draft the follow-up message an officer sends after a meeting: who " +
			"held each role, the speeches, Table Topics speakers, award winners, " +
			"how many attended, and the next meeting's open roles with a link to " +
			"claim them. Use it after complete_meeting, when someone wants to tell " +
			"the club what happened. Returns a subject, plain text (for WhatsApp " +
			"or chat) and HTML (for email). Read-only: nothing is sent; a person " +
			"copies and sends it. Guests appear by first name only. Refused unless " +
			"the meeting is completed; a cancelled meeting is refused as LOCKED.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club } = await authorizeTokenForMeeting(ctx, args.meetingId);
		// DOCUMENTS the shared rule; it does not enforce anything. The token check
		// above already admitted only an admin or an officer, so this cannot
		// refuse. Do not read it as a gate.
		const permitted = mayDraftMeetingRecap({
			isAdmin: club.via === "admin",
			isOfficer: club.via === "officer",
			holdsToastmasterSlot: false,
		});
		if (!permitted) {
			throw new McpError(
				"FORBIDDEN",
				"You are not an admin or officer of that club.",
			);
		}

		// Null only for an archived club or a vanished meeting, both already
		// refused above. A cancelled or unfinished meeting throws LOCKED /
		// VALIDATION from the loader; let those propagate.
		const data = await loadPublicMeetingRecapData(args.meetingId);
		if (!data) throw new McpError("NOT_FOUND", "Meeting not found.");
		const recap = buildMeetingRecap(data);
		return {
			meetingId: args.meetingId,
			clubId: club.clubId,
			subject: recap.subject,
			text: recap.text,
			html: recap.html,
		};
	},
};
