/** The longest a venue's address may be (#1703). One value for the form's
 *  `maxLength` and the server's refusal, so they cannot drift apart. */
export const VENUE_ADDRESS_MAX = 500;

/** The input a refusal belongs to (`VenueFieldError.field`). */
export type VenueField = "name" | "address" | "room";

const FIELD_MARK = /^\[venue-field:(name|address|room)\] /;

/**
 * A server fn's thrown error reaches the browser as a plain `Error` carrying
 * only its message, so a `VenueFieldError`'s `field` is lost on the way. The
 * venue server fns put it in front of the message with this, and the form takes
 * it off again with {@link parseVenueFieldError}.
 */
export function markVenueField(field: VenueField, message: string): string {
	return `[venue-field:${field}] ${message}`;
}

/** The field a marked message names (null when it names none) and the message
 *  to show. Any other error is returned with `field: null`. */
export function parseVenueFieldError(err: unknown): {
	field: VenueField | null;
	message: string;
} {
	const message = err instanceof Error ? err.message : "Something went wrong.";
	const m = FIELD_MARK.exec(message);
	return m
		? { field: m[1] as VenueField, message: message.slice(m[0].length) }
		: { field: null, message };
}
