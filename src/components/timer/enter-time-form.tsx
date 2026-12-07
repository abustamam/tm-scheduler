// src/components/timer/enter-time-form.tsx
//
// "Timed it on another stopwatch? Type it in." (#1695). The marks are the
// page's; this form only holds the name and the time as typed.
import { useId, useState } from "react";
import {
	cleanName,
	MAX_NAME_LENGTH,
	parseMark,
} from "#/components/timer/timer-presets";
import { Button } from "#/components/ui/button";

export const inputClass =
	"block min-h-11 w-full rounded-md border border-border bg-background px-3 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-invalid:border-destructive";

export function EnterTimeForm({
	disabled,
	onSave,
}: {
	disabled: boolean;
	/** The error to show, or null when the time was saved. */
	onSave: (name: string, time: string) => string | null;
}) {
	const [name, setName] = useState("");
	const [time, setTime] = useState("");
	const [error, setError] = useState<string | null>(null);
	const errorId = useId();
	const describedBy = error ? errorId : undefined;

	return (
		<section aria-labelledby="enter-time" className="space-y-2">
			<h2 id="enter-time" className="font-semibold text-xl">
				Enter a time
			</h2>
			<p className="text-muted-foreground text-sm">
				Timed it on another stopwatch? Type it in. It uses the marks above.
			</p>
			<form
				aria-label="Enter a time"
				className="flex flex-wrap items-end gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					const failure = onSave(name, time);
					setError(failure);
					if (failure) return;
					setName("");
					setTime("");
				}}
			>
				<label className="min-w-40 flex-1 space-y-1.5 text-sm font-semibold">
					Name
					<input
						value={name}
						onChange={(e) => {
							setName(e.target.value);
							setError(null);
						}}
						maxLength={MAX_NAME_LENGTH}
						autoComplete="off"
						aria-invalid={error !== null && cleanName(name) === null}
						aria-describedby={describedBy}
						className={inputClass}
					/>
				</label>
				<label className="w-28 space-y-1.5 text-sm font-semibold">
					Time
					<input
						value={time}
						onChange={(e) => {
							setTime(e.target.value);
							setError(null);
						}}
						inputMode="numeric"
						autoComplete="off"
						placeholder="m:ss"
						aria-invalid={error !== null && parseMark(time) === null}
						aria-describedby={describedBy}
						className={`${inputClass} tabular-nums`}
					/>
				</label>
				<Button
					type="submit"
					variant="outline"
					className="min-h-11"
					disabled={disabled}
				>
					Save time
				</Button>
			</form>
			{error ? (
				<p id={errorId} role="alert" className="text-destructive text-sm">
					{error}
				</p>
			) : null}
		</section>
	);
}
