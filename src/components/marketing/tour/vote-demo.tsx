import { CheckCircle2 } from "lucide-react";
import { useState } from "react";
import { TEXT_BUTTON_CLASS } from "./tour-styles";

/**
 * Scene 4 of `/tour` (#867), right half: a best-speaker ballot. One tap casts
 * one vote and the ballot locks until "Vote again".
 *
 * As on the real ballot, the names carry no numbers: a voter never sees the
 * tally (`getVoteTally` is for the Vote Counter, the meeting's Toastmaster,
 * club officers and admins). It is drawn below, apart from the ballot and labelled as the
 * Vote Counter's.
 *
 * Fictional speakers from the seed club (`src/db/seed.ts`, Harbor City
 * Speakers). The starting tallies are there so a single vote has something to
 * land on; "Vote again" puts them back, because it stands for the next person
 * holding the phone rather than a second vote by the first.
 */
export const VOTE_DEMO_SPEAKERS = [
	{ name: "Priya Nair", start: 3 },
	{ name: "Marcus Lee", start: 2 },
	{ name: "Nina Petrov", start: 4 },
] as const;

const initialTallies = () => VOTE_DEMO_SPEAKERS.map((s) => s.start);

export function VoteDemo() {
	const [tallies, setTallies] = useState<number[]>(initialTallies);
	const [votedFor, setVotedFor] = useState<number | null>(null);

	return (
		<section
			aria-label="Try it: vote for best speaker"
			className="flex flex-col gap-3 rounded-2xl border border-border bg-surface-raised p-4"
		>
			<div className="font-bold text-xs text-muted-foreground uppercase tracking-[0.08em]">
				Best speaker
			</div>
			<ul className="flex flex-col gap-2">
				{VOTE_DEMO_SPEAKERS.map((s, idx) => (
					<li key={s.name}>
						<button
							type="button"
							disabled={votedFor !== null}
							aria-label={`Vote for ${s.name}`}
							onClick={() => {
								setTallies((t) => t.map((n, j) => (j === idx ? n + 1 : n)));
								setVotedFor(idx);
							}}
							className={`flex min-h-11 w-full items-center gap-2 rounded-xl border px-3 py-2.5 text-left font-bold text-sm motion-safe:transition-colors motion-safe:duration-200 motion-safe:ease-out enabled:cursor-pointer enabled:hover:border-link-fill disabled:cursor-default ${
								votedFor === idx
									? "border-success bg-success text-success-foreground"
									: "border-border"
							}`}
						>
							{votedFor === idx ? (
								<CheckCircle2 className="size-4 shrink-0" aria-hidden />
							) : null}
							<span>{s.name}</span>
						</button>
					</li>
				))}
			</ul>
			<div className="flex h-6 items-center justify-between text-sm">
				<span aria-live="polite" className="text-muted-foreground">
					{votedFor === null ? "Tap a name." : "Vote counted."}
				</span>
				{votedFor !== null ? (
					<button
						type="button"
						onClick={() => {
							setTallies(initialTallies());
							setVotedFor(null);
						}}
						className={TEXT_BUTTON_CLASS}
					>
						Vote again
					</button>
				) : null}
			</div>
			<div
				data-testid="counter-view"
				className="border-border border-t border-dashed pt-3 text-muted-foreground text-xs"
			>
				<p className="font-bold">What the Vote Counter sees</p>
				<dl className="mt-1">
					{VOTE_DEMO_SPEAKERS.map((s, idx) => (
						<div key={s.name} className="flex justify-between">
							<dt>{s.name}</dt>
							<dd data-testid={`tally-${idx}`} className="tabular-nums">
								{tallies[idx]}
							</dd>
						</div>
					))}
				</dl>
			</div>
		</section>
	);
}
