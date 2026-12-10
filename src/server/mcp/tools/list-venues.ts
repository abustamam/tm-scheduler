/**
 * `list_venues` — the club's venues, so Claude can pick an exact `venueId` for
 * `create_meetings`, `edit_meeting` and `update_meeting_schedule` (#1705, part 4
 * of #1700).
 *
 * Read-only, `audience: "member"`: any active member may read it, since a
 * venue's address is already public on every meeting. Only THIS club's venues
 * are read (`loadClubVenues` filters by club id), and archived ones only when
 * asked for by an officer (`includeArchived` is officer-only, as in the app).
 * Creating or editing a venue stays in the app.
 */
import { z } from "zod";
import { db } from "#/db";
import { loadClubVenues } from "#/server/venue-logic";
import { authorizeToken, NOT_OFFICER_MESSAGE } from "../authz-logic";
import { McpError } from "../errors";
import type { McpToolDefinition } from "../tool";

export const LIST_VENUES_TOOL = "list_venues";

const inputSchema = {
	clubId: z.string().uuid(),
	includeArchived: z
		.boolean()
		.optional()
		.describe(
			"Also list archived venues. Officers only; a plain member who sends true is refused. Default false.",
		),
};

export const listVenuesTool: McpToolDefinition = {
	name: LIST_VENUES_TOOL,
	audience: "member",
	annotations: { readOnlyHint: true },
	config: {
		title: "List venues",
		description:
			"List the club's venues: venueId, name, address and whether it is archived. " +
			"Archived venues are left out unless an admin or officer sends includeArchived: true. Pass a " +
			"venueId (and optionally a room) to create_meetings, edit_meeting or " +
			"update_meeting_schedule to set a meeting's place exactly. Venues are " +
			"created and edited in the app, not here.",
		inputSchema,
	},
	handler: async (input, ctx) => {
		const args = z.object(inputSchema).parse(input);
		const { club } = await authorizeToken(ctx, args.clubId);
		// Archived venues are officer-only, as `listClubVenues` in the app (#1703):
		// a plain member (or a TMOD) who asks for them is refused, not trimmed.
		if (args.includeArchived && club.via === "member") {
			throw new McpError("FORBIDDEN", NOT_OFFICER_MESSAGE);
		}
		const rows = await loadClubVenues(db, club.clubId, {
			includeArchived: args.includeArchived ?? false,
		});
		return {
			clubId: club.clubId,
			venues: rows.map((v) => ({
				venueId: v.id,
				name: v.name,
				address: v.address,
				archived: v.archived,
			})),
		};
	},
};
