/** "1 day", "2 days"; pass `pluralForm` for an irregular plural ("speech", "speeches"). */
export function plural(
	n: number,
	singular: string,
	pluralForm = `${singular}s`,
): string {
	return `${n} ${n === 1 ? singular : pluralForm}`;
}
