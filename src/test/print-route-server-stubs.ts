/**
 * Stand-ins for the server modules the print route imports, for the
 * CLIENT bundle `print-fallback-entry.tsx` builds (see `client-bundle-chrome.ts`).
 * The bundle renders `PrintAgendaView`, which never calls any of them; they are
 * the route file's top-level imports, and the real ones reach `#/db`.
 */
const notInTheHarness = (name: string) => () => {
	throw new Error(`${name} is not available in the print client harness`);
};

export const getPublicMeetingByKey = notInTheHarness("getPublicMeetingByKey");
export const getClubLogoMeta = notInTheHarness("getClubLogoMeta");
export const resolveClubOrRedirect = notInTheHarness("resolveClubOrRedirect");
/** The loader helper lives in `lib/`, not `server/`, but imports `og-card` (`#/db`). Never called: the
 *  bundle renders `PrintAgendaView` only. Returns the real shape so a call would not throw. */
export const loadMeetingOgShare = async (i: {
	clubUuid: string;
	page: string | null;
}) => ({ clubUuid: i.clubUuid, page: i.page, info: null });
