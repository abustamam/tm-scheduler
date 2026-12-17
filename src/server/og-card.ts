import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import type { MeetingShareInfo } from "#/lib/og-image-url";

// The logic is imported inside each handler, not at the top: it pulls `#/db`
// and the PNG renderer in, so every test or client harness that only IMPORTS
// this module for the server fn would otherwise need a database URL and the
// native resvg binary (same reason as `picked-member-sign-in.ts`).

/**
 * The `?v=` a page puts on its `og:image` URL (#1411): the hash of the same
 * input the endpoint hashes for its ETag, so the two cannot disagree. PUBLIC;
 * null for an unknown or archived club. Callers treat a failure as "no `?v=`".
 */
export const getClubOgVersion = createServerFn({ method: "GET" })
	.validator((d: unknown) => z.object({ clubId: z.string().uuid() }).parse(d))
	.handler(async ({ data }) => {
		const { loadPublicClubCardInput, ogCardVersion } = await import(
			"./og-card-logic"
		);
		const input = await loadPublicClubCardInput(data.clubId);
		return input ? ogCardVersion(input) : null;
	});

const meetingOgInput = z.object({
	clubId: z.string().uuid(),
	key: z.string().min(1),
	page: z.string().optional(),
});

export const getMeetingOgVersion = createServerFn({ method: "GET" })
	.validator((d: unknown) => meetingOgInput.parse(d))
	.handler(async ({ data }) => {
		const { loadPublicMeetingCardInput, ogCardVersion } = await import(
			"./og-card-logic"
		);
		const input = await loadPublicMeetingCardInput(
			data.clubId,
			data.key,
			data.page,
		);
		return input ? ogCardVersion(input) : null;
	});

/**
 * What a meeting sub-page's `head` needs (#1889), read from the same input the
 * card is drawn from, so it holds club-public facts only (date, theme, status)
 * and its `version` cannot disagree with the endpoint's ETag. Null for an
 * unknown or archived club. Callers treat a failure as "no date, no `?v=`".
 */
export const getMeetingShareInfo = createServerFn({ method: "GET" })
	.validator((d: unknown) => meetingOgInput.parse(d))
	.handler(async ({ data }): Promise<MeetingShareInfo | null> => {
		const { loadPublicMeetingCardInput, ogCardVersion } = await import(
			"./og-card-logic"
		);
		const input = await loadPublicMeetingCardInput(
			data.clubId,
			data.key,
			data.page,
		);
		return input
			? {
					version: ogCardVersion(input),
					scheduledAt: input.scheduledAt,
					timezone: input.timezone,
					theme: input.theme,
					cancelled: input.status === "cancelled",
				}
			: null;
	});
