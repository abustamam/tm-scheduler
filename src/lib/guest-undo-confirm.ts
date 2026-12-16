import { formatMeetingDate } from "#/lib/format";

/**
 * The confirm sentence for "Undo conversion" on a guest card (#1748). What the
 * undo does depends on whether the conversion created the membership or reused
 * an existing member, so the dialog says which. `createdMembership` is
 * `undefined` for a row that does not carry it; that keeps the text that
 * covers both. `editedSince` is the undo's own "an admin changed the created
 * membership" test (#1736): true selects the outcome where the undo only
 * detaches the guest and the membership stays.
 */
export function undoConversionConfirmText(
	guestName: string,
	createdMembership: boolean | undefined,
	editedSince?: boolean,
): string {
	if (createdMembership === true && editedSince === true) {
		return (
			`Undo ${guestName}'s conversion? An admin has changed the membership ` +
			`the conversion created (its status, club role or end date), so it ` +
			`is not removed: the membership stays as it is, with its roles, and ` +
			`only the guest card returns to Following up. The undo is refused ` +
			`if the membership has been merged with another record.`
		);
	}
	if (createdMembership === true) {
		return (
			`Undo ${guestName}'s conversion? This returns them to Following up. ` +
			`If an admin has changed the membership's status, club role or end ` +
			`date since, the membership and the roles it holds are left as they ` +
			`are. Otherwise the undo removes the membership the conversion ` +
			`created, handing back the roles it gave them that are still the ` +
			`member's. Either way the undo is refused if the membership has been ` +
			`merged with another record; the removal is also refused if the ` +
			`member has a sign-in account, and can be refused if the membership ` +
			`has picked up history of its own.`
		);
	}
	if (createdMembership === false) {
		return (
			`Undo ${guestName}'s conversion? It used an existing member, so the ` +
			`membership is not deleted: it stays, and the guest card returns to ` +
			`Following up. ` +
			`Which of the roles and speeches the conversion moved go back to the ` +
			`guest, and whether a status or role it changed is put back, depends ` +
			`on what has changed since. Where the conversion changed the ` +
			`member's status or role, the undo can be refused for a member who ` +
			`has a sign-in account.`
		);
	}
	return (
		`Undo ${guestName}'s conversion? This returns them to Following up. If ` +
		`the conversion created the membership: when an admin has changed its ` +
		`status, club role or end date since, the membership and the roles it ` +
		`holds are left as they are; otherwise the undo removes it, and can ` +
		`be refused if it has picked up history of its own. If it used an ` +
		`existing member, the membership is not deleted. Which roles and speeches go ` +
		`back to the guest, and whether a status or role the conversion ` +
		`changed is put back, depends on what has changed since, and the undo ` +
		`can be refused for a member who has a sign-in account.`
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
