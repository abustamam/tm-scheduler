import type { MeetingOgShare, OgPageKey } from "#/lib/og-image-url";
import { getMeetingShareInfo } from "#/server/og-card";

/**
 * A sub-page loader's one call (#1889): the share facts for `page`, with the
 * page key kept beside them so `head` reads the SAME value for `?page=`. A
 * failed lookup gives `info: null` (no date, no `?v=`), never a failed page.
 *
 * Lives in `lib/`, not in `server/og-card.ts`: a server-fn module may export
 * only server fns and types, or the plain function would ship in the client
 * bundle with the module's `#/db` import (`server-modules.guard.test.ts`).
 */
export function loadMeetingOgShare(i: {
	clubUuid: string;
	key: string;
	page: OgPageKey | null;
}): Promise<MeetingOgShare> {
	return getMeetingShareInfo({
		data: { clubId: i.clubUuid, key: i.key, page: i.page ?? undefined },
	})
		.catch(() => null)
		.then((info) => ({ clubUuid: i.clubUuid, page: i.page, info }));
}
