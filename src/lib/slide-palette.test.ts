import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TIMER_SIGNAL_HEX } from "./slide-palette";

const CSS = readFileSync(
	resolve(dirname(fileURLToPath(import.meta.url)), "..", "styles.css"),
	"utf8",
);

const token = (name: string): string | null =>
	CSS.match(
		new RegExp(`--color-timer-${name}:\\s*(#[0-9a-fA-F]{6})\\s*;`),
	)?.[1] ?? null;

describe("the PPTX signal-dot hexes (#1772)", () => {
	// protects=TIMER_SIGNAL_HEX (the PPTX dots) equals --color-timer-green / -yellow / -red in styles.css, which the HTML deck's text-timer-* dots resolve to, so the room and the exported file show the same three colours;
	// fails_when=either side is retuned without the other, or a token is renamed or removed so it can no longer be read;
	// no_claim=that Tailwind emits text-timer-* (the markup test reads the classes) or the contrast of any colour
	it("match the --color-timer-* tokens in styles.css", () => {
		for (const tone of ["green", "yellow", "red"] as const) {
			const css = token(tone);
			expect(
				css,
				`--color-timer-${tone} not found in styles.css`,
			).not.toBeNull();
			expect(TIMER_SIGNAL_HEX[tone].toLowerCase()).toBe(css?.toLowerCase());
		}
	});
});
