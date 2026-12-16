// The Timing rows' coloured pill, read back out of the RENDERED minutes PDF
// (#1771).
//
// `minutes-pdf-logic.test.ts` checks the element tree `timingRowElement`
// returns. That cannot see layout: react-pdf measures a flex item's text at the
// row's full width and only then shrinks the box, so a long label used to run
// underneath the pill and squeeze it, with every element-tree assertion green.
// So this file renders the REAL entry point (`renderMinutesPdf`, with the same
// mocked reads as `minutes-pdf-bounds.test.ts`), inflates the page's content
// stream with the repo's own reader, and walks it with a small interpreter that
// tracks the translation stack, so it can say where the pill's filled rect and
// each line of the label's text actually sit on the page.
import { describe, expect, it, vi } from "vitest";
import { readPdfContent } from "#/test/pdf-content";

const stored: {
	meeting: Record<string, unknown>;
	club: Record<string, unknown>;
} = { meeting: {}, club: {} };

vi.mock("#/db", () => {
	const chain = (cols: Record<string, unknown>) => {
		const self = {
			from: () => self,
			where: () => self,
			limit: () =>
				Promise.resolve(["name" in cols ? stored.club : stored.meeting]),
		};
		return self;
	};
	return { db: { select: chain } };
});

const minutes: { data: unknown; program: unknown[] } = {
	data: null,
	program: [],
};

vi.mock("./minutes-logic", () => ({
	loadMinutes: () => Promise.resolve(minutes.data),
	loadMinutesProgram: () => Promise.resolve(minutes.program),
}));

import { MINUTES_RENDER_CAPS } from "#/lib/minutes-render-caps";
import { TIMER_BAND_HEX } from "#/lib/timing-band";
import { buildTimingSection, renderMinutesPdf } from "./minutes-pdf-logic";

/** LETTER with 48pt side padding: the content box the row lives in. */
const CONTENT_RIGHT = 612 - 48;

interface TextRun {
	text: string;
	size: number;
	/** Absolute x of the run's left edge. */
	left: number;
	/** Absolute x of the end of its advance, trailing space included. */
	right: number;
	/** The tightest clip active when it was drawn, absolute x, or Infinity. */
	clipRight: number;
}
interface FilledRect {
	color: [number, number, number];
	left: number;
	width: number;
}

/**
 * Walk the content stream: `q`/`Q` push and pop an x translation, `cm` adds one,
 * `BT` starts a run at the current x, and the first `cm` after its `ET` is the
 * run's advance width (react-pdf emits `1 0 0 1 <width> 0 cm` after each text
 * line). A path closed by `W n` is a clip, a `re` followed by `f` a fill. Only
 * x is tracked: the rows are laid out horizontally and every scale here is 1.
 */
