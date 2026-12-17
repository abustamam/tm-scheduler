import { APP_LOCALE, meetingHeading } from "#/lib/format";
import { type MetaTag, shareMeta } from "#/lib/share-meta";

/** The generated card's size: the endpoint renders it, the head declares it (#1411). */
export const OG_IMAGE_WIDTH = 1200;
export const OG_IMAGE_HEIGHT = 630;

export const OG_IMAGE_SIZE_META: MetaTag[] = [
	{ property: "og:image:width", content: String(OG_IMAGE_WIDTH) },
	{ property: "og:image:height", content: String(OG_IMAGE_HEIGHT) },
];

/** `path` with the card's version as `?v=`; no version, no query. */
export function ogImagePath(
	path: string,
	version: string | null | undefined,
): string {
	return version ? `${path}?v=${version}` : path;
}

/**
 * The club card's image path, or undefined when the id is missing (the caller
 * then keeps the default share image: never `/api/og/club/undefined.png`).
 */
export function clubOgImage(
	clubUuid: string | null | undefined,
	version: string | null | undefined,
): string | undefined {
	return clubUuid
		? ogImagePath(`/api/og/club/${clubUuid}.png`, version)
		: undefined;
}

/**
 * The page label a meeting sub-page's card carries (#1889). A fixed allowlist:
 * the text is a constant, never user input, and an unknown `?page=` draws no
 * label. Lives here (not in the server module) so a route can import it.
 */
export const OG_PAGE_LABELS = {
	agenda: "Agenda",
	print: "Printable agenda",
	present: "Slides",
	word: "Word of the Day",
	rsvp: "RSVP",
	vote: "Vote",
	feedback: "Feedback",
	"guest-book": "Guest book",
} as const;

export type OgPageKey = keyof typeof OG_PAGE_LABELS;

/** The key when `page` is on the allowlist, else null. Own keys only. */
export function ogPageKeyOf(page: string | null | undefined): OgPageKey | null {
	return typeof page === "string" && Object.hasOwn(OG_PAGE_LABELS, page)
		? (page as OgPageKey)
		: null;
}

/**
 * The meeting card's image path; undefined when an id is missing. `?page=`
 * comes first, then `?v=`; no query when both are absent.
 */
export function meetingOgImage(
	clubUuid: string | null | undefined,
	meetingKey: string | null | undefined,
	version: string | null | undefined,
	page?: OgPageKey | null,
): string | undefined {
	if (!clubUuid || !meetingKey) return undefined;
	const base = `/api/og/meeting/${clubUuid}/${encodeURIComponent(meetingKey)}.png`;
	const query = [
		page ? `page=${encodeURIComponent(page)}` : null,
		version ? `v=${version}` : null,
	].filter(Boolean);
	return query.length ? `${base}?${query.join("&")}` : base;
}

/** The public facts a sub-page's head needs, from the card's own input. */
export interface MeetingShareInfo {
	/** `ogCardVersion` of this page's card input: the `?v=`. */
	version: string;
	scheduledAt: string;
	timezone: string;
	theme: string | null;
	cancelled: boolean;
}

/** What a sub-page's loader hands its `head` (see `getMeetingShareInfo`). */
export interface MeetingOgShare {
	clubUuid: string;
	/**
	 * The page key the card was looked up with. The head reads it from here, so
	 * the `?page=` in the URL and the page hashed into `?v=` come from ONE value
	 * (set once per route, in `loadMeetingOgShare`).
	 */
	page: OgPageKey | null;
	/** Null when the lookup failed: the head then drops the date and `?v=`. */
	info: MeetingShareInfo | null;
}

export interface MeetingPageShareInput {
	clubName: string;
	/** The URL's meeting key, as the canonical route passes it. */
	meetingKey: string;
	og: MeetingOgShare | undefined;
	/** What the page is, lower case, for the title ("agenda"). */
	noun: string;
	/** The page's path, for `og:url`. */
	path: string;
	/** Keep a deliberate `<title>` (a PDF filename, a tab title). */
	documentTitle?: string;
	/** Robots tags the route already carries. */
	robots?: MetaTag[];
}

/**
 * The head of a meeting sub-page (#1889): the meeting card as `og:image` and a
 * meeting-specific title and description. PRIVACY: club name, date, theme and
 * a constant noun only; nothing roster-derived.
 */
export function meetingPageShare(i: MeetingPageShareInput): MetaTag[] {
	const info = i.og?.info ?? null;
	let title = `${i.clubName} ${i.noun}`;
	let description = `The ${i.noun} for ${i.clubName}'s meeting.`;
	if (info) {
		const when = meetingHeading(info.theme, info.scheduledAt, info.timezone);
		const dateLong = new Intl.DateTimeFormat(APP_LOCALE, {
			month: "short",
			day: "numeric",
			year: "numeric",
			timeZone: info.timezone,
		}).format(new Date(info.scheduledAt));
		title = `${title} · ${dateLong}`;
		description = `The ${i.noun} for ${i.clubName}'s meeting on ${when.detailDate ?? when.title}.`;
	}
	const cancelled = info?.cancelled === true;
	const meta = shareMeta({
		title: cancelled ? `Cancelled: ${title}` : title,
		description: cancelled
			? `This meeting is cancelled. ${description}`
			: description,
		path: i.path,
		image: meetingOgImage(
			i.og?.clubUuid,
			i.meetingKey,
			info?.version,
			i.og?.page,
		),
		extra: [...OG_IMAGE_SIZE_META, ...(i.robots ?? [])],
	});
	return i.documentTitle
		? meta.map((t) => ("title" in t ? { title: i.documentTitle as string } : t))
		: meta;
}
