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
 * Whether the Best Speaker vote slide, with its QR and its large count, still
 * fits a projector frame legibly.
 *
 * jsdom does no layout, so the claim "the QR plate is inside the body box and
 * the count is several times its caption" can only be read from a browser. This
 * lays out the REAL `ContentSlide` (static markup, the app's own compiled
 * stylesheet) in a 1920x1080 `cqw` frame, reads the body's natural size and box
 * the way `useFitTransform` does, applies the scale `fitScale` would, and
 * measures where the QR plate lands.
 *
 * Fonts: the harness maps every host to NOTFOUND, so Manrope never loads and
 * `CHROME_ENV` pins a fallback face. The floor carries margin for that.
 */
const hasChrome = findChrome() !== null;

/**
 * The smallest scale this slide may need at 1920x1080, at the worst case below
 * (a caller line, the timer ask, the head and four names, two of them long).
 *
 * MEASURED locally (Playwright chrome-headless-shell, old headless, fallback
 * face pinned by `CHROME_ENV`, 2026-12-12): 0.587. The body is 922px tall
 * against 541px of room, so this slide is mostly a long-list slide: the fit
 * transform is doing the work. CI's new-headless Chrome lays text out wider
 * than the local one (see `next-meeting-slide-geometry.test.tsx`): CI measured
 * 0.496 where local measured 0.587, so the floor sits at 0.45, under CI's
 * number with room. A QR at 40cqw (mutation check) falls below it.
 */
const MIN_SCALE = 0.45;

const slide: Extract<Slide, { kind: "voteSpeaker" }> = {
	kind: "voteSpeaker",
	names: ["Priya Nair", "Daniel Osei", "Mei Tanaka", "Alejandro Fernandez"],
	hasTimer: true,
	caller: { role: "Toastmaster of the Day", name: "Faisal Rahman" },
	ballotUrl:
		"https://gavelup.app/club/mcf-toastmasters/meeting/2026-07-09/vote",
};

function markup(): string {
	const layout = slideLayout(slide, null);
	if (layout.chrome !== "content") throw new Error("expected a content slide");
	return renderToStaticMarkup(
		<ContentSlide
			layout={layout}
			clubName="MCF Toastmasters"
			date="July 9, 2026"
			vote={{
				ballotUrl: slide.ballotUrl ?? "",
				count: 14,
				caption: "votes in",
			}}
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
	/** The QR plate and the body box's content edges, after the fit scale. */
	plate: { top: number; bottom: number; left: number; right: number };
	content: { top: number; bottom: number; left: number; right: number };
	countPx: number;
	captionPx: number;
};

const PROBE = `<script>
(function () {
	var plate = document.querySelector('[data-testid="vote-qr"]');
	var count = document.querySelector('[data-testid="vote-count"]');
	var inner = plate.closest('.w-full');
	var outer = inner.parentElement;
	var scale = Number(document.body.getAttribute('data-scale') || 1);
	var natural = { width: inner.scrollWidth, height: inner.scrollHeight };
	if (scale < 1) inner.style.transform = 'scale(' + scale + ')';
	var cs = getComputedStyle(outer);
	var ob = outer.getBoundingClientRect();
	var pr = plate.getBoundingClientRect();
	var px = function (el) { return parseFloat(getComputedStyle(el).fontSize); };
	var out = {
		natural: natural,
		box: {
			clientWidth: outer.clientWidth, clientHeight: outer.clientHeight,
			paddingTop: parseFloat(cs.paddingTop), paddingRight: parseFloat(cs.paddingRight),
			paddingBottom: parseFloat(cs.paddingBottom), paddingLeft: parseFloat(cs.paddingLeft)
		},
		plate: { top: pr.top, bottom: pr.bottom, left: pr.left, right: pr.right },
		content: {
			top: ob.top + parseFloat(cs.paddingTop),
			bottom: ob.bottom - parseFloat(cs.paddingBottom),
			left: ob.left + parseFloat(cs.paddingLeft),
			right: ob.right - parseFloat(cs.paddingRight)
		},
		countPx: px(count.children[0]),
		captionPx: px(count.children[1])
	};
	document.title = JSON.stringify(out);
})();
</script>`;

function measure(css: string, html: string, scale: number): Frame {
	const chrome = findChrome();
	if (!chrome) throw new Error("No Chrome");
	const dir = mkdtempSync(join(tmpdir(), "vote-slide-"));
	try {
		const path = join(dir, "page.html");
		writeFileSync(
			path,
			`<!doctype html><html><head><meta charset="utf-8"><title>x</title><style>${css}</style><style>body{margin:0}</style></head><body data-scale="${scale}"><div style="container-type:inline-size;width:1920px;height:1080px">${html}</div>${PROBE}</body></html>`,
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

describe("vote-slide harness availability", () => {
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the vote slide geometry would skip and the suite would still report green.",
		).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"the Best Speaker vote slide at 1920x1080",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		let natural: Frame;
		let fitted: Frame;
		let scale: number;

		beforeAll(async () => {
			const html = markup();
			const css = await buildAppCss(candidatesIn(html));
			natural = measure(css, html, 1);
			scale = fitScale(natural.box, natural.natural);
			fitted = measure(css, html, scale);
			// Recorded for the PR body: `bunx vitest run` prints it.
			console.info(`vote slide 1920x1080 fit scale: ${scale.toFixed(3)}`);
		}, CHROME_TEST_TIMEOUT_MS * 2);

		// protects=the QR plate sits fully inside the body box once the fit scale is applied, and the slide needs no more shrinking than MIN_SCALE;
		// fails_when=VOTE_QR_CQW grows until the QR crowds the text column or the box, or the column's wrapping makes the body taller than the floor allows;
		// no_claim=the Manrope face (the harness pins a wider fallback), other frame sizes
		it("keeps the QR plate inside the body box at a legible fit scale", () => {
			expect(natural.natural.height).toBeGreaterThan(0);
			expect(scale).toBeGreaterThanOrEqual(MIN_SCALE);
			const { plate, content } = fitted;
			expect(plate.left).toBeGreaterThanOrEqual(content.left - 1);
			expect(plate.right).toBeLessThanOrEqual(content.right + 1);
			expect(plate.top).toBeGreaterThanOrEqual(content.top - 1);
			expect(plate.bottom).toBeLessThanOrEqual(content.bottom + 1);
		});

		// protects=the ballots-in count is set several times larger than its caption (the maintainer found it tiny at 2.0cqw-ish);
		// fails_when=the count's size drops toward the caption's;
		// no_claim=an absolute size
		it("sets the count at least three times the size of its caption", () => {
			expect(natural.captionPx).toBeGreaterThan(0);
			expect(natural.countPx).toBeGreaterThanOrEqual(3 * natural.captionPx);
		});
	},
);
