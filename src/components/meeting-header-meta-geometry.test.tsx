// @vitest-environment jsdom

// The meeting page's header meta row at a desktop width (and the phone width
// for the tap target). The defect this gates: `VenuePlace`, a two-line block,
// sat in the same flex row as single-line items, so the venue name rode above
// the row's line and a 44px Directions link inflated the block.
//
// Nothing here types a class string for the thing under test:
//   - the REAL `VenuePlace` is mounted in jsdom and serialised (its own
//     Directions classes, `min-h-11 sm:min-h-0`, are what Chrome measures);
//   - the row's and the items' classes, and WHICH row `<VenuePlace>` sits in,
//     are read out of the route's source. The route itself cannot be mounted
//     here (router context, server imports), so the items are synthetic
//     markup wearing the source's classes, like the pinned-column fixture.
// Each case loads in an iframe of the width asked for
// (src/test/iframe-batch.ts) and asserts the frame's innerWidth first.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { VenuePlace } from "#/components/venue-place";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

const hasChrome = findChrome() !== null;
afterEach(cleanup);

describe("meeting header meta geometry harness availability", () => {
	it("has a browser when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome).toBe(true);
	});
});

const ROUTE = readFileSync(
	resolve(__dirname, "../routes/club.$clubId.meeting.$meetingId.tsx"),
	"utf8",
);

/** Index of `needle` in `hay` at or after `from`; the test fails if it is gone. */
function at(hay: string, needle: string, from = 0): number {
	const i = hay.indexOf(needle, from);
	expect(i, `route source lost ${needle}`).not.toBe(-1);
	return i;
}

/** First capture group of `re` over `text`; the test fails if it is absent. */
function capture(re: RegExp, text: string, what: string): string {
	const m = re.exec(text);
	expect(m, `route source lost ${what}`).not.toBeNull();
	const value = m?.[1];
	expect(value, `${what} is empty`).toBeTruthy();
	return value ?? "";
}

/** The header's meta block: from the title's `<header>` to the room strip. */
function headerSource(): string {
	const from = at(ROUTE, '<header className="space-y-2 pt-2">');
	return ROUTE.slice(from, at(ROUTE, "<MeetingRoomStrip", from));
}

function metaRow() {
	const header = headerSource();
	const open = at(header, '<div className="');
	const rowClass = capture(
		/<div className="([^"]+)"/,
		header.slice(open),
		"the meta row class",
	);
	// The row holds spans and anchors only, so its first `</div>` closes it.
	const close = at(header, "</div>", open);
	const body = header.slice(open, close);
	const venueAt = at(header, "<VenuePlace");
	const itemClasses = [
		...new Set([...body.matchAll(/"(flex [^"]*)"/g)].map((m) => m[1])),
	].filter((c) => c !== rowClass);
	const venueClass = capture(
		/<VenuePlace[\s\S]*?className="([^"]+)"/,
		header.slice(venueAt),
		"VenuePlace's className",
	);
	// The container `<VenuePlace>` sits in: the nearest `<div className=` before
	// it. The join link is the first `<a` after it, in the same container.
	const containerAt = header.lastIndexOf('<div className="', venueAt);
	expect(containerAt, "VenuePlace has no container div").not.toBe(-1);
	const stackClass = capture(
		/<div className="([^"]+)"/,
		header.slice(containerAt),
		"the venue stack class",
	);
	const afterVenue = header.slice(venueAt);
	const joinClass = capture(
		/<a\s[^>]*?className="([^"]+)"/,
		afterVenue.slice(at(afterVenue, "/>")),
		"the join link class",
	);
	return {
		rowClass,
		itemClasses,
		venueInRow: venueAt > open && venueAt < close,
		venueClass,
		stackClass,
		joinClass,
	};
}

type Frame = {
	innerWidth: number;
	itemCenters: number[];
	itemBottoms: number[];
	venueTop: number;
	venueBottom: number;
	venueLeft: number;
	joinTop: number;
	joinLeft: number;
	directionsHeight: number;
	scrollWidth: number;
	clientWidth: number;
};

