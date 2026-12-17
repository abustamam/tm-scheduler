// @vitest-environment jsdom

// #1688 AC: a long, unbroken theme wraps inside the /me done row and inside the
// "Saved" panel instead of pushing the page sideways at 375px and 320px.
//
// The markup is the REAL PersonalMeetingBody and the REAL DutySavedPanel,
// mounted in jsdom and serialised; headless Chrome then lays it out with the
// app's compiled Tailwind. No class string is typed here, so deleting the wrap
// classes from either component changes what Chrome measures. jsdom itself
// performs no layout (CODING_STANDARDS.md), which is why this needs a browser.
//
// Each case loads in an IFRAME of the phone width (src/test/iframe-batch.ts):
// regular headless Chrome, which CI runs, will not size a WINDOW below 500px,
// so `--window-size=375` would silently measure 500. Every case therefore
// asserts the frame's own innerWidth equals the width asked for before its
// overflow numbers are trusted.

import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

// The one-tap control (#1863) reads the session store, which schedules a
// cleanup 1000ms after unmount: after jsdom teardown it throws an unhandled
// "window is not defined" and reds the run. Mocked at the module edge, signed
// out and `ineligible`, so the control renders nothing here.
vi.mock("#/lib/auth-client", () => ({
	authClient: {
		useSession: vi.fn(() => ({ data: null, isPending: false })),
	},
}));
vi.mock("#/server/picked-member-sign-in", () => ({
	getPickedMemberSignInTarget: vi.fn(async () => ({ kind: "ineligible" })),
	sendPickedMemberSignIn: vi.fn(),
}));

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
import { measureInFrames } from "#/test/iframe-batch";
import { buildAppCss, candidatesIn } from "#/test/pinned-column-scroll";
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

const WIDTHS = [375, 320];
const FRAME_H = 812;

type Frame = {
	innerWidth: number;
	clientWidth: number;
	scrollWidth: number;
	found: boolean;
	right: number;
	height: number;
};

/** Inside each frame; `window.__find` is set by the case's own document. */
const PROBE = `<script>
addEventListener("load", function () {
	var d = document.documentElement;
	var el = window.__find();
	var r = el ? el.getBoundingClientRect() : null;
	parent.postMessage({
		id: location.hash.slice(1),
		frame: {
			innerWidth: innerWidth, clientWidth: d.clientWidth,
			scrollWidth: d.scrollWidth, found: !!el,
			right: r ? r.right : 999, height: r ? r.height : 0
		}
	}, "*");
});
</script>`;

const DONE_ROW = `[...document.querySelectorAll("a")].find(function(a){return a.textContent.includes("Theme:")})`;
const SAVED_LINE = `[...document.querySelectorAll("output")].find(function(o){return o.textContent.includes("Unbelievably")})`;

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
		const results = new Map<string, Frame>();

		beforeAll(async () => {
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
			const doneHtml = document.body.innerHTML;
			cleanup();
			await renderUnderMemoryRouter(
				<DutySavedPanel
					message={`Your theme \u201c${LONG_THEME}\u201d is on the agenda.`}
					clubId="harbor-city"
					meetingId="2026-09-05"
					onChange={() => {}}
				/>,
			);
			await waitFor(() => expect(document.body.textContent).toContain("Saved"));
			const savedHtml = document.body.innerHTML;
			cleanup();

			const css = await buildAppCss([
				...candidatesIn(doneHtml),
				...candidatesIn(savedHtml),
			]);
			const doc = (html: string, find: string) =>
				`<!doctype html><html><head><meta charset="utf-8"><style>${css}</style>` +
				`<script>window.__find=function(){return ${find}};</script>` +
				`</head><body>${html}</body></html>`;
			const cases = WIDTHS.flatMap((width) => [
				{ id: `done-${width}`, html: doc(doneHtml, DONE_ROW), width },
				{ id: `saved-${width}`, html: doc(savedHtml, SAVED_LINE), width },
			]);
			for (const [id, f] of measureInFrames<Frame>(cases, {
				probe: PROBE,
				frameHeight: FRAME_H,
			}))
				results.set(id, f);
		});

		for (const width of WIDTHS) {
			// protects=a long saved theme staying inside the /me done row (no sideways
			// page scroll, value wraps to 2+ lines) at a REAL phone viewport;
			// fails_when=min-w-0 / break-words / overflow-wrap:anywhere are removed
			// from the row's label, or the frame is not `width` wide (so the case
			// would measure a desktop-ish layout); no_claim=the label text
			// (role-duties-done-label.test.ts) or any other row.
			it(`the /me done row wraps a long theme at ${width}px`, () => {
				const r = results.get(`done-${width}`) as Frame;
				// The viewport really is the width under test.
				expect(r.innerWidth).toBe(width);
				expect(r.found).toBe(true);
				expect(r.scrollWidth).toBeLessThanOrEqual(r.clientWidth);
				expect(r.right).toBeLessThanOrEqual(r.clientWidth + 0.5);
				// More than one line: the value really wrapped (not just clipped).
				expect(r.height).toBeGreaterThan(44);
			});

			// protects=a long saved value staying inside the Saved panel's live line
			// at a REAL phone viewport; fails_when=break-words / overflow-wrap:anywhere
			// are removed from it, or the frame is not `width` wide;
			// no_claim=the panel's buttons or targets (personal-meeting-editors.test.tsx).
			it(`the Saved panel wraps a long theme at ${width}px`, () => {
				const r = results.get(`saved-${width}`) as Frame;
				expect(r.innerWidth).toBe(width);
				expect(r.found).toBe(true);
				expect(r.scrollWidth).toBeLessThanOrEqual(r.clientWidth);
				expect(r.right).toBeLessThanOrEqual(r.clientWidth + 0.5);
			});
		}
	},
);
