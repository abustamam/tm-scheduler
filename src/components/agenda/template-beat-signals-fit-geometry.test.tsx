import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Slide } from "#/lib/agenda-slides";
import { fitScale } from "#/lib/slide-fit";
import { slideLayout } from "#/lib/slide-layout";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import {
	CHROME_ENV,
	CHROME_TEST_TIMEOUT_MS,
	findChrome,
} from "#/test/print-page-count";
import { ContentSlide } from "./meeting-present";

// `meeting-present` imports the vote server function, which opens the database
// pool at import; nothing here calls it.
vi.mock("#/server/voting", () => ({ getVoteParticipation: vi.fn() }));

/**
 * AC4 of #1772: giving a TIMED template beat's signals line coloured dots must
 * not change how the slide fits. jsdom does no layout, so the real
 * `ContentSlide` is laid out in headless Chrome at 1920x1080 and the body is
 * measured the way `useFitTransform` does.
 */
const hasChrome = findChrome() !== null;

const slide: Extract<Slide, { kind: "templateBeat" }> = {
	kind: "templateBeat",
	label: "Prepared speech 1 · Ada Lovelace",
	// Two lines: one bullet each, so the body has two note bullets plus the
	// signals and qualifies lines.
	detail:
		"Judged. Chair calls the contestant.\nTimer starts on the first word.",
	minutes: 7,
	timing: {
		green: "5:00",
		yellow: "6:00",
		red: "7:00",
		qualifies: "4:30–7:30",
	},
	notes: [],
	word: null,
	definition: null,
};

/**
 * MEASURED on `main` at 3f5de29f, BEFORE the change (Playwright
 * chrome-headless-shell on one Mac, old headless, fallback face pinned by
 * `CHROME_ENV`, 2026-12-15): four bullets, 82.56px type (4.3cqw of 1920), lines
 * of 103.2px (`leading-tight`), the third bullet (the signals line) wrapping onto
 * a second line, so FIVE lines; natural body 694px tall in 685px of box, fit
 * scale 0.7795. The test does NOT assert these: CI's Chrome and fonts lay text
 * out differently, so absolute pixels are machine-dependent. It measures a
 * CONTROL in the same browser run instead, and compares.
 */

/**
 * What `main` rendered for the same slide: no `signals`, and the old string
 * `Signals: 5:00 green · 6:00 yellow · 7:00 red` at the same index, through the
 * same real `ContentSlide` and the same fit maths.
 */
function controlMarkup(): string {
	const layout = slideLayout(slide, null);
	if (layout.chrome !== "content" || layout.body.form !== "bullets") {
		throw new Error("expected a content slide with bullets");
	}
	const { body } = layout;
	if (!body.signals) throw new Error("the fixture must be timed");
	const { green, yellow, red, before } = body.signals;
	const items = [...body.items];
	items.splice(
		before,
		0,
		`Signals: ${green} green \u00b7 ${yellow} yellow \u00b7 ${red} red`,
	);
	return render({ ...layout, body: { ...body, items, signals: null } });
}

function markup(): string {
	return render(slideLayout(slide, null));
}

function render(layout: ReturnType<typeof slideLayout>): string {
	if (layout.chrome !== "content") throw new Error("expected a content slide");
	return renderToStaticMarkup(
		<ContentSlide
			layout={layout}
			clubName="MCF Toastmasters"
			date="July 9, 2026"
			vote={null}
			feedbackUrl={null}
			reveal={null}
		/>,
	);
}

type Frame = {
	natural: { width: number; height: number };
	box: {
		clientWidth: number;
		clientHeight: number;
		paddingTop: number;
		paddingRight: number;
		paddingBottom: number;
		paddingLeft: number;
	};
	rows: number;
	rowFontPx: number;
	rowHeights: number[];
};

