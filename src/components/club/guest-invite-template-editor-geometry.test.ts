/**
 * The guest invite editor's tab row at 375px (#1547).
 *
 * Four tabs do not fit one row on a phone, so the row is a 2x2 grid. The shared
 * `TabsList` gives itself a fixed 36px height through a `group-data-` variant,
 * and a plain `h-auto` on the editor's className LOSES to it: the list stayed one
 * row tall and the second row of tabs spilled over the "Message" field's label,
 * found by loading the page at 375x812 before this PR was opened. jsdom has no
 * layout, and a grep sees `h-auto` present, which is the half that is not the
 * bug. Only a browser tells them apart.
 *
 * The class strings come out of the real source files (the editor's own, and
 * `tabs.tsx`'s via `tabsListVariants` and the trigger literal), merged with the
 * same `cn` the components use. The markup BETWEEN them is synthetic: mounting
 * the editor needs server fns. So this proves the class COMBINATION lays out
 * without overlap at a phone width. The CONTROL is the pre-fix classes, which
 * must overlap, so the assertions are able to fail.
 *
 * Does NOT cover: the fonts (they never load here), or the tab panel's contents.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { tabsListVariants } from "#/components/ui/tabs";
import { cn } from "#/lib/utils";
import { readSource } from "#/test/guard-source";
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss } from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";

const HERE = dirname(fileURLToPath(import.meta.url));
const EDITOR = readSource(resolve(HERE, "guest-invite-template-editor.tsx"));
const TABS = readSource(resolve(HERE, "../ui/tabs.tsx"));

const hasChrome = findChrome() !== null;

const PHONE_WIDTH = 375;

/** The class string of the editor's tab list and of its triggers, from source. */
function editorClasses(): { list: string; trigger: string } {
	const list = /<TabsList[^>]*?className="([^"]*grid-cols-2[^"]*)"/s.exec(
		EDITOR,
	)?.[1];
	const trigger = /<TabsTrigger[^>]*?className="([^"]*)"/s.exec(EDITOR)?.[1];
	if (!list || !trigger) throw new Error("tab classNames not found in editor");
	return { list, trigger };
}

/** The source of one primitive's JSX construct in `tabs.tsx`, `<TabsPrimitive.X`
 *  up to its closing `/>`, so a class search cannot land in another component. */
function construct(name: string): string {
	const start = TABS.indexOf(`<TabsPrimitive.${name}`);
	if (start === -1) throw new Error(`<TabsPrimitive.${name} not in tabs.tsx`);
	const end = TABS.indexOf("/>", start);
	return TABS.slice(start, end === -1 ? TABS.length : end);
}

/** The shared trigger's base literal (the long one), from its own construct. */
function triggerBase(): string {
	const hit = [...construct("Trigger").matchAll(/"([^"\n]*)"/g)]
		.map((m) => m[1] as string)
		.find((c) => c.includes("relative inline-flex"));
	if (!hit) throw new Error("trigger classes not found in tabs.tsx");
	return hit;
}

/** The Tabs root's class literal and its default orientation, from source. */
function tabsRoot(): { classes: string; orientation: string } {
	const classes = [...construct("Root").matchAll(/"([^"\n]*)"/g)]
		.map((m) => m[1] as string)
		.find((c) => c.includes("group/tabs"));
	const orientation = /orientation = "(\w+)"/.exec(TABS)?.[1];
	if (!classes || !orientation) throw new Error("Tabs root not in tabs.tsx");
	return { classes, orientation };
}

const LABELS = [
	"Never visited",
	"First visit, recent",
	"Repeat visit, recent",
	"Lapsed",
];

function fixture(listClass: string, triggerClass: string) {
	const list = cn(tabsListVariants({ variant: "default" }), listClass);
	const trigger = cn(triggerBase(), triggerClass);
	const root = tabsRoot();
	const html = `
		<div data-slot="tabs" data-orientation="${root.orientation}" class="${root.classes} p-4">
			<div id="list" role="tablist" data-slot="tabs-list" data-variant="default" class="group/tabs-list ${list}">
				${LABELS.map((l) => `<button role="tab" class="${trigger}">${l}</button>`).join("")}
			</div>
			<div id="after" class="pt-2 text-sm">Message</div>
		</div>`;
	const classes = [...html.matchAll(/class="([^"]*)"/g)].flatMap((m) =>
		(m[1] as string).split(/\s+/),
	);
	return { html, classes: [...new Set(classes)] };
}

