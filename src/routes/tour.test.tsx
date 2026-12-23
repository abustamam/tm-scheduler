// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AI_CONNECTOR_SETUP_LINE } from "#/components/marketing/tour/assistant-demo";
import { PRESENT_DEMO_SLIDE_TITLES } from "#/components/marketing/tour/present-demo";
import {
	FOUNDER_BLURB,
	PILOT_PRICING_LINE,
	TOASTMASTERS_DISCLAIMER,
} from "#/lib/brand";
import { renderUnderMemoryRouter } from "#/test/router-harness";
import { Route } from "./tour";

const SCENES = [
	"Claim a role in one tap.",
	"The agenda writes itself.",
	"Put it on the screen.",
	"Run the room.",
	"Between meetings, the officers' view.",
	"Works with your AI assistant.",
];

/** The five words the issue bans from this page's copy. */
const BANNED = ["streamline", "empower", "solution", "seamless", "leverage"];

let fetchSpy: ReturnType<typeof vi.fn>;
let xhrOpen: ReturnType<typeof vi.fn>;
let beaconSpy: ReturnType<typeof vi.fn>;
let socketSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
	fetchSpy = vi.fn(() => Promise.reject(new Error("no network in a demo")));
	vi.stubGlobal("fetch", fetchSpy);
	xhrOpen = vi.fn();
	vi.stubGlobal(
		"XMLHttpRequest",
		class {
			open = xhrOpen;
			send() {}
			setRequestHeader() {}
			addEventListener() {}
		},
	);
	beaconSpy = vi.fn(() => true);
	Object.defineProperty(navigator, "sendBeacon", {
		value: beaconSpy,
		configurable: true,
		writable: true,
	});
	socketSpy = vi.fn();
	vi.stubGlobal("WebSocket", socketSpy);
	vi.stubGlobal("EventSource", socketSpy);
	// Reduced motion, so the assistant demo shows both bubbles without an
	// IntersectionObserver (jsdom has none).
	vi.stubGlobal(
		"matchMedia",
		vi.fn((query: string) => ({
			matches: query.includes("prefers-reduced-motion: reduce"),
			media: query,
			addEventListener: () => {},
			removeEventListener: () => {},
		})),
	);
});

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
	// Not a global stub, so unstubAllGlobals leaves it; jsdom has no native one.
	Reflect.deleteProperty(navigator, "sendBeacon");
});

/** The route's `head` meta. It is synchronous here; the router's type allows a promise. */
function headMeta(): Array<Record<string, unknown> | undefined> {
	const head = Route.options.head?.({} as never) as
		| { meta?: Array<Record<string, unknown> | undefined> }
		| undefined;
	return head?.meta ?? [];
}

async function renderTour() {
	const Component = Route.options.component as React.ComponentType;
	await renderUnderMemoryRouter(<Component />);
}