const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var items = [].slice.call(document.querySelectorAll("[data-meta-item]"));
	var v = document.querySelector('[data-testid="venue-place"]');
	var dir = [].slice.call(document.querySelectorAll("a")).find(function (a) {
		return a.textContent.indexOf("Directions") >= 0;
	});
	var j = document.querySelector("[data-join]");
	function r(e) { return e.getBoundingClientRect(); }
	parent.postMessage({
		id: location.hash.slice(1),
		frame: {
			innerWidth: innerWidth, scrollWidth: d.scrollWidth, clientWidth: d.clientWidth,
			itemCenters: items.map(function (e) { return r(e).top + r(e).height / 2; }),
			itemBottoms: items.map(function (e) { return r(e).bottom; }),
			venueTop: r(v).top, venueBottom: r(v).bottom, venueLeft: r(v).left,
			joinTop: r(j).top, joinLeft: r(j).left,
			directionsHeight: r(dir).height
		}
	}, "*");
});
</script>`;

describe.skipIf(!hasChrome)(
	"meeting header meta row",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		const results = new Map<string, Frame>();
		const row = metaRow();

		beforeAll(async () => {
			const { container } = render(
				<VenuePlace
					location="Harbor Library · Room 100"
					address="9 Elm St, Springfield"
					venueName="Harbor Library"
					className={row.venueClass}
				/>,
			);
			const venueHtml = container.innerHTML;
			const icon = '<svg class="size-4" width="16" height="16"></svg>';
			// The first item's icon box is twice the height of the others', so a row
			// that does not centre its items puts the centres at different heights.
			const tallIcon =
				'<svg class="size-4" width="16" height="32" style="height:32px"></svg>';
			const items = row.itemClasses
				.map(
					(c, i) =>
						`<span data-meta-item class="${c}">${i === 0 ? tallIcon : icon}7:00 PM</span>`,
				)
				.join("");
			const join = `<a data-join href="#" class="${row.joinClass}">${icon.replace("size-4", "size-4 join-icon")}Join the video call</a>`;
			const inRow = row.venueInRow ? venueHtml + join : "";
			const below = row.venueInRow
				? ""
				: `<div class="${row.stackClass}">${venueHtml}${join}</div>`;
			const body = `<header class="space-y-2"><div class="${row.rowClass}">${items}${inRow}</div>${below}</header>`;
			const css = await buildAppCss(candidatesIn(body));
			const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${body}</body></html>`;
			for (const [id, f] of measureInFrames<Frame>(
				[1280, 375].map((width) => ({ id: `w${width}`, html, width })),
				{ probe: PROBE, frameHeight: 812 },
			))
				results.set(id, f);
		});

		// protects=every single-line item in the meta row sharing one vertical
		// centre at 1280px, and the multi-line venue block on its own row below
		// them; fails_when=the row aligns its items to start or baseline instead of centre (a stretch
		// row reads the same, each item centring its own content), or `<VenuePlace>` moves
		// back into the row of single-line items, or the frame is not 1280 wide;
		// no_claim=the 375px layout, the RSVP page.
		it("keeps single-line items on one line and the venue on its own row at 1280px", () => {
			const r = results.get("w1280") as Frame;
			expect(r.innerWidth).toBe(1280);
			expect(row.itemClasses.length).toBeGreaterThanOrEqual(2);
			const spread = Math.max(...r.itemCenters) - Math.min(...r.itemCenters);
			expect(spread).toBeLessThanOrEqual(2);
			expect(r.venueTop).toBeGreaterThanOrEqual(Math.max(...r.itemBottoms));
		});

		// protects=the single-line video link on its own line BELOW the multi-line
		// venue block, in the same left column, at 1280px (DESIGN.md Do's and
		// Don'ts, metadata row); fails_when=the container goes back to a wrapping row
		// (`flex-wrap`, no `flex-col`) so the link rides beside the venue's first
		// line; no_claim=375px, the RSVP variant's text.
		it("stacks the join link under the venue, left-aligned, at 1280px", () => {
			const r = results.get("w1280") as Frame;
			expect(r.innerWidth).toBe(1280);
			expect(r.joinTop).toBeGreaterThanOrEqual(r.venueBottom);
			expect(Math.abs(r.joinLeft - r.venueLeft)).toBeLessThanOrEqual(2);
		});

		// protects=Directions not carrying the phone-only 44px at >= sm, and
		// carrying it below sm; fails_when=`sm:min-h-0` is dropped from
		// VenuePlace's link (1280px reads 44), or `min-h-11` is (375px reads
		// short); no_claim=the video link's size.
		it("sizes Directions to its text at 1280px and to a tap target at 375px", () => {
			const wide = results.get("w1280") as Frame;
			const phone = results.get("w375") as Frame;
			expect(phone.innerWidth).toBe(375);
			expect(wide.directionsHeight).toBeLessThan(44);
			expect(phone.directionsHeight).toBeGreaterThanOrEqual(44);
			expect(phone.scrollWidth).toBeLessThanOrEqual(phone.clientWidth);
		});
	},
);