async function measure(listClass: string, triggerClass: string) {
	const { html, classes } = fixture(listClass, triggerClass);
	const css = await buildAppCss(classes);
	// Measured in an IFRAME of the phone width: regular headless Chrome (CI)
	// will not size a WINDOW below 500px, so `--window-size=375` measured 500.
	// Edges read `clientWidth` (a frame draws a 15px scrollbar a phone does
	// not), which is stricter than a phone.
	const probe = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var list = document.getElementById("list");
	var after = document.getElementById("after").getBoundingClientRect();
	var tabs = Array.from(list.querySelectorAll("[role=tab]"));
	var lowest = Math.max.apply(null, tabs.map(function (t) { return t.getBoundingClientRect().bottom; }));
	parent.postMessage({ id: location.hash.slice(1), frame: {
		innerWidth: innerWidth,
		listBottom: list.getBoundingClientRect().bottom,
		lowestTab: lowest,
		afterTop: after.top,
		minTab: Math.min.apply(null, tabs.map(function (t) { return t.getBoundingClientRect().height; })),
		docOverflows: d.scrollWidth > d.clientWidth
	} }, "*");
});
</script>`;
	const r = measureInFrames<{
		innerWidth: number;
		listBottom: number;
		lowestTab: number;
		afterTop: number;
		minTab: number;
		docOverflows: boolean;
	}>(
		[
			{
				id: "tabs",
				width: PHONE_WIDTH,
				html: `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body>${html}</body></html>`,
			},
		],
		{ probe, frameHeight: 812 },
	).get("tabs");
	if (!r) throw new Error("probe returned nothing");
	// The viewport really is the width under test, or every number below
	// describes some other layout.
	expect(r.innerWidth).toBe(PHONE_WIDTH);
	return {
		listBottom: r.listBottom,
		lowestTab: r.lowestTab,
		afterTop: r.afterTop,
		minTab: r.minTab,
		docOverflows: r.docOverflows,
	};
}

describe("guest invite editor geometry harness availability", () => {
	// protects=the geometry cases below really run in CI;
	// fails_when=CI has no Chrome and they would all skip green;
	// no_claim=says nothing about layout.
	it("has a browser to measure with when running in CI", () => {
		if (!process.env.CI) return;
		expect(
			hasChrome,
			"CI has no Chrome, so the geometry cases would skip",
		).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"the guest invite tab row at 375px",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		// protects=the 2x2 tab grid encloses its second row and the field below
		// starts under it, with 44px tap targets and no sideways scroll;
		// fails_when=the list's own fixed height wins again (the list ends above the
		// lowest tab, so the next element overlaps it) or a tab is under 44px;
		// no_claim=real fonts, or the tab panel's contents.
		it("encloses all four tabs, clear of the next element", async () => {
			const { list, trigger } = editorClasses();
			const m = await measure(list, trigger);
			expect(m.listBottom).toBeGreaterThanOrEqual(m.lowestTab - 0.5);
			expect(m.afterTop).toBeGreaterThanOrEqual(m.lowestTab - 0.5);
			expect(m.minTab).toBeGreaterThanOrEqual(44 - 0.5);
			expect(m.docOverflows).toBe(false);
		});

		// protects=the case above can fail (the CONTROL is the pre-fix classes);
		// fails_when=the pre-fix classes stop overlapping, meaning the harness no
		// longer reproduces the bug; no_claim=says nothing about the current classes.
		it("control: the pre-fix classes overlap the next element", async () => {
			const m = await measure(
				"grid h-auto w-full grid-cols-2 md:grid-cols-4",
				"min-h-11 md:min-h-9",
			);
			expect(m.listBottom).toBeLessThan(m.lowestTab - 0.5);
		});
	},
);
