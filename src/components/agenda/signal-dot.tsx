/** The coloured dot before a timing mark (#1772). Decoration only: the word
 *  after it names the colour, so the text stays in the ink it always had. */
export const SIGNAL_DOT_CLASS = {
	green: "text-timer-green",
	yellow: "text-timer-yellow",
	red: "text-timer-red",
} as const;

export function SignalDot({ tone }: { tone: keyof typeof SIGNAL_DOT_CLASS }) {
	return (
		<span
			aria-hidden="true"
			data-testid="signal-dot"
			className={SIGNAL_DOT_CLASS[tone]}
		>
			●
		</span>
	);
}
