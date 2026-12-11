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
			`conversion moved go back to the guest, who returns to Following up. ${tail}`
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
