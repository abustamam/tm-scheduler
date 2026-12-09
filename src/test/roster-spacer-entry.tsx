/**
 * The browser half of the spacer scenarios in `roster-pairing.test.tsx`
 * (#1684): mounts `MeetingAgendaPrint` in a CLIENT root so `FitPage`'s
 * measuring effect really runs, with a roster built by the REAL
 * `buildRosterEntries`, and reports where each roster cell landed, how wide
 * each leader really is, and how many sheets the page ended up with.
 * `renderToStaticMarkup` never runs FitPage's effect.
 *
 * Bundled by `client-bundle-chrome.ts`; not a test file. Reads
 * `{ layouts, slots }` from `window.__INPUT__`.
 */
import { createRoot } from "react-dom/client";
import {
	type AgendaLayout,
	MeetingAgendaPrint,
} from "#/components/agenda/meeting-agenda-print";
import { buildRosterEntries, type RosterSlot } from "#/lib/agenda";
import { MCF_HEADER, MCF_OFFICERS, MCF_ROWS } from "#/test/mcf-agenda-fixture";

export type SpacerCellReport = {
	spacer: boolean;
	ariaHidden: boolean;
	text: string;
	top: number;
	left: number;
	right: number;
	/** Present for an entry cell; width of its dotted leader as laid out. */
	leader: { width: number; borderStyle: string; borderWidth: number } | null;
};

export type SpacerReport = {
	grid: { left: number; right: number };
	cells: SpacerCellReport[];
	/** Sheet count, and per sheet the natural height FitPage weighed against
	 *  the page height it fit it into. */
	sheets: { height: number; natural: number; scale: number }[];
};

declare global {
	interface Window {
		__report: (v: unknown) => void;
	}
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
	const input = (
		window as unknown as {
			__INPUT__: { layouts: AgendaLayout[]; slots: RosterSlot[] };
		}
	).__INPUT__;
	const roles = buildRosterEntries(input.slots);
	const out: Record<string, SpacerReport> = {};
	const fonts = (document as Document & { fonts?: { ready: Promise<unknown> } })
		.fonts;
	for (const layout of input.layouts) {
		const host = document.getElementById("root") as HTMLElement;
		host.replaceChildren();
		const root = createRoot(host);
		root.render(
			<MeetingAgendaPrint
				layout={layout}
				header={MCF_HEADER}
				roles={roles}
				officers={MCF_OFFICERS}
				explainers={[]}
				rows={MCF_ROWS}
			/>,
		);
		for (let i = 0; i < 6; i++) {
			await sleep(150);
			await fonts?.ready;
		}
		const first = document.querySelector<HTMLElement>(
			"[data-roster-entry]",
		) as HTMLElement;
		const grid = first.parentElement as HTMLElement;
		const g = grid.getBoundingClientRect();
		out[layout] = {
			grid: { left: g.left, right: g.right },
			cells: [...grid.children]
				.filter((el) => !el.hasAttribute("data-roster-gap"))
				.map((el) => {
					const h = el as HTMLElement;
					const r = h.getBoundingClientRect();
					const l = h.querySelector<HTMLElement>("[data-leader]");
					const lcs = l ? getComputedStyle(l) : null;
					return {
						spacer: h.hasAttribute("data-roster-spacer"),
						ariaHidden: h.getAttribute("aria-hidden") === "true",
						text: h.textContent ?? "",
						top: r.top,
						left: r.left,
						right: r.right,
						leader:
							l && lcs
								? {
										width: l.getBoundingClientRect().width,
										borderStyle: lcs.borderBottomStyle,
										borderWidth: Number.parseFloat(lcs.borderBottomWidth),
									}
								: null,
					};
				}),
			sheets: [...document.querySelectorAll<HTMLElement>(".agenda-page")].map(
				(sheet) => {
					const inner = sheet.querySelector<HTMLElement>("[data-fit-inner]");
					const m = /scale\(([\d.]+)\)/.exec(inner?.style.transform ?? "");
					return {
						height: sheet.offsetHeight,
						natural: inner?.scrollHeight ?? 0,
						scale: m ? Number(m[1]) : 1,
					};
				},
			),
		};
		root.unmount();
	}
	window.__report(out);
}

main().catch((e) =>
	document.documentElement.setAttribute(
		"data-error",
		encodeURIComponent(String(e?.stack ?? e)),
	),
);