describe("/tour", () => {
	it("renders the six scenes as h2s, in order", async () => {
		await renderTour();
		const h2s = screen
			.getAllByRole("heading", { level: 2 })
			.map((h) => h.textContent ?? "");
		expect(h2s).toHaveLength(SCENES.length);
		SCENES.forEach((title, i) => {
			expect(h2s[i].startsWith(title)).toBe(true);
		});
	});

	// Pins the class only: jsdom lays out nothing, so where the line actually
	// breaks is checked in a browser, not here.
	it("puts the hero's hyphenated words in whitespace-nowrap spans", async () => {
		await renderTour();
		const h1 = screen.getByRole("heading", { level: 1 });
		expect(h1.textContent).toBe(
			"One meeting, from sign-up sheet to Best Speaker.",
		);
		// text-balance broke the headline as "sign-" / "up sheet" at 1440px.
		const hero = h1.parentElement as HTMLElement;
		for (const word of ["sign-up", "Ah-Counter"]) {
			expect(within(hero).getByText(word).className).toContain(
				"whitespace-nowrap",
			);
		}
	});

	it("marks the assistant scene Beta, with the connector setup line", async () => {
		await renderTour();
		const h2 = screen.getByRole("heading", {
			level: 2,
			name: /Works with your AI assistant/,
		});
		expect(within(h2).getByText("Beta")).toBeTruthy();
		expect(screen.getByText(AI_CONNECTOR_SETUP_LINE)).toBeTruthy();
	});

	it("shows the real screenshots in scenes 2 and 5, and a working deck in scene 3", async () => {
		await renderTour();
		const srcs = screen
			.getAllByRole("img")
			.map((img) => img.getAttribute("src"));
		expect(srcs).toEqual([
			"/landing/tour-agenda.png",
			"/landing/tour-vpe.png",
			"/landing/tour-vpm.png",
		]);
		for (const img of screen.getAllByRole("img")) {
			expect(img.getAttribute("alt")).toMatch(/Harbor City Speakers/);
		}
	});

	it("crops the agenda shot to its printed sheet", async () => {
		await renderTour();
		const [agenda] = screen.getAllByRole("img");
		const classes = agenda.className.split(/\s+/);
		for (const c of ["aspect-[816/1000]", "object-cover", "object-left-top"]) {
			expect(classes).toContain(c);
		}
	});

	it("puts a clickable present deck in scene 3 instead of a picture", async () => {
		await renderTour();
		const s3 = document.querySelector('[data-scene="3"]') as HTMLElement;
		expect(within(s3).queryByRole("img")).toBeNull();
		expect(within(s3).getByText("1 / 5")).toBeTruthy();
		fireEvent.click(within(s3).getByRole("button", { name: "Next slide" }));
		expect(within(s3).getByText("2 / 5")).toBeTruthy();
	});

	it("numbers the steps 1 to 6, with the officers' stop at 5 and the assistant at 6", async () => {
		await renderTour();
		const steps = Array.from(document.querySelectorAll("section[data-scene]"));
		expect(steps.map((s) => s.getAttribute("data-scene"))).toEqual([
			"1",
			"2",
			"3",
			"4",
			"5",
			"6",
		]);
		steps.forEach((section, i) => {
			expect(
				within(section as HTMLElement).getByText(`Step ${i + 1}`),
			).toBeTruthy();
		});
		const h2 = (n: number) =>
			(steps[n - 1] as HTMLElement).querySelector("h2")?.textContent ?? "";
		expect(h2(5)).toBe("Between meetings, the officers' view.");
		expect(h2(6).startsWith("Works with your AI assistant.")).toBe(true);
		expect(screen.getByText(/^Six stops\./)).toBeTruthy();
	});

	it("shows the VPE and VPM dashboards, stacked and uncropped, in the officers' stop", async () => {
		await renderTour();
		const scene = document.querySelector(
			'section[data-scene="5"]',
		) as HTMLElement;
		const imgs = within(scene).getAllByRole("img");
		expect(imgs.map((img) => img.getAttribute("src"))).toEqual([
			"/landing/tour-vpe.png",
			"/landing/tour-vpm.png",
		]);
		for (const img of imgs) {
			expect(img.getAttribute("alt")).toMatch(/Harbor City Speakers/);
			// The captures are 1600x900, not the 1600x1000 of the other shots.
			expect(img.getAttribute("width")).toBe("1600");
			expect(img.getAttribute("height")).toBe("900");
			const classes = img.className.split(/\s+/);
			expect(classes).toContain("h-auto");
			expect(classes).not.toContain("object-cover");
		}
		expect(imgs[0].getAttribute("alt")).toMatch(/VP Education/);
		expect(imgs[1].getAttribute("alt")).toMatch(/VP Membership/);
	});

	it("says, in the officers' stop, that GavelUp drafts and the officer sends", async () => {
		await renderTour();
		const scene = document.querySelector(
			'section[data-scene="5"]',
		) as HTMLElement;
		const text = scene.textContent ?? "";
		expect(text).toContain("GavelUp writes the draft. You send it.");
		expect(text).toMatch(/VP Education/);
		expect(text).toMatch(/VP Membership/);
	});

	it("works the shipped features into the existing stops (#946)", async () => {
		await renderTour();
		const scene = (n: number) =>
			document.querySelector(`section[data-scene="${n}"]`)?.textContent ?? "";
		expect(scene(1)).toMatch(/before and\s+during the meeting/);
		expect(scene(3)).toMatch(/next\s+week's open roles with a QR\s+code/);
		expect(scene(5)).toMatch(/needs an experienced member to pair with/);
		expect(scene(5)).toMatch(/WhatsApp message, an email and a flyer/);
	});

	// protects=step 3 places the open-roles slide where the demo deck has it; fails_when=the copy or the demo's slide order changes without the other
	it("says where the open-roles slide really is in the deck", async () => {
		await renderTour();
		expect(PRESENT_DEMO_SLIDE_TITLES.slice(-2)).toEqual([
			"What's on tap for next meeting",
			"Thank You",
		]);
		const step3 =
			document.querySelector('section[data-scene="3"]')?.textContent ?? "";
		expect(step3).toMatch(
			/Just before the closing Thank You, a slide shows next\s+week's open roles/,
		);
		expect(step3).not.toMatch(/last slide/i);
	});

	// protects=the cover, digital agenda and award reveal sentences; fails_when=one is dropped or moved to another stop
	it("works the cover ask, the phone agenda and the award reveal into their stops", async () => {
		await renderTour();
		const scene = (n: number) =>
			document.querySelector(`section[data-scene="${n}"]`)?.textContent ?? "";
		expect(scene(1)).toMatch(
			/Signed in and dropping a role in the last 48 hours\? GavelUp asks who can cover/,
		);
		expect(scene(1)).toMatch(/drafts the message\. You send it\./);
		expect(scene(2)).toMatch(/run of show on their own phone/);
		expect(scene(4)).toMatch(/not the voters/);
		expect(scene(4)).toMatch(/drum roll first/);
	});

	// protects=each officers' shot has a phone capture below `sm` with its real size; fails_when=a source, its media query or its dimensions drift from the PNG on disk
	it("serves the officers' stop a phone capture below sm, sized to the file", async () => {
		await renderTour();
		const sources = Array.from(
			document.querySelectorAll('section[data-scene="5"] picture > source'),
		);
		expect(sources.map((s) => s.getAttribute("srcset"))).toEqual([
			"/landing/tour-vpe-phone.png",
			"/landing/tour-vpm-phone.png",
		]);
		for (const source of sources) {
			// Tailwind's `sm` starts at 640px.
			expect(source.getAttribute("media")).toBe("(max-width: 639px)");
			// A PNG's width and height are the two words at bytes 16 and 20.
			const png = readFileSync(
				resolve("public", `.${source.getAttribute("srcset")}`),
			);
			expect(Number(source.getAttribute("width"))).toBe(png.readUInt32BE(16));
			expect(Number(source.getAttribute("height"))).toBe(png.readUInt32BE(20));
		}
	});

	it("closes with the pilot pricing line, the founder note and a /request-access link", async () => {
		await renderTour();
		expect(screen.getByText(PILOT_PRICING_LINE)).toBeTruthy();
		expect(screen.getByText(FOUNDER_BLURB)).toBeTruthy();
		const cta = screen.getByRole("link", { name: "Request access" });
		expect(cta.getAttribute("href")).toBe("/request-access");
		// After the last scene.
		const lastScene = screen.getByRole("heading", {
			level: 2,
			name: /Works with your AI assistant/,
		});
		expect(
			lastScene.compareDocumentPosition(cta) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("renders inside MarketingShell, so the TI disclaimer is on the page", async () => {
		await renderTour();
		expect(
			within(screen.getByRole("contentinfo")).getByText(
				TOASTMASTERS_DISCLAIMER,
			),
		).toBeTruthy();
	});

	it("issues no network request, even after every demo is played", async () => {
		await renderTour();
		fireEvent.click(screen.getByRole("button", { name: "Next slide" }));
		fireEvent.click(screen.getByRole("button", { name: "Claim Timer — open" }));
		fireEvent.click(screen.getByRole("button", { name: "Jordan Reyes" }));
		fireEvent.click(screen.getByRole("button", { name: "Claim" }));
		fireEvent.click(screen.getByRole("button", { name: "Release" }));
		fireEvent.click(screen.getByRole("button", { name: "Start" }));
		fireEvent.click(screen.getByRole("button", { name: "Stop" }));
		fireEvent.click(
			screen.getByRole("button", { name: "Vote for Priya Nair" }),
		);
		fireEvent.click(screen.getByRole("button", { name: "Vote again" }));
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(xhrOpen).not.toHaveBeenCalled();
		expect(beaconSpy).not.toHaveBeenCalled();
		expect(socketSpy).not.toHaveBeenCalled();
	});

	it("contains none of the banned words", async () => {
		await renderTour();
		const text = (document.body.textContent ?? "").toLowerCase();
		const meta = headMeta()
			.map((m) => JSON.stringify(m))
			.join(" ")
			.toLowerCase();
		for (const word of BANNED) {
			expect(text).not.toContain(word);
			expect(meta).not.toContain(word);
		}
	});

	it("sets the title and the default share card as og:image", () => {
		const meta = headMeta();
		expect(meta).toContainEqual({
			title: "How GavelUp works: a tour for Toastmasters officers",
		});
		expect(meta).toContainEqual({
			property: "og:image",
			content: "https://gavelup.app/og/default.png",
		});
		expect(meta.some((m) => m && "name" in m && m.name === "description")).toBe(
			true,
		);
	});
});
