// The "open in maps" link for a meeting's address (#1444). Pure.
//
// A meeting's `location` is free text: a street address, a room name, or (for an
// online club) a URL someone pasted. Only the first two have a place to show on a
// map, so a URL, or nothing, gets no link.

const URL_LIKE = /^(https?:\/\/|www\.)/i;

/** The Google Maps search link for `location`, or null when there is nothing to
 *  look up: blank, or a URL. */
export function mapLink(location: string | null | undefined): string | null {
	const text = location?.trim();
	if (!text) return null;
	if (URL_LIKE.test(text)) return null;
	return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(text)}`;
}

/**
 * The Directions link for a venue (#1704): the address when there is one, else
 * the venue's name, so a migrated venue (name only) keeps the link it had. The
 * room is never part of the query: pass the venue's own name, not the short
 * label. Null with neither, or when the text is a URL.
 */
export function directionsLink(
	address: string | null | undefined,
	venueName: string | null | undefined,
): string | null {
	return mapLink(address?.trim() || venueName);
}

/**
 * The address line to draw under a venue's short label, or null when there is
 * nothing to add (#1704). An address-only venue's label IS its address (plus
 * " · room"), so the address is drawn once: the label line carries it.
 */
export function separateAddress(
	label: string | null | undefined,
	address: string | null | undefined,
): string | null {
	const addr = address?.trim();
	if (!addr) return null;
	const line = label?.trim() ?? "";
	if (line === addr || line.startsWith(`${addr} · `)) return null;
	return addr;
}
