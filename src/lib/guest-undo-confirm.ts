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
	const tail =
		`If an admin has changed the member's status or role since, the member ` +
		`stays as set and keeps their roles, and only the guest card returns to ` +
		`Following up.`;
	if (createdMembership === true) {
		return (
			`Undo ${guestName}'s conversion? This removes the membership it ` +
			`created and returns them to Following up, with any roles they hold ` +
			`going back to the guest. ${tail}`
		);
	}
	if (createdMembership === false) {
		return (
			`Undo ${guestName}'s conversion? It used an existing member, so that ` +
			`member stays on the roster with their account. Only the roles the ` +
			`conversion moved go back to the guest, who returns to Following up. ` +
			`If the conversion had made them active again or changed their role, ` +
			`a member without a sign-in account is put back as they were; one ` +
			`with an account is not, and the undo is refused unless an admin has ` +
			`changed them since. ${tail}`
		);
	}
	return (
		`Undo ${guestName}'s conversion? This returns them to Following up, ` +
		`with any roles the conversion moved going back to the guest. If the ` +
		`conversion created the membership, it is removed. If it used an ` +
		`existing member, that member stays on the roster and keeps their ` +
		`account. ${tail}`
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
