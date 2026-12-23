import { describe, expect, it } from "vitest";
import {
	checkAgendaFeatures,
	checkVpeHydrated,
	checkVpmFeatures,
	checkVpmHydrated,
} from "./marketing-screenshot-features";

const WA = "Message Marcus Lee on WhatsApp, opens in a new tab";
const SMS = "Text Omar Haddad by SMS";
const MAIL = "Email Nina Petrov";

/** A "Close to a level" section whose nudge links carry these labels. */
function vpe(labels: string[]): string {
	return `<main><section id="close-to-a-level"><h2>Close to a level</h2>${labels
		.map((l) => `<div><a href="https://wa.me/1" aria-label="${l}"></a></div>`)
		.join("")}</section></main>`;
}

describe("checkVpeHydrated", () => {
	it("passes nudges that lead with two different preferred methods", () => {
		expect(
			checkVpeHydrated(vpe([`${WA} (preferred)`, MAIL, `${SMS} (preferred)`])),
		).toBeNull();
	});

	it("fails the page the shot was taken from before it hydrated: no nudge", () => {
		expect(checkVpeHydrated(vpe([]))).toMatch(/no nudge draft link/);
	});

	it("does not take an unrelated label for a nudge", () => {
		expect(checkVpeHydrated(vpe(["Open navigation", "What's new"]))).toMatch(
			/no nudge draft link/,
		);
	});

	it("fails when no nudge marks a preferred method", () => {
		expect(checkVpeHydrated(vpe([WA, MAIL]))).toMatch(/marks 0 preferred/);
	});

	it("fails when only one method is preferred, even on several rows", () => {
		expect(
			checkVpeHydrated(vpe([`${WA} (preferred)`, `${WA} (preferred)`])),
		).toMatch(/marks 1 preferred/);
	});

	it("names a missing section", () => {
		expect(checkVpeHydrated("<main></main>")).toMatch(
			/no element with id="close-to-a-level"/,
		);
	});
});

interface VpmOptions {
	lane?: boolean;
	laneCaptions?: string[];
	more?: boolean;
	resend?: boolean;
	captions?: string[];
}

/**
 * A guest-pipeline section with the controls `opts` asks for, and the visiting
 * Toastmasters section after it. `captions` are the visiting section's,
 * `laneCaptions` the follow-up lanes'.
 */
function vpm(opts: VpmOptions = {}): string {
	const { lane = true, more = true, resend = true, laneCaptions = [] } = opts;
	const captions = opts.captions ?? [
		"Visiting Toastmaster, Bayview",
		"Visiting Toastmaster, Seaport Speakers",
	];
	const draw = (list: string[]) =>
		list
			.map((c) => `<div data-slot="guest-kind-caption" class="x">${c}</div>`)
			.join("");
	return `<main><div id="guest-pipeline">${draw(laneCaptions)}${
		lane ? '<button aria-label="Lane for Lucia Moreno: Prospect"></button>' : ""
	}${more ? '<button aria-label="More actions for Lucia Moreno"></button>' : ""}${
		resend ? '<fieldset aria-label="Resend invite"></fieldset>' : ""
	}</div><details data-testid="visiting-toastmasters">${draw(captions)}</details></main>`;
}

describe("checkVpmFeatures", () => {
	it("passes a pipeline with every control and the visiting section", () => {
		expect(checkVpmFeatures(vpm())).toBeNull();
	});

	it("fails without the lane dropdown", () => {
		expect(checkVpmFeatures(vpm({ lane: false }))).toMatch(/no lane dropdown/);
	});

	it("fails without the ⋯ menu", () => {
		expect(checkVpmFeatures(vpm({ more: false }))).toMatch(/no ⋯ menu/);
	});

	it("fails when no guest is invited to the next meeting", () => {
		expect(checkVpmFeatures(vpm({ resend: false }))).toMatch(
			/no "Resend invite" control/,
		);
	});

	it("fails when a visiting Toastmaster is in a follow-up lane", () => {
		expect(
			checkVpmFeatures(
				vpm({ laneCaptions: ["Visiting Toastmaster, Bayview"] }),
			),
		).toMatch(/in its follow-up lanes/);
	});

	it("fails when the visiting section is missing", () => {
		const html = vpm().replace(/<details.*<\/details>/, "");
		expect(checkVpmFeatures(html)).toMatch(
			/no "Visiting Toastmasters" section/,
		);
	});

	it("fails when the visiting section has no caption", () => {
		expect(checkVpmFeatures(vpm({ captions: [] }))).toMatch(
			/shows no "Visiting Toastmaster" caption/,
		);
	});

	it("does not take the label in prose for a caption", () => {
		const html = vpm({ captions: [] }).replace(
			"</details>",
			"<p>Visiting Toastmaster, Seaport Speakers</p></details>",
		);
		expect(checkVpmFeatures(html)).toMatch(/shows no "Visiting Toastmaster"/);
	});

	it("names a missing section", () => {
		expect(checkVpmFeatures("<main></main>")).toMatch(
			/no element with id="guest-pipeline"/,
		);
	});
});

describe("checkVpmHydrated", () => {
	const section = (inner: string) =>
		`<main><div id="guest-pipeline">${inner}</div></main>`;

	it("passes a WhatsApp draft link", () => {
		expect(
			checkVpmHydrated(
				section('<a href="https://wa.me/12025550150?text=Hi%20Lucia">x</a>'),
			),
		).toBeNull();
	});

	it("passes an email draft link", () => {
		expect(
			checkVpmHydrated(
				section('<a href="mailto:a@example.com?subject=Join%20us">x</a>'),
			),
		).toBeNull();
	});

	it("fails on the guest's own contact links, which the server draws", () => {
		expect(
			checkVpmHydrated(
				section(
					'<a href="https://wa.me/12025550150">+1</a><a href="mailto:a@example.com">a@example.com</a>',
				),
			),
		).toMatch(/no invite draft link/);
	});

	it("names a missing section", () => {
		expect(checkVpmHydrated("<main></main>")).toMatch(
			/no element with id="guest-pipeline"/,
		);
	});
});

describe("checkAgendaFeatures", () => {
	const KEY = "<p>(V) Visiting Toastmaster</p>";

	it("passes a roster naming a visiting Toastmaster, with its key", () => {
		expect(
			checkAgendaFeatures(`<span>Imani Clarke (V)</span>${KEY}`),
		).toBeNull();
	});

	it("fails on the key alone: no guest holds a role", () => {
		expect(checkAgendaFeatures(`<span>Ben Carter</span>${KEY}`)).toMatch(
			/shows no visiting Toastmaster/,
		);
	});

	it("fails on a marked name with no key", () => {
		expect(checkAgendaFeatures("<span>Imani Clarke (V)</span>")).toMatch(
			/shows no visiting Toastmaster/,
		);
	});
});
