/**
 * The browser half of `roster-pairing.test.tsx`: mounts `MeetingAgendaPrint`
 * with a roster built by the REAL `buildRosterEntries` from slots in a club's
 * order, and reports where every roster cell landed. jsdom does no layout, so
 * "Speaker N and Evaluator N share a row" can only be read here.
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

export type RosterCellReport = {
	/** Role label, or "" for the gap spacer. */
	label: string;
	gap: boolean;
	ariaHidden: boolean;
	text: string;
	top: number;
	bottom: number;
	left: number;
	right: number;
	borderBottom: string;
	background: string;
};

export type RosterReport = {
	grid: { left: number; right: number; top: number };
	cells: RosterCellReport[];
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
	const out: Record<string, RosterReport> = {};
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
		for (let i = 0; i < 4; i++) await sleep(150);
		const first = document.querySelector<HTMLElement>(
			"[data-roster-entry]",
		) as HTMLElement;
		const grid = first.parentElement as HTMLElement;
		const g = grid.getBoundingClientRect();
		out[layout] = {
			grid: { left: g.left, right: g.right, top: g.top },
			cells: [...grid.children].map((el) => {
				const h = el as HTMLElement;
				const r = h.getBoundingClientRect();
				const cs = getComputedStyle(h);
				return {
					label: h.querySelector("span")?.textContent ?? "",
					gap: h.hasAttribute("data-roster-gap"),
					ariaHidden: h.getAttribute("aria-hidden") === "true",
					text: h.textContent ?? "",
					top: r.top,
					bottom: r.bottom,
					left: r.left,
					right: r.right,
					borderBottom: cs.borderBottomStyle,
					background: cs.backgroundColor,
				};
			}),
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