const PROBE = `<script>
(function () {
	var bullets = Array.prototype.filter.call(document.querySelectorAll('span'), function (s) { return s.textContent === '\\u2022'; });
	var rows = bullets.map(function (s) { return s.parentElement; });
	var container = rows[0].parentElement;
	var inner = container.closest('.w-full');
	var outer = inner.parentElement;
	var cs = getComputedStyle(outer);
	document.title = JSON.stringify({
		natural: { width: inner.scrollWidth, height: inner.scrollHeight },
		box: {
			clientWidth: outer.clientWidth, clientHeight: outer.clientHeight,
			paddingTop: parseFloat(cs.paddingTop), paddingRight: parseFloat(cs.paddingRight),
			paddingBottom: parseFloat(cs.paddingBottom), paddingLeft: parseFloat(cs.paddingLeft)
		},
		rows: rows.length,
		rowFontPx: parseFloat(getComputedStyle(rows[0]).fontSize),
		rowHeights: rows.map(function (r) { return r.getBoundingClientRect().height; })
	});
})();
</script>`;

function measure(css: string, html: string): Frame {
	const chrome = findChrome();
	if (!chrome) throw new Error("No Chrome");
	const dir = mkdtempSync(join(tmpdir(), "beat-fit-"));
	try {
		const path = join(dir, "page.html");
		writeFileSync(
			path,
			`<!doctype html><html><head><meta charset="utf-8"><title>x</title><style>${css}</style><style>body{margin:0}</style></head><body><div style="container-type:inline-size;width:1920px;height:1080px">${html}</div>${PROBE}</body></html>`,
			"utf8",
		);
		const dom = execFileSync(
			chrome,
			[
				"--headless",
				"--disable-gpu",
				"--no-sandbox",
				`--user-data-dir=${dir}`,
				"--disable-extensions",
				"--host-resolver-rules=MAP * ~NOTFOUND",
				"--window-size=1920,1080",
				"--virtual-time-budget=2000",
				"--dump-dom",
				`file://${path}`,
			],
			{ encoding: "utf8", stdio: "pipe", timeout: 15_000, env: CHROME_ENV },
		);
		const title = dom.match(/<title>([^<]*)<\/title>/)?.[1] ?? "";
		try {
			return JSON.parse(title.replaceAll("&quot;", '"')) as Frame;
		} catch {
			throw new Error(`The probe did not run; Chrome reported "${title}".`);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("template-beat fit harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the timed-beat fit geometry would skip and the suite would still report green.",
		).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"a timed template beat at 1920x1080",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let frame: Frame;
		let scale: number;
		let control: Frame;
		let controlScale: number;

		beforeAll(async () => {
			const html = markup();
			const controlHtml = controlMarkup();
			const css = await buildAppCss([
				...candidatesIn(html),
				...candidatesIn(controlHtml),
			]);
			frame = measure(css, html);
			scale = fitScale(frame.box, frame.natural);
			control = measure(css, controlHtml);
			controlScale = fitScale(control.box, control.natural);
			console.info(
				`timed beat fit: ${JSON.stringify({ ...frame, scale })} control (main's string): ${JSON.stringify({ ...control, scale: controlScale })}`,
			);
		}, CHROME_TEST_TIMEOUT_MS * 3);

		// protects=a timed beat (marks 5/6/7, a two-line note) fits exactly as it did before the signals line gained coloured dots: same row count, row font size, line count, natural body height and fit scale as the old string did, measured in the same run;
		// fails_when=the signals line wraps, gains padding or a taller line box, is split into extra rows, or the dots change the row's font size;
		// no_claim=the Manrope face (the harness pins a fallback; row height is font-independent while no row wraps), the PPTX's shrink-to-fit (PowerPoint does that at open time)
		it("keeps the row count, font size, line count and fit scale the string had on main", () => {
			expect(control.rows).toBe(4);
			expect(frame.rows).toBe(control.rows);
			expect(frame.rowFontPx).toBeCloseTo(control.rowFontPx, 1);
			const lines = (f: Frame) =>
				f.rowHeights.map((h) => Math.round(h / (f.rowFontPx * 1.25)));
			expect(lines(frame)).toEqual(lines(control));
			expect(
				Math.abs(frame.natural.height - control.natural.height),
			).toBeLessThanOrEqual(1);
			expect(scale).toBeCloseTo(controlScale, 2);
		});
	},
);
