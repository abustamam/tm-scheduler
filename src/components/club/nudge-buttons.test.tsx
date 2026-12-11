// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NudgeButtons } from "./nudge-buttons";

const base = {
	name: "Jane",
	roleName: "Timer",
	meetingDate: "Thu, Jul 23",
	shareUrl: "https://gavelup.app/club/mcf/meeting/abc",
	mode: "confirm" as const,
};

/** jsdom's own UA is desktop-shaped, so tests that want the mobile branch have
 *  to say so. Restored by `vi.restoreAllMocks` in afterEach. */
function pretendUserAgent(ua: string) {
	vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(ua);
}

describe("NudgeButtons", () => {
	afterEach(() => {
		cleanup();
		vi.restoreAllMocks();
	});

	it("links a desktop viewer to WhatsApp Web, not the wa.me interstitial", () => {
		// jsdom reports a desktop UA, which is the case being asserted (#485).
		render(<NudgeButtons {...base} phone="14155552671" email={null} />);
		const wa = screen.getByRole("link", { name: /whatsapp/i });
		const href = wa.getAttribute("href") ?? "";
		expect(href).toContain("https://web.whatsapp.com/send/?phone=14155552671");
		expect(href).not.toContain("wa.me");
		expect(wa.getAttribute("target")).toBe("_blank");
	});

	it("links a mobile viewer to wa.me so the app takes over", () => {
		pretendUserAgent(
			"Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
		);
		render(<NudgeButtons {...base} phone="14155552671" email={null} />);
		const wa = screen.getByRole("link", { name: /whatsapp/i });
		expect(wa.getAttribute("href")).toContain("https://wa.me/14155552671");
	});

	it("shows an Email link when the target has an email", () => {
		render(<NudgeButtons {...base} phone={null} email="j@x.io" />);
		const mail = screen.getByRole("link", { name: /email/i });
		expect(mail.getAttribute("href")).toContain("mailto:j@x.io");
	});

	/** Guards the prop→draft wiring (#486). Without these, dropping
	 *  `preferredName` from the `buildNudge` call leaves every other test green. */
	function draftText(link: Element): string {
		const href = link.getAttribute("href") ?? "";
		const params = new URL(href.replace(/^mailto:/, "https://x/")).searchParams;
		return decodeURIComponent(params.get("text") ?? params.get("body") ?? "");
	}

	it("greets by first name when no goes-by name is recorded", () => {
		render(
			<NudgeButtons
				{...base}
				name="Zabihullah Kogyani"
				phone="14155552671"
				email={null}
			/>,
		);
		const draft = draftText(screen.getByRole("link", { name: /whatsapp/i }));
		expect(draft).toContain("Hi Zabihullah,");
		expect(draft).not.toContain("Kogyani");
	});

	it("greets by the recorded goes-by name on both channels", () => {
		render(
			<NudgeButtons
				{...base}
				name="Abdul-Rasheed Bustamam"
				preferredName="Rasheed"
				phone="14155552671"
				email="r@x.io"
			/>,
		);
		expect(
			draftText(screen.getByRole("link", { name: /whatsapp/i })),
		).toContain("Hi Rasheed,");
		expect(draftText(screen.getByRole("link", { name: /email/i }))).toContain(
			"Hi Rasheed,",
		);
	});

	it("shows only the present channel, not a disabled placeholder", () => {
		render(<NudgeButtons {...base} phone={null} email="j@x.io" />);
		expect(screen.queryByRole("link", { name: /whatsapp/i })).toBeNull();
	});

	it("renders a muted no-contact state when neither is present", () => {
		render(<NudgeButtons {...base} phone={null} email={null} />);
		expect(screen.getByText(/no contact on file/i)).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
	});

	it("fires onContacted when the WhatsApp draft link is clicked", async () => {
		const onContacted = vi.fn();
		const user = userEvent.setup();
		render(
			<NudgeButtons
				{...base}
				phone="14155552671"
				email={null}
				onContacted={onContacted}
			/>,
		);
		const wa = await screen.findByRole("link", { name: /whatsapp/i });
		await user.click(wa);
		expect(onContacted).toHaveBeenCalledTimes(1);
	});

	it("fires onContacted when the Email draft link is clicked", async () => {
		const onContacted = vi.fn();
		const user = userEvent.setup();
		render(
			<NudgeButtons
				{...base}
				phone={null}
				email="j@x.io"
				onContacted={onContacted}
			/>,
		);
		const mail = await screen.findByRole("link", { name: /email/i });
		await user.click(mail);
		expect(onContacted).toHaveBeenCalledTimes(1);
	});

	it("renders an attendance draft with no role name", () => {
		const { getByRole } = render(
			<NudgeButtons
				name="Sam Rivera"
				phone="+15551234567"
				email={null}
				meetingDate="Tue 19 Aug"
				shareUrl="https://club.example/m"
				mode="attendance"
			/>,
		);
		const link = getByRole("link", { name: /whatsapp/i });
		const href = decodeURIComponent(link.getAttribute("href") ?? "");
		expect(href).toContain("are you able to make our Tue 19 Aug meeting");
		expect(href).not.toContain("undefined");
	});

	it("renders a level draft (#900) with the level, the project and no role", () => {
		const { getByRole } = render(
			<NudgeButtons
				name="Maya Chen"
				phone="+15551234567"
				email="maya@example.com"
				meetingDate="Tue, Oct 13"
				shareUrl="https://club.example/m"
				mode="level"
				pathName="Presentation Mastery"
				level={2}
				projectsLeft={1}
				projectNames={["Inspire Your Audience"]}
				electivesToChoose={0}
			/>,
		);
		for (const name of [/whatsapp/i, /email/i]) {
			const href = decodeURIComponent(
				getByRole("link", { name }).getAttribute("href") ?? "",
			);
			expect(href).toContain(
				"Hi Maya, you're 1 project from finishing Presentation Mastery Level 2: Inspire Your Audience. Want to get it on the agenda for Tue, Oct 13? https://club.example/m",
			);
			expect(href).not.toContain("undefined");
		}
	});

	it("keeps its labels by default, so the agenda and recruit picker are untouched", () => {
		render(<NudgeButtons {...base} phone="14155552671" email="j@x.io" />);
		const wa = screen.getByRole("link", { name: "WhatsApp" });
		const mail = screen.getByRole("link", { name: "Email" });
		expect(wa).toBeTruthy();
		expect(mail).toBeTruthy();
		// accname SKIPS a whitespace-only `aria-label` and falls through to
		// content, so the role query above passes whether the attribute is
		// absent or merely empty. Pin absent explicitly — matches the idiom at
		// `whatsapp-phone-link.test.tsx:211` — so a future `aria-label=""` leak
		// on the labelled path cannot hide behind this test.
		expect(wa.getAttribute("aria-label")).toBeNull();
		expect(mail.getAttribute("aria-label")).toBeNull();
		// Same reasoning applies to `title`: content already wins the accessible
		// name here, so an unconditional `title` would leak a tooltip neither the
		// agenda slot cards nor the recruit picker ever asked for, and nothing
		// above would notice — accname only falls back to `title` when content
		// AND `aria-label` are both absent.
		expect(wa.getAttribute("title")).toBeNull();
		expect(mail.getAttribute("title")).toBeNull();
	});

	it("iconOnly drops the text but NOT the accessible name", () => {
		// The visible text WAS the accessible name. Removing it without putting one
		// back leaves a screen reader announcing "link", and leaves the buttons
		// unqueryable by anything but position. Note the existing tests in this
		// file query `/whatsapp/i`, which matches BOTH the label and the new
		// aria-label — so those cannot catch a missing accessible name, and these
		// assert the exact strings instead.
		const waLabel = "Message Jane on WhatsApp, opens in a new tab";
		const mailLabel = "Email Jane";
		render(
			<NudgeButtons
				{...base}
				iconOnly
				// `name`, not `preferredName`: giving the fixture a DIFFERENT
				// `preferredName` ("Janey") means a mutation that swaps the label
				// const from `name` to `preferredName` produces "Message Janey on
				// WhatsApp…" — a real mismatch against `waLabel` above — rather than
				// "Message undefined on WhatsApp…", which would fail this test for
				// the wrong reason (`base` carries no `preferredName` at all) and
				// prove nothing about which field the label is actually pinned to.
				preferredName="Janey"
				phone="14155552671"
				email="j@x.io"
			/>,
		);
		expect(screen.queryByText("WhatsApp")).toBeNull();
		expect(screen.queryByText("Email")).toBeNull();
		expect(screen.getByRole("link", { name: waLabel })).toBeTruthy();
		expect(screen.getByRole("link", { name: mailLabel })).toBeTruthy();

		// ATTRIBUTE-level, deliberately. The role query above passes on `title`
		// alone — accname falls back to it when the content is empty and the icon
		// is `aria-hidden` — so on its own it cannot tell the two apart. `title`
		// is not announced by touch screen readers, and this rail runs on a
		// tablet, so the `aria-label` is the one that has to be there.
		const wa = screen.getByRole("link", { name: waLabel });
		expect(wa.getAttribute("aria-label")).toBe(waLabel);
		const mail = screen.getByRole("link", { name: mailLabel });
		expect(mail.getAttribute("aria-label")).toBe(mailLabel);

		// `title` is a SEPARATE attribute from `aria-label` — accname reads
		// content-then-aria-label-then-title, so nothing above proves `title` is
		// still set once `aria-label` is present. Pin it independently: the
		// comment two lines up spends five lines contrasting the two, which
		// would otherwise mislead the next reader into thinking `title` is
		// covered by the role query.
		expect(wa.getAttribute("title")).toBe(waLabel);
		expect(mail.getAttribute("title")).toBe(mailLabel);

		// `icon-sm` is the flag's REASON TO EXIST — dropping the text saves ~40px,
		// dropping `sm`'s padding for `icon-sm` saves the rest. Deleting the size
		// change left every other assertion green, so this is the only thing
		// standing between the feature and a silent revert.
		//
		// `data-size`, not the Tailwind class: this pins the DECISION (we asked
		// for icon-sm) rather than Tailwind's current rendering of it, so a
		// shadcn/Tailwind bump that redefines the `icon-sm` token does not fail a
		// test that is still correct — `button.tsx` emits `data-size={size}` onto
		// `Comp`, which under `asChild` is `Slot.Root`, so it rides onto this `<a>`
		// the same way `className` does. A `className.toContain("size-8")` check
		// would also pass on a hypothetical `size-80`; `data-size` cannot.
		expect(wa.getAttribute("data-size")).toBe("icon-sm");
		expect(mail.getAttribute("data-size")).toBe("icon-sm");
	});

	it("still says so when there is no contact, iconOnly or not", () => {
		// The widest thing this component renders, and the one branch the flag
		// deliberately leaves alone. Nothing else observes that decision. Renders
		// BOTH cases — the name promises "iconOnly or not", so it renders both,
		// rather than leaving the "or not" half to the older, differently-named
		// no-contact test ~90 lines up.
		const iconOnlyRender = render(
			<NudgeButtons {...base} iconOnly phone={null} email={null} />,
		);
		expect(screen.getByText(/no contact on file/i)).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
		iconOnlyRender.unmount();

		render(<NudgeButtons {...base} phone={null} email={null} />);
		expect(screen.getByText(/no contact on file/i)).toBeTruthy();
		expect(screen.queryByRole("link")).toBeNull();
	});

	describe("preferred contact (#1094)", () => {
		const both = { phone: "+14155552671", email: "j@x.io" };
		const names = () =>
			screen.getAllByRole("link").map((l) => l.textContent ?? "");

		// protects=with no preference a phone offers SMS before WhatsApp, then Email, no badge; fails_when=SMS stays preferred-only (#1094's old rule) or follows WhatsApp; no_claim=the hrefs (matrix below)
		it("offers SMS, WhatsApp and Email, in that order, with no preference", () => {
			render(<NudgeButtons {...base} {...both} preferredContact={null} />);
			expect(names()).toEqual(["SMS", "WhatsApp", "Email"]);
		});

		it("leads with and marks a preferred Email", () => {
			render(<NudgeButtons {...base} {...both} preferredContact="email" />);
			expect(names()).toEqual(["EmailPreferred", "SMS", "WhatsApp"]);
		});

		it("leads with and marks a preferred WhatsApp, without extras", () => {
			render(<NudgeButtons {...base} {...both} preferredContact="whatsapp" />);
			expect(names()).toEqual(["WhatsAppPreferred", "Email"]);
		});

		it("adds an SMS draft first with the WhatsApp draft's text", () => {
			render(<NudgeButtons {...base} {...both} preferredContact="sms" />);
			expect(names()).toEqual(["SMSPreferred", "WhatsApp", "Email"]);
			const [sms, wa] = screen.getAllByRole("link");
			expect(sms?.getAttribute("href")).toContain("sms:+14155552671?body=");
			const smsText = decodeURIComponent(
				(sms?.getAttribute("href") ?? "").split("body=")[1] ?? "",
			);
			const waText = decodeURIComponent(
				new URL(wa?.getAttribute("href") ?? "").searchParams.get("text") ?? "",
			);
			expect(smsText).toBe(waText);
			expect(smsText).toContain("Timer");
		});

		it("adds a tel: Call button first", () => {
			render(<NudgeButtons {...base} {...both} preferredContact="call" />);
			expect(names()).toEqual(["CallPreferred", "SMS", "WhatsApp", "Email"]);
			expect(screen.getAllByRole("link")[0]?.getAttribute("href")).toBe(
				"tel:+14155552671",
			);
		});

		it("marks the preferred icon button in its aria-label", () => {
			render(
				<NudgeButtons {...base} {...both} preferredContact="sms" iconOnly />,
			);
			const links = screen.getAllByRole("link");
			expect(links).toHaveLength(3);
			expect(links[0]?.getAttribute("aria-label")).toBe(
				"Text Jane by SMS (preferred)",
			);
		});

		it("renders no SMS button when the phone has no digits", () => {
			render(
				<NudgeButtons
					{...base}
					phone="ask at church"
					email="j@x.io"
					preferredContact="sms"
				/>,
			);
			expect(names()).toEqual(["Email"]);
		});

		it("fires onContacted from Call and SMS", async () => {
			const onContacted = vi.fn();
			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="call"
					onContacted={onContacted}
				/>,
			);
			const link = screen.getAllByRole("link")[0];
			link?.addEventListener("click", (e) => e.preventDefault());
			await userEvent.click(link as HTMLElement);
			cleanup();
			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="sms"
					onContacted={onContacted}
				/>,
			);
			const sms = screen.getAllByRole("link")[0];
			sms?.addEventListener("click", (e) => e.preventDefault());
			await userEvent.click(sms as HTMLElement);
			expect(onContacted).toHaveBeenCalledTimes(2);
		});
	});

	// protects=an SMS draft with the nudge body is offered for every preference except WhatsApp, in both layouts, ahead of WhatsApp when nothing is preferred; fails_when=the `!== "whatsapp"` gate is `=== "sms"` again, is dropped for WhatsApp-preferred, or SMS renders after WhatsApp; no_claim=that the OS opens a message app (jsdom has no sms: handler)
	describe("SMS beside WhatsApp (#1758)", () => {
		const both = { phone: "+14155552671", email: "j@x.io" };
		const prefs = [null, "email", "call", "sms", "whatsapp"] as const;
		const smsLinks = (layout: "inline" | "menu") =>
			(layout === "menu"
				? screen.queryAllByRole("menuitem")
				: screen.queryAllByRole("link")
			).filter((a) => (a.getAttribute("href") ?? "").startsWith("sms:"));

		for (const layout of ["inline", "menu"] as const) {
			for (const pref of prefs) {
				it(`${layout}, preference ${pref ?? "none"}: SMS ${pref === "whatsapp" ? "hidden" : "shown with the body"}`, async () => {
					render(
						<NudgeButtons
							{...base}
							{...both}
							preferredContact={pref}
							layout={layout}
						/>,
					);
					if (layout === "menu") {
						await userEvent.click(
							screen.getByRole("button", { name: "Contact Jane" }),
						);
					}
					const sms = smsLinks(layout);
					if (pref === "whatsapp") {
						expect(sms).toHaveLength(0);
						return;
					}
					expect(sms).toHaveLength(1);
					expect(sms[0]?.getAttribute("href")).toMatch(
						/^sms:\+14155552671\?body=/,
					);
					const all =
						layout === "menu"
							? screen.getAllByRole("menuitem")
							: screen.getAllByRole("link");
					const hrefs = all.map((a) => a.getAttribute("href") ?? "");
					if (pref === null) {
						expect(hrefs.findIndex((h) => h.startsWith("sms:"))).toBeLessThan(
							hrefs.findIndex((h) => h.includes("whatsapp")),
						);
					}
				});
			}
		}

		// protects=on iOS the SMS body separator is `&body=`, elsewhere `?body=`; fails_when=the iOS flag stops reaching smsHref for a non-preferred SMS; no_claim=real iOS Messages behaviour
		it("uses &body= on iOS and ?body= elsewhere", () => {
			const ua = vi.spyOn(window.navigator, "userAgent", "get");
			ua.mockReturnValue(
				"Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15",
			);
			render(<NudgeButtons {...base} {...both} preferredContact={null} />);
			expect(smsLinks("inline")[0]?.getAttribute("href")).toMatch(
				/^sms:\+14155552671&body=/,
			);
			cleanup();
			ua.mockReturnValue("Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36");
			render(<NudgeButtons {...base} {...both} preferredContact={null} />);
			expect(smsLinks("inline")[0]?.getAttribute("href")).toMatch(
				/^sms:\+14155552671\?body=/,
			);
			ua.mockRestore();
		});

		// protects=a digit-less phone yields no SMS for a non-preferred method either; fails_when=the gate bypasses smsHref's null; no_claim=none beyond protects
		it("renders no SMS for a phone with no digits and no preference", () => {
			render(
				<NudgeButtons
					{...base}
					phone="ask at church"
					email="j@x.io"
					preferredContact={null}
				/>,
			);
			expect(smsLinks("inline")).toHaveLength(0);
		});
	});

	describe('layout="menu" (#1309)', () => {
		const both = { phone: "+14155552671", email: "j@x.io" };
		const open = async () => {
			await userEvent.click(
				screen.getByRole("button", { name: "Contact Jane" }),
			);
			return screen.getAllByRole("menuitem");
		};

		it("lists every available method in one Contact menu, each an <a> with today's href", async () => {
			// The hrefs the inline layout renders, read from a sibling render, so the
			// menu cannot drift from them.
			const inline = render(
				<NudgeButtons {...base} {...both} preferredContact="sms" />,
			);
			const inlineHrefs = screen
				.getAllByRole("link")
				.map((l) => l.getAttribute("href"));
			inline.unmount();

			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="sms"
					layout="menu"
				/>,
			);
			// Nothing inline until the menu opens.
			expect(screen.queryAllByRole("link")).toHaveLength(0);
			const items = await open();
			expect(items.map((i) => i.tagName)).toEqual(["A", "A", "A"]);
			expect(items.map((i) => i.getAttribute("href"))).toEqual(inlineHrefs);
			// WhatsApp opens in a new tab with the same rel, as inline.
			const wa = items.find((i) => i.textContent === "WhatsApp");
			expect(wa?.getAttribute("target")).toBe("_blank");
			expect(wa?.getAttribute("rel")).toBe("noopener noreferrer");
		});

		it("lists the preferred method first with a visible '· preferred' suffix", async () => {
			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="email"
					layout="menu"
				/>,
			);
			const items = await open();
			expect(items.map((i) => i.textContent)).toEqual([
				"Email · preferred",
				"SMS",
				"WhatsApp",
			]);
		});

		it("renders nothing at all when no method is available", () => {
			const { container } = render(
				<NudgeButtons {...base} phone={null} email={null} layout="menu" />,
			);
			expect(container.innerHTML).toBe("");
		});

		it("fires onContacted when a menu item is chosen", async () => {
			const onContacted = vi.fn();
			render(
				<NudgeButtons
					{...base}
					{...both}
					layout="menu"
					onContacted={onContacted}
				/>,
			);
			const items = await open();
			const mail = items.find((i) => i.textContent === "Email");
			mail?.addEventListener("click", (e) => e.preventDefault());
			await userEvent.click(mail as HTMLElement);
			expect(onContacted).toHaveBeenCalledTimes(1);
		});

		it("keeps the opens-in-a-new-tab announcement on the external item only", async () => {
			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="whatsapp"
					layout="menu"
				/>,
			);
			const items = await open();
			expect(items.map((i) => i.getAttribute("aria-label"))).toEqual([
				"WhatsApp (preferred), opens in a new tab",
				null,
			]);
			// The visible text is untouched by the label.
			expect(items[0]?.textContent).toBe("WhatsApp · preferred");
		});

		it("fires onContacted when a menu item is chosen with the keyboard", async () => {
			const onContacted = vi.fn();
			render(
				<NudgeButtons
					{...base}
					{...both}
					layout="menu"
					onContacted={onContacted}
				/>,
			);
			screen.getByRole("button", { name: "Contact Jane" }).focus();
			await userEvent.keyboard("{Enter}");
			const mail = screen
				.getAllByRole("menuitem")
				.find((i) => i.textContent === "Email");
			mail?.addEventListener("click", (e) => e.preventDefault());
			(mail as HTMLElement).focus();
			await userEvent.keyboard("{Enter}");
			expect(onContacted).toHaveBeenCalledTimes(1);
		});

		it("leaves the inline links unchanged when no layout is given", () => {
			render(<NudgeButtons {...base} {...both} preferredContact="sms" />);
			const links = screen.getAllByRole("link");
			expect(links.map((l) => l.textContent)).toEqual([
				"SMSPreferred",
				"WhatsApp",
				"Email",
			]);
			expect(links.map((l) => l.getAttribute("href"))).toEqual([
				expect.stringMatching(/^sms:\+14155552671\?body=/),
				expect.stringMatching(
					/^https:\/\/web\.whatsapp\.com\/send\/\?phone=14155552671/,
				),
				expect.stringMatching(/^mailto:j@x\.io\?/),
			]);
			expect(screen.queryByRole("button", { name: /Contact/ })).toBeNull();
			// An explicit "inline" is the same markup as the default.
			const byDefault = document.body.innerHTML;
			cleanup();
			render(
				<NudgeButtons
					{...base}
					{...both}
					preferredContact="sms"
					layout="inline"
				/>,
			);
			expect(document.body.innerHTML).toBe(byDefault);
		});
	});
});
