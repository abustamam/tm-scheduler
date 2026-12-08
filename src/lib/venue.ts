/**
 * Venues (#1702, part of #1700): the pure half. A meeting's place is a club-level
 * venue (a familiar name and one free-text address) plus a room beside it. The
 * club default, the standing schedule and each meeting each carry a
 * `(venueId, room)` pair; this file holds the rules for naming and inheriting one.
 * The database half (resolving typed text to a venue) is `src/server/venue-logic.ts`.
 */

/** The pair a club default, a schedule and a meeting each store. */
export type VenueRef = { venueId: string | null; room: string | null };

/** The venue columns a label needs. */
export type VenueNames = { name: string | null; address: string | null };

/**
 * Trims the four whitespace characters the database trims too (`btrim(x, E' \t\r\n')`
 * in migration 0135, the venues CHECK and the label index). JS `trim()` also
 * strips others (a no-break space), which Postgres would not, so a label
 * compared in SQL and rendered here must use THIS trim.
 */
export function trimVenueText(s: string): string {
	return s.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
}

/** What a place is called: the familiar name, else the address. */
export function venueLabel(v: VenueNames): string {
	const name = v.name ? trimVenueText(v.name) : "";
	if (name) return name;
	return v.address ? trimVenueText(v.address) : "";
}

/**
 * The SHORT rendering (Q7): `name · room`. Null with no venue, which is how a
 * meeting with no place reads today. A room never shows without its venue.
 */
export function venueShort(
	v: VenueNames | null,
	room: string | null,
): string | null {
	if (!v) return null;
	const parts = [venueLabel(v), room?.trim()].filter(Boolean);
	return parts.length > 0 ? parts.join(" · ") : null;
}

/** The FULL rendering: the short line plus the address, when the venue has one. */
export function venueFull(
	v: VenueNames | null,
	room: string | null,
): { line: string | null; address: string | null } {
	return {
		line: venueShort(v, room),
		address: v?.address?.trim() || null,
	};
}

/**
 * The venue a meeting gets when nobody picked one (#1086): the schedule's pair
 * when the schedule has a venue, else the club default's pair. Pairs are never
 * mixed: a schedule with a venue and no room does not borrow the club's room.
 */
export function effectiveVenue(
	rule: VenueRef | null | undefined,
	club: VenueRef,
): VenueRef {
	if (rule?.venueId) return { venueId: rule.venueId, room: rule.room };
	return { venueId: club.venueId, room: club.room };
}

/**
 * The two venue strings a public payload carries beside the short label
 * (#1704): the address (through `venueFull`) and the bare venue name, never the
 * room. Blank is null for both, so every payload agrees on "nothing".
 */
export function venueParts(
	v: VenueNames | null,
	room: string | null,
): { address: string | null; venueName: string | null } {
	if (!v) return { address: null, venueName: null };
	const name = v.name ? trimVenueText(v.name) : "";
	return {
		address: venueFull(v, room).address,
		venueName: name || null,
	};
}

/**
 * The address line to draw under a venue's short label, or null when there is
 * nothing to add (#1704). An address-only venue's label IS its address (plus
 * the room, after ` · `), so the address is drawn once: the label line carries it.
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
