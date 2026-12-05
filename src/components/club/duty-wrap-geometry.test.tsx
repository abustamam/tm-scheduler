// @vitest-environment jsdom

// #1688 AC: a long, unbroken theme wraps inside the /me done row and inside the
// "Saved" panel instead of pushing the page sideways at 375px and 320px.
//
// The markup is the REAL PersonalMeetingBody and the REAL DutySavedPanel,
// mounted in jsdom and serialised; headless Chrome then lays it out with the
// app's compiled Tailwind. No class string is typed here, so deleting the wrap
// classes from either component changes what Chrome measures. jsdom itself
// performs no layout (CODING_STANDARDS.md), which is why this needs a browser.

import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/availability", () => ({
	markUnavailableReleasing: vi.fn(async () => ({ ok: true, released: 1 })),
}));
vi.mock("#/server/attendance-plan", () => ({
	setPlannedAttendance: vi.fn(async () => ({ ok: true, confirmedRoles: [] })),
}));
vi.mock("#/server/meetings", () => ({
	updateMeeting: vi.fn(),
	updateWordOfTheDay: vi.fn(),
	updateTableTopicsNotes: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { PersonalMeetingBody } from "#/components/club/personal-meeting-body";
import { DutySavedPanel } from "#/components/club/personal-meeting-editors";
import type { PersonalMeetingView } from "#/server/personal-meeting";
import {
	buildAppCss,
	candidatesIn,
	renderAndReadTitle,
} from "#/test/pinned-column-scroll";
import { CHROME_TEST_TIMEOUT_MS, findChrome } from "#/test/print-page-count";
import { renderUnderMemoryRouter } from "#/test/router-harness";

const hasChrome = findChrome() !== null;

const LONG_THEME = `Unbelievably${"o".repeat(90)}ng`;

const view: PersonalMeetingView = {
	club: {
		id: "11111111-1111-4111-8111-111111111111",
		name: "Harbor City Speakers",
		timezone: "America/Chicago",
	},
	meeting: {
		id: "22222222-2222-4222-8222-222222222222",
		scheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
		lengthMinutes: 90,
		theme: LONG_THEME,
		wordOfTheDay: null,
		tableTopicsNotes: null,
		status: "scheduled",
	},
	member: { id: "33333333-3333-4333-8333-333333333333", name: "Marcus Lee" },
	roles: [
		{
			slotId: "44444444-4444-4444-8444-444444444444",
			roleName: "Toastmaster of the Day",
			roleKey: "toastmaster_of_the_day",
			speechTitle: null,
			status: "claimed",
		},
	],
	planStatus: null,
};

afterEach(cleanup);

describe("duty wrap geometry harness availability", () => {
	it("has a browser when running in CI", () => {
		if (!process.env.CI) return;
		expect(hasChrome).toBe(true);
	});
});

describe.skipIf(!hasChrome)(
	"a long saved value at phone widths",
	{ timeout: CHROME_TEST_TIMEOUT_MS },
	() => {
		/** Lay out the rendered DOM at `width` and read the probe's numbers. */
		async function measure(width: number, probe: string) {
			const html = document.body.innerHTML;
			const css = await buildAppCss(candidatesIn(html));
			const script = `<script>
				const el=${probe};
				const r=el?el.getBoundingClientRect():null;
				document.title="doc="+(document.documentElement.scrollWidth>innerWidth)
					+";found="+(el?1:0)
					+";right="+(r?r.right-innerWidth:999)
					+";h="+(r?Math.round(r.height):0);
			</script>`;
			const title = renderAndReadTitle({
				bodyHtml: html,
				css,
				script,
				viewport: { width, height: 812 },
				tmpPrefix: "duty-wrap-",
			});
			const num = (k: string) =>
				Number(new RegExp(`${k}=([-\\d.]+)`).exec(title)?.[1]);
			return {
				scrolls: /doc=true/.test(title),
				found: num("found") === 1,
				overRight: num("right"),
				height: num("h"),
			};
		}

		for (const width of [375, 320]) {
			// protects=a long saved theme staying inside the /me done row (no sideways
			// page scroll, value wraps to 2+ lines); fails_when=min-w-0 / break-words /
			// overflow-wrap:anywhere are removed from the row's label; no_claim=the
			// label text (role-duties-done-label.test.ts) or any other row.
			it(`the /me done row wraps a long theme at ${width}px`, async () => {
				await renderUnderMemoryRouter(
					<PersonalMeetingBody
						view={view}
						clubId="harbor-city"
						meetingId="2026-09-05"
						onChanged={async () => {}}
						onNotYou={() => {}}
						canRepick={true}
						roleGuides={[]}
					/>,
				);
				await waitFor(() =>
					expect(document.body.textContent).toContain("Theme:"),
				);
				const r = await measure(
					width,
					`[...document.querySelectorAll("a")].find(a=>a.textContent.includes("Theme:"))`,
				);
				expect(r.found).toBe(true);
				expect(r.scrolls).toBe(false);
				expect(r.overRight).toBeLessThanOrEqual(0.5);
				// More than one line: the value really wrapped (not just clipped).
				expect(r.height).toBeGreaterThan(44);
			});

			// protects=a long saved value staying inside the Saved panel's live line;
			// fails_when=break-words / overflow-wrap:anywhere are removed from it;
			// no_claim=the panel's buttons or targets (personal-meeting-editors.test.tsx).
			it(`the Saved panel wraps a long theme at ${width}px`, async () => {
				await renderUnderMemoryRouter(
					<DutySavedPanel
						message={`Your theme “${LONG_THEME}” is on the agenda.`}
						clubId="harbor-city"
						meetingId="2026-09-05"
						onChange={() => {}}
					/>,
				);
				await waitFor(() =>
					expect(document.body.textContent).toContain("Saved"),
				);
				const r = await measure(
					width,
					`[...document.querySelectorAll("output")].find(o=>o.textContent.includes("Unbelievably"))`,
				);
				expect(r.found).toBe(true);
				expect(r.scrolls).toBe(false);
				expect(r.overRight).toBeLessThanOrEqual(0.5);
			});
		}
	},
);