function readLayout(stream: string): { runs: TextRun[]; rects: FilledRect[] } {
	const runs: TextRun[] = [];
	const rects: FilledRect[] = [];
	const stack: { tx: number; clipRight: number }[] = [
		{ tx: 0, clipRight: Number.POSITIVE_INFINITY },
	];
	const top = () => stack[stack.length - 1];
	let color: [number, number, number] = [0, 0, 0];
	let size = 0;
	let pending: {
		left: number;
		clipRight: number;
		size: number;
		text: string;
	} | null = null;
	let path: number[] = [];
	let lastRect: { x: number; w: number } | null = null;
	let bt: { left: number; clipRight: number } | null = null;
	let text = "";
	const nums = (line: string) => line.split(/\s+/).slice(0, -1).map(Number);
	for (const raw of stream.split("\n")) {
		const line = raw.trim();
		if (line === "q") stack.push({ ...top() });
		else if (line === "Q") {
			if (stack.length > 1) stack.pop();
		} else if (line.endsWith(" cm")) {
			const [, , , , e] = nums(line);
			if (pending !== null) {
				runs.push({
					text: pending.text,
					size: pending.size,
					left: pending.left,
					right: pending.left + e,
					clipRight: pending.clipRight,
				});
				pending = null;
			}
			top().tx += e;
		} else if (line === "BT") {
			bt = { left: top().tx, clipRight: top().clipRight };
			text = "";
		} else if (line.endsWith(" Tf")) {
			size = Number(line.split(/\s+/)[1]);
		} else if (line.endsWith(" TJ") || line.endsWith(" Tj")) {
			for (const m of line.matchAll(/<([0-9a-f]+)>/g)) {
				for (let i = 0; i < m[1].length; i += 2) {
					text += String.fromCharCode(
						Number.parseInt(m[1].slice(i, i + 2), 16),
					);
				}
			}
		} else if (line === "ET") {
			if (bt !== null) pending = { ...bt, size, text };
			bt = null;
		} else if (line.endsWith(" scn")) {
			const [r, g, b] = nums(line);
			if (b !== undefined) color = [r, g, b];
		} else if (line.endsWith(" re")) {
			const [x, , w] = nums(line);
			lastRect = { x: top().tx + x, w };
			path = [top().tx + x, top().tx + x + w];
		} else if (/ [mlc]$/.test(line)) {
			// `m` starts a new path: a stroked border earlier in the stream never
			// reaches a `W n` or an `f`, so without this it would leak its extent in.
			if (line.endsWith(" m")) path = [];
			const n = nums(line);
			for (let i = 0; i < n.length; i += 2) path.push(top().tx + n[i]);
		} else if (line === "W n") {
			if (path.length > 0) {
				top().clipRight = Math.min(top().clipRight, Math.max(...path));
			}
			path = [];
		} else if (line === "f") {
			if (lastRect !== null) {
				rects.push({ color, left: lastRect.x, width: lastRect.w });
			}
			lastRect = null;
			path = [];
		}
	}
	return { runs, rects };
}

const rgb = (hex: string): [number, number, number] => [
	Number.parseInt(hex.slice(1, 3), 16) / 255,
	Number.parseInt(hex.slice(3, 5), 16) / 255,
	Number.parseInt(hex.slice(5, 7), 16) / 255,
];
const sameColor = (a: number[], b: number[]) =>
	a.every((v, i) => Math.abs(v - b[i]) < 0.002);

const alnum = (s: string) => s.replace(/[^A-Za-z0-9:]/g, "");

/** One timing row, rendered through the real document, then read back. */
async function renderRow(over: {
	roleName: string;
	assigneeName: string;
	elapsedSeconds?: number;
}) {
	stored.meeting = {
		clubId: "club-1",
		scheduledAt: new Date("2026-08-04T01:00:00Z"),
		theme: null,
		wordOfTheDay: null,
	};
	stored.club = { name: "Harbor City Speakers", timezone: "UTC" };
	minutes.data = {
		members: [],
		guests: [],
		counts: { present: 0, absent: 0, excused: 0, unmarked: 0, guests: 0 },
		actionItems: { open: [], resolved: [] },
		tableTopicsSpeakers: [],
		awards: [],
		timings: [
			{
				slotId: "slot-1",
				tableTopicsSpeakerId: null,
				roleName: over.roleName,
				assigneeName: over.assigneeName,
				isGuest: false,
				elapsedSeconds: over.elapsedSeconds ?? 330,
				markGreen: 5,
				markYellow: 6,
				markRed: 7,
			},
		],
	};
	minutes.program = [];
	const bytes = await renderMinutesPdf("meeting-1");
	const { runs, rects } = readLayout(readPdfContent(bytes).streams.join("\n"));
	const green = rgb(TIMER_BAND_HEX.green.fill);
	const pills = rects.filter((r) => sameColor(r.color, green));
	// The label's lines: 11pt runs whose text is part of the row's own text.
	// Matched on content, so the title, the section heading and any other 11pt
	// line on the page are not mistaken for it.
	const model = buildTimingSection(
		minutes.data as Parameters<typeof buildTimingSection>[0],
	)?.rows[0];
	const expected = alnum(`${model?.label} — ${model?.clock}`);
	const label = runs.filter(
		(r) =>
			r.size === 11 &&
			alnum(r.text).length > 0 &&
			expected.includes(alnum(r.text)),
	);
	return { pills, label, expected, runs };
}

