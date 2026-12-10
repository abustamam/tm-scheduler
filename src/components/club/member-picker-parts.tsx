import { formatLastServed, type PickerRow } from "#/lib/agenda";

/** The bottom sheet both member pickers (Assign, Nudge) open in. One constant
 *  so the two cannot drift, and so a geometry test can read it. */
export const PICKER_SHEET_CLASS = "max-h-[90svh] overflow-y-auto";

/** Only the NAME recedes for a Not-available member (#377). Dimming the whole
 *  row would drag the muted sub-line and the amber "Never done this role" hint
 *  below WCAG AA; the "Not available" tag carries the semantic signal. */
export function pickerNameClass(row: { unavailable: boolean }) {
	return row.unavailable ? "text-muted-foreground" : undefined;
}

/** A member row's history with the role being filled: "Last: <date>" or the
 *  amber "Never done this role". Shared so Assign and Nudge read the same. */
export function PickerHistory({ row }: { row: PickerRow }) {
	return row.lastServedAt ? (
		<span className="text-muted-foreground text-xs">
			Last: {formatLastServed(row.lastServedAt)}
		</span>
	) : (
		<span className="font-semibold text-warning-foreground text-xs">
			Never done this role
		</span>
	);
}

/** ISO recency for one role (memberId → ISO date) revived into Dates for
 *  `buildPickerRows`. */
export function reviveRecency(
	iso: Readonly<Record<string, string>> | undefined,
): Record<string, Date> {
	const out: Record<string, Date> = {};
	for (const [memberId, d] of Object.entries(iso ?? {})) {
		out[memberId] = new Date(d);
	}
	return out;
}
