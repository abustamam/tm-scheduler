import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { MEETING_RECAP_REFUSED_MESSAGE } from "#/lib/meeting-recap";
import { getSessionUser } from "./guards";
import {
	loadPublicMeetingRecapData,
	requirePublicMeetingRecapAccess,
} from "./meeting-recap-logic";

// Meeting recap (#1759). The db-touching logic lives in
// `meeting-recap-logic.ts` so it can't drag `#/db` → `pg` into the browser
// bundle; this module exports ONLY createServerFns + types
// (`server-modules.guard.test.ts`).
//
// Nothing here SENDS anything (ADR-0028). No separate access fn: the rule is
// the lineup's, so the sheet reuses the `getLineupBlastAccess` answer the
// meeting page already fetches.
export type { MeetingRecapData } from "#/lib/meeting-recap";

const inputSchema = z.object({
	meetingId: z.uuid(),
	/** The Toastmaster arm's self-asserted roster id (ADR-0010), or null. */
	selfMemberId: z.uuid().nullable().optional(),
});

/**
 * What the recap sheet drafts from. Session OPTIONAL, as for the lineup: an
 * anonymous Toastmaster passes on the slot they hold. Refuses with one generic
 * message, an archived club and an unknown meeting included.
 */
export const getMeetingRecap = createServerFn({ method: "GET" })
	.validator((input: unknown) => inputSchema.parse(input))
	.handler(async ({ data }) => {
		const user = await getSessionUser();
		await requirePublicMeetingRecapAccess({
			meetingId: data.meetingId,
			sessionUserId: user?.id ?? null,
			selfMemberId: data.selfMemberId ?? null,
		});
		const recap = await loadPublicMeetingRecapData(data.meetingId);
		// Archived between the two reads: the same refusal, never a distinct one.
		if (!recap) throw new Error(MEETING_RECAP_REFUSED_MESSAGE);
		return recap;
	});
