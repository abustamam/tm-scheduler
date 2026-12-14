import { formatMeetingDate } from "#/lib/format";

/**
 * The confirm sentence for "Undo conversion" on a guest card (#1748). What the
 * undo does depends on whether the conversion created the membership or reused
 * an existing member, so the dialog says which. `createdMembership` is
 * `undefined` for a row that does not carry it; that keeps the text that
 * covers both.
 */
export function undoConversionConfirmText(
	guestName: string,
	createdMembership: boolean | undefined,
): string {
	if (createdMembership === true) {
		return (
			`Undo ${guestName}'s conversion? This removes the membership it ` +
			`created and returns them to Following up, with any roles they hold ` +
			`going back to the guest. If an admin has changed the membership or ` +
			`its roles since, the undo is refused.`
		);
	}
	if (createdMembership === false) {
		return (
			`Undo ${guestName}'s conversion? It used an existing member, so the ` +
			`member stays on the roster and only the guest card returns to ` +
			`Following up. The roles and speeches the conversion moved to the ` +
			`member go back to the guest, except any an admin has changed since, ` +
			`which stay with the member. If the conversion made the member active ` +
			`again or changed their role, the undo puts that back, unless an ` +
			`admin has changed them since; it cannot put it back for a member ` +
			`who has a sign-in account, and is refused.`
		);
	}
	return (
		`Undo ${guestName}'s conversion? This returns them to Following up, ` +
		`with the roles the conversion moved going back to the guest. If the ` +
		`conversion created the membership, it is removed. If it used an ` +
		`existing member, that member stays on the roster, and any status or ` +
		`role the conversion changed is put back unless an admin has changed it ` +
		`since; a member with a sign-in account cannot have it put back, and the ` +
		`undo is refused.`
	);
}

/** The slice of `SlotLeftWithMember` the message reads (#1769). */
export interface LeftWithMemberSlot {
	roleName: string;
	scheduledAt: Date | string;
}

/**
 * One line per role the undo left with the member (#1769), in meeting-date
 * order, dated in the club's zone. Empty when nothing stayed.
 */
export function undoLeftWithMemberLines(
	guestName: string,
	leftWithMember: readonly LeftWithMemberSlot[] | undefined,
	timeZone: string,
): string[] {
	if (!leftWithMember || leftWithMember.length === 0) return [];
	return [...leftWithMember]
		.sort(
			(a, b) =>
				new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime(),
		)
		.map(
			(slot) =>
				`${slot.roleName} on ${formatMeetingDate(slot.scheduledAt, timeZone)} ` +
				`stayed with ${guestName}, who changed it after the conversion.`,
		);
}