/** Where the label visibly ends: clipped, and without trailing-space advance. */
function visibleRight(r: TextRun): number {
	const trailing = r.text.length - r.text.trimEnd().length;
	return Math.min(r.right - trailing * 0.278 * r.size, r.clipRight);
}
const unclippedRight = (r: TextRun) =>
	r.right - (r.text.length - r.text.trimEnd().length) * 0.278 * r.size;

const GREEN_PILL_WIDTH = 47.514;

describe("the Timing pill in the rendered minutes PDF (#1771)", () => {
	// protects=a short row draws its green pill right after the time, at the pill's full width, in the real minutes document; fails_when=renderMinutesPdf stops drawing the pill (plain text instead) or the pill moves away from the time; no_claim=how a long label wraps
	it("draws the pill right after a short row's time, at full width", async () => {
		const { pills, label } = await renderRow({
			roleName: "Speaker 1",
			assigneeName: "Ann Lee",
		});
		expect(pills).toHaveLength(1);
		expect(label.length).toBeGreaterThan(0);
		const textRight = Math.max(...label.map(visibleRight));
		expect(pills[0].left - textRight).toBeGreaterThan(4);
		expect(pills[0].left - textRight).toBeLessThan(9);
		expect(pills[0].width).toBeCloseTo(GREEN_PILL_WIDTH, 1);
	});

	// protects=a 49-character role and a 32-character name wrap inside the room left of the pill, and the pill keeps its full width; fails_when=the label's box is shrunk after its text was measured (text under the pill) or the pill shrinks; no_claim=a label that cannot wrap
	it("wraps a 49-character role and 32-character name clear of the pill", async () => {
		const { pills, label, expected } = await renderRow({
			roleName: "R".repeat(49),
			assigneeName: "Alexandria Montgomery-Featherston",
		});
		expect(pills).toHaveLength(1);
		// Every line of the label was found (the parse is not vacuous): the
		// lines together spell the row's text.
		expect(alnum(label.map((r) => r.text).join(""))).toBe(expected);
		expect(label.length).toBeGreaterThanOrEqual(2);
		for (const run of label) {
			expect(unclippedRight(run)).toBeLessThanOrEqual(pills[0].left);
		}
		expect(pills[0].width).toBeCloseTo(GREEN_PILL_WIDTH, 1);
		expect(pills[0].left + pills[0].width).toBeLessThanOrEqual(CONTENT_RIGHT);
	});

	// protects=a label at the render caps (120-character role and name) never runs under the pill, wrapped or unbroken; fails_when=a capped label reaches past the pill's left edge or squeezes the pill; no_claim=react-pdf can break an unbroken string: it cannot, the label is clipped at its box instead
	it.each([
		["words", "Role word ".repeat(40), "Name word ".repeat(40)],
		["one unbroken string", "R".repeat(400), "W".repeat(400)],
	])("keeps a capped label (%s) clear of the pill", async (_name, roleName, assigneeName) => {
		const { pills, label, expected } = await renderRow({
			roleName,
			assigneeName,
		});
		expect(pills).toHaveLength(1);
		expect(alnum(label.map((r) => r.text).join(""))).toBe(expected);
		for (const run of label) {
			expect(visibleRight(run)).toBeLessThanOrEqual(pills[0].left);
		}
		expect(pills[0].width).toBeCloseTo(GREEN_PILL_WIDTH, 1);
		expect(pills[0].left + pills[0].width).toBeLessThanOrEqual(CONTENT_RIGHT);
	});

	// protects=the caps this file renders at really are the production caps; fails_when=MINUTES_RENDER_CAPS shrinks below the 120 the cap-length case above is named for; no_claim=the layout
	it("is rendered at the production caps", () => {
		expect(MINUTES_RENDER_CAPS.roleName).toBeGreaterThanOrEqual(120);
		expect(MINUTES_RENDER_CAPS.name).toBeGreaterThanOrEqual(120);
	});
});
