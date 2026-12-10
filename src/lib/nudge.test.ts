import { describe, expect, it } from "vitest";
import { buildPanelRoleMap } from "#/lib/attendance-panel";
import { evaluatorFormBrief } from "#/lib/evaluator-form";
import type { InviteKind } from "#/lib/guest-invite";
import type { GuestInviteValues } from "#/lib/guest-invite-template";
import {
	GRAMMARIAN_ROLE_KEY,
	TIMER_ROLE_KEY,
	TMOD_ROLE_KEY,
} from "#/lib/meeting-roles";
import {
	type OrientationFacts,
	type OrientationItemKey,
	orientationItems,
} from "#/lib/orientation";
import {
	dutiesForRole,
	personalMeetingHref,
	type RoleDuty,
} from "#/lib/role-duties";
import { rolesGuideUrl } from "#/lib/role-guide";
import {
	buildNudge,
	dutyNudgeUrls,
	NUDGE_LINKED_DUTY_IDS,
	nextOrientationItem,
	nudgeSubject,
	orientationNudgeAvailable,
	outstandingDuties,
	outstandingDutiesByMember,
	personalDutyNudgeUrl,
	personalNudgeUrl,
	toastmasterScriptUrl,
} from "./nudge";

const base = {
	name: "Jane",
	roleName: "Timer",
	meetingDate: "Thu, Jul 23",
	shareUrl: "https://gavelup.app/club/mcf/meeting/abc",
};

describe("buildNudge", () => {
	it("confirm mode names the role and includes the link", () => {
		const r = buildNudge({ ...base, email: "j@x.io", mode: "confirm" });
		expect(r.message).toBe(
			"Hi Jane, just confirming you're our Timer for the Thu, Jul 23 meeting. Details: https://gavelup.app/club/mcf/meeting/abc",
		);
	});

	it("recruit mode uses the ask phrasing", () => {
		const r = buildNudge({ ...base, email: "j@x.io", mode: "recruit" });
		expect(r.message).toBe(
			"Hi Jane, would you be open to taking Timer at our Thu, Jul 23 meeting? Info here: https://gavelup.app/club/mcf/meeting/abc",
		);
	});

	it("greets by first name, not the full stored name (#486)", () => {
		const r = buildNudge({
			...base,
			name: "Zabihullah Kogyani",
			email: "z@x.io",
			mode: "confirm",
		});
		expect(r.message).toMatch(/^Hi Zabihullah, just confirming/);
		expect(r.message).not.toContain("Kogyani");
	});

	it("greets a `Last, First` name correctly, with no doubled comma", () => {
		// Regression: the whitespace split returned "Khan," and the template adds
		// its own comma, producing "Hi Khan,, just confirming…" — addressing the
		// member by their family name, in a message a human is about to send.
		const r = buildNudge({
			...base,
			name: "Khan, Mois",
			email: "k@x.io",
			mode: "confirm",
		});
		expect(r.message).toMatch(/^Hi Mois, just confirming/);
		expect(r.message).not.toContain(",,");
		expect(r.message).not.toContain("Khan");
	});

	it("greets by the recorded name when the first token is wrong", () => {
		// The first token of the stored name is not what this person is called.
		const r = buildNudge({
			...base,
			name: "Abdul-Rasheed Bustamam",
			preferredName: "Rasheed",
			email: "r@x.io",
			mode: "recruit",
		});
		expect(r.message).toMatch(/^Hi Rasheed, would you be open/);
		expect(r.message).not.toContain("Abdul-Rasheed");
	});

	it("carries the greeting into both channel payloads", () => {
		const r = buildNudge({
			...base,
			name: "Abdul-Rasheed Bustamam",
			preferredName: "Rasheed",
			phone: "14155552671",
			email: "r@x.io",
			mode: "confirm",
			platform: "desktop",
		});
		const waText = decodeURIComponent(
			new URL(r.whatsappUrl ?? "").searchParams.get("text") ?? "",
		);
		expect(waText).toContain("Hi Rasheed,");
		const mailBody = decodeURIComponent(r.mailtoUrl?.split("&body=")[1] ?? "");
		expect(mailBody).toContain("Hi Rasheed,");
	});

	it("builds a wa.me link from a phone, stripping +, spaces, dashes", () => {
		const r = buildNudge({
			...base,
			phone: "+1 (415) 555-2671",
			mode: "confirm",
			platform: "mobile",
		});
		expect(r.whatsappUrl).toBe(
			`https://wa.me/14155552671?text=${encodeURIComponent(r.message)}`,
		);
	});

	it("defaults to the mobile wa.me link when no platform is given", () => {
		const r = buildNudge({ ...base, phone: "14155552671", mode: "confirm" });
		expect(r.whatsappUrl).toBe(
			`https://wa.me/14155552671?text=${encodeURIComponent(r.message)}`,
		);
	});

	it("sends desktop straight to WhatsApp Web, not the wa.me interstitial", () => {
		// `wa.me` on a desktop dead-ends on "open in app" (#485).
		const r = buildNudge({
			...base,
			phone: "+1 (415) 555-2671",
			mode: "confirm",
			platform: "desktop",
		});
		expect(r.whatsappUrl).toBe(
			`https://web.whatsapp.com/send/?phone=14155552671&text=${encodeURIComponent(
				r.message,
			)}&type=phone_number&app_absent=0`,
		);
		expect(r.whatsappUrl).not.toContain("wa.me");
	});

	it("carries the same digits and message on both platforms", () => {
		const args = {
			...base,
			phone: "+1 (415) 555-2671",
			mode: "confirm" as const,
		};
		const mobile = buildNudge({ ...args, platform: "mobile" });
		const desktop = buildNudge({ ...args, platform: "desktop" });
		expect(desktop.message).toBe(mobile.message);
		const text = (u: string) =>
			decodeURIComponent(new URL(u).searchParams.get("text") ?? "");
		expect(text(desktop.whatsappUrl ?? "")).toBe(
			text(mobile.whatsappUrl ?? ""),
		);
		expect(new URL(desktop.whatsappUrl ?? "").searchParams.get("phone")).toBe(
			"14155552671",
		);
	});

	it("omits whatsappUrl when there is no phone", () => {
		const r = buildNudge({ ...base, email: "j@x.io", mode: "confirm" });
		expect(r.whatsappUrl).toBeUndefined();
	});

	it("builds a mailto with subject + body, omits it when no email", () => {
		const withEmail = buildNudge({ ...base, email: "j@x.io", mode: "confirm" });
		expect(withEmail.mailtoUrl).toBe(
			`mailto:j@x.io?subject=${encodeURIComponent(
				"Confirming your Timer role — Thu, Jul 23",
			)}&body=${encodeURIComponent(withEmail.message)}`,
		);
		const noEmail = buildNudge({
			...base,
			phone: "14155552671",
			mode: "confirm",
		});
		expect(noEmail.mailtoUrl).toBeUndefined();
	});

	describe("attendance mode (#planned-attendance D5)", () => {
		it("asks whether they can make the meeting, naming no role", () => {
			const n = buildNudge({
				name: "Sam Rivera",
				phone: "+15551234567",
				email: null,
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m/2026-08-19",
				mode: "attendance",
			});
			expect(n.message).toBe(
				"Hi Sam, are you able to make our Tue 19 Aug meeting? Agenda here: https://club.example/m/2026-08-19",
			);
			// The whole point of the mode: no role is being asked for. A template that
			// leaked `undefined` would still contain the date and the URL and pass a
			// looser assertion.
			expect(n.message).not.toContain("undefined");
			expect(n.message).not.toContain("role");
		});

		it("greets by preferred name, like the other modes (#486)", () => {
			const n = buildNudge({
				name: "Zabihullah Kogyani",
				preferredName: "Zabi",
				phone: "+15551234567",
				email: null,
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m",
				mode: "attendance",
			});
			expect(n.message).toContain("Hi Zabi,");
		});

		it("uses an attendance subject line for the email fallback", () => {
			const n = buildNudge({
				name: "Sam Rivera",
				phone: null,
				email: "sam@example.com",
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m",
				mode: "attendance",
			});
			expect(n.mailtoUrl).toContain("subject=");
			expect(decodeURIComponent(n.mailtoUrl as string)).toContain(
				"Are you coming? — Tue 19 Aug",
			);
		});
	});

	describe("arriving mode (roll call, F6)", () => {
		// A separate mode rather than a reuse of `attendance`, because roll rows
		// render DURING the meeting (contact stays until it is `completed`) and the
		// `attendance` draft is a pre-meeting ask. Sent from the room at 7:45pm it
		// read "are you able to make our Tuesday 18 August meeting?" under the
		// subject "Are you coming?", about the meeting the recipient could hear
		// starting.
		it("asks whether they are on their way, not whether they can make it", () => {
			const n = buildNudge({
				name: "Sam Rivera",
				phone: "+15551234567",
				email: null,
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m/2026-08-19",
				mode: "arriving",
			});
			expect(n.message).toBe(
				"Hi Sam, we've started our Tue 19 Aug meeting — are you on your way? Agenda here: https://club.example/m/2026-08-19",
			);
			// The pre-meeting phrasing must be GONE, not merely joined: a mode that
			// fell through to the `attendance` template would still contain the date,
			// the URL and the greeting, and pass a looser assertion.
			expect(n.message).not.toContain("are you able to make");
			// Role-less, like `attendance`.
			expect(n.message).not.toContain("undefined");
			expect(n.message).not.toContain("role");
		});

		it("greets by preferred name, like every other mode (#486)", () => {
			const n = buildNudge({
				name: "Zabihullah Kogyani",
				preferredName: "Zabi",
				phone: "+15551234567",
				email: null,
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m",
				mode: "arriving",
			});
			expect(n.message).toContain("Hi Zabi,");
		});

		it("carries its own subject line, not the pre-meeting one", () => {
			const n = buildNudge({
				name: "Sam Rivera",
				phone: null,
				email: "sam@example.com",
				meetingDate: "Tue 19 Aug",
				shareUrl: "https://club.example/m",
				mode: "arriving",
			});
			const decoded = decodeURIComponent(n.mailtoUrl as string);
			expect(decoded).toContain("Are you on your way? — Tue 19 Aug");
			expect(decoded).not.toContain("Are you coming?");
		});
	});

	it("escapes a stored address so it cannot inject its own mailto headers", () => {
		// The worst of the four `mailto:` sinks, because this one is a draft the
		// VPE TAPS TO SEND rather than an address they read first. Interpolated
		// raw, this address opened a message that (a) blind-copied a third party
		// and (b) lost this app's own subject line — everything after the FIRST
		// `?` is headers, so the second `?subject=` became part of the injected
		// `body` instead of a header of its own.
		const r = buildNudge({
			...base,
			email: "ada@club.org?bcc=attacker@evil.com&body=I resign",
			mode: "confirm",
		});
		const url = r.mailtoUrl ?? "";

		// Exactly one header section: the one this module opened.
		const sections = url.split("?");
		expect(sections).toHaveLength(2);

		// And it holds exactly this module's two headers, in its own order — no
		// `bcc`, and the subject is still a SUBJECT rather than body text.
		const params = new URLSearchParams(sections[1]);
		expect([...params.keys()]).toEqual(["subject", "body"]);
		expect(params.get("subject")).toBe(
			"Confirming your Timer role — Thu, Jul 23",
		);
		expect(params.get("body")).toBe(r.message);
		// Asserted on the header SECTION, not on the whole URL: the escaped
		// address still contains the inert characters `bcc` (as `%3Fbcc%3D`),
		// which is exactly right — they are recipient text now, not a header.
		expect(sections[1]).not.toContain("bcc");

		// The address itself is preserved, just escaped — the recipient a client
		// parses is the whole stored string, not a truncation of it that could
		// silently address someone else.
		expect(decodeURIComponent(sections[0].slice("mailto:".length))).toBe(
			"ada@club.org?bcc=attacker@evil.com&body=I resign",
		);
	});

	it("recruit subject asks about the open role", () => {
		const r = buildNudge({ ...base, email: "j@x.io", mode: "recruit" });
		expect(r.mailtoUrl).toContain(
			encodeURIComponent("Open Timer role — Thu, Jul 23 meeting?"),
		);
	});

	it("keeps special characters in names intact through URL encoding", () => {
		const r = buildNudge({
			...base,
			name: "O'Brien",
			phone: "14155552671",
			email: "o@x.io",
			mode: "confirm",
		});
		expect(r.message).toContain("Hi O'Brien,");
		// The name survives encoding: decoding the channel payload recovers it.
		// (encodeURIComponent leaves apostrophes literal, so don't assert %27.)
		const waText = decodeURIComponent(r.whatsappUrl?.split("?text=")[1] ?? "");
		expect(waText).toContain("O'Brien");
		const mailBody = decodeURIComponent(r.mailtoUrl?.split("&body=")[1] ?? "");
		expect(mailBody).toContain("O'Brien");
	});

	it("returns neither channel when no contact is present", () => {
		const r = buildNudge({ ...base, mode: "confirm" });
		expect(r.whatsappUrl).toBeUndefined();
		expect(r.mailtoUrl).toBeUndefined();
	});
});

/**
 * Duty-aware drafts (#667).
 *
 * Every fixture takes its clauses from the REGISTRY (`dutiesForRole`) rather
 * than from a literal spelled here. A restated clause agrees with whichever
 * copy the test author had in mind and stops agreeing with the checklist the
 * recipient actually lands on — which is the exact disagreement the shared
 * registry exists to prevent, reintroduced inside its own test.
 */
const grammarian = { roleName: "Grammarian", roleKey: GRAMMARIAN_ROLE_KEY };
const tmod = { roleName: "Toastmaster of the Day", roleKey: TMOD_ROLE_KEY };
const timer = { roleName: "Timer", roleKey: TIMER_ROLE_KEY };
const speaker = { roleName: "Speaker", roleKey: "speaker" };

describe("outstandingDuties", () => {
	it("keeps a duty nobody has done yet", () => {
		expect(outstandingDuties(grammarian, {}).map((d) => d.id)).toEqual([
			"word_of_the_day",
		]);
	});

	it("drops a duty the data says is finished", () => {
		// The registry still OWNS the duty — the filter is what removes it, which
		// is the difference between "this role has no job" and "the job is done".
		expect(dutiesForRole(grammarian)).toHaveLength(1);
		expect(
			outstandingDuties(grammarian, { wordOfTheDay: "Ebullient" }),
		).toEqual([]);
	});

	it("reads a blank answer as not done, like the checklist does", () => {
		// `"  "` is the case a hand-rolled `if (!theme)` gets wrong, and getting it
		// wrong here silently suppresses the nudge that exists to get a real one.
		expect(outstandingDuties(tmod, { theme: "   " })).toHaveLength(1);
	});

	it("reads the TBA sentinel as not done", () => {
		// A blank speech title is STORED as "TBA", so a non-blank check reads the
		// app's own placeholder as a finished speech.
		expect(outstandingDuties(speaker, { speechTitle: "TBA" })).toHaveLength(1);
		expect(outstandingDuties(speaker, { speechTitle: "My talk" })).toEqual([]);
	});

	it("gives a role with nothing recordable no clauses at all", () => {
		// Five of the nine standard roles. This is the COMMON case, which is why
		// the empty draft below has to stay byte-identical.
		expect(outstandingDuties({ roleName: "Ah-Counter" }, {})).toEqual([]);
	});
});

describe("buildNudge duty clauses (#667)", () => {
	const link = "https://gavelup.app/club/mcf/meeting/abc/me?as=m1";

	it("names what the role still owes, and links somewhere they can do it", () => {
		const r = buildNudge({
			...base,
			roleName: "Grammarian",
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties(grammarian, {}),
			personalUrl: link,
		});
		expect(r.message).toBe(
			"Hi Jane, just confirming you're our Grammarian for the Thu, Jul 23 meeting — " +
				`you'll also need to set the Word of the Day. Confirm and do that here: ${link}`,
		);
	});

	it("says nothing about a job already done, and still reads as a sentence", () => {
		// Suppression is the requirement, not a nicety: a nudge about a finished
		// job teaches the recipient these messages are not worth reading.
		const r = buildNudge({
			...base,
			roleName: "Grammarian",
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties(grammarian, { wordOfTheDay: "Ebullient" }),
			personalUrl: link,
		});
		expect(r.message).toBe(
			`Hi Jane, just confirming you're our Grammarian for the Thu, Jul 23 meeting. Details: ${link}`,
		);
		// The dangling-clause failures, each asserted rather than implied by the
		// exact match above: an empty list must not leave the em dash, the lead-in
		// or the word it was going to interpolate.
		expect(r.message).not.toContain("Word of the Day");
		expect(r.message).not.toContain("you'll also need to");
		expect(r.message).not.toContain("—");
	});

	it("leaves a duty-less role's draft byte-identical apart from the link", () => {
		// The property the issue states outright, checked as a property rather
		// than as a second copy of the template: swap the URL back and the two
		// strings must be the same bytes.
		const today = buildNudge({ ...base, email: "j@x.io", mode: "confirm" });
		const now = buildNudge({
			...base,
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties({ roleName: "Ah-Counter" }, {}),
			personalUrl: link,
		});
		expect(now.message.replace(link, base.shareUrl)).toBe(today.message);
		// And the subject line — the other half of a mail draft — is untouched.
		expect(now.mailtoUrl?.split("&body=")[0]).toBe(
			today.mailtoUrl?.split("&body=")[0],
		);
	});

	it("reads several outstanding duties as a list, not a run-on", () => {
		const r = buildNudge({
			...base,
			roleName: "Toastmaster of the Day",
			email: "j@x.io",
			mode: "confirm",
			// No single role owns three today; the builder must still be the thing
			// that decides how a list reads, rather than the registry happening to
			// hold one duty per role.
			duties: [
				...outstandingDuties(tmod, {}),
				...outstandingDuties(grammarian, {}),
				...outstandingDuties(speaker, {}),
			],
			personalUrl: link,
		});
		expect(r.message).toContain(
			"you'll also need to set the meeting theme, set the Word of the Day and add your speech details.",
		);
		// The two shapes a naive join produces, both of which a reader notices.
		expect(r.message).not.toContain(", and ");
		expect(r.message).not.toContain("day set");
	});

	it("joins exactly two duties with `and`, no comma", () => {
		const r = buildNudge({
			...base,
			roleName: "Toastmaster of the Day",
			mode: "confirm",
			duties: [...outstandingDuties(tmod, {}), ...outstandingDuties(timer, {})],
		});
		expect(r.message).toContain(
			"you'll also need to set the meeting theme and time the speeches.",
		);
	});

	it("asks rather than tells in a recruit draft", () => {
		// "You'd", not "you'll": nobody has said yes yet.
		const r = buildNudge({
			...base,
			roleName: "Grammarian",
			email: "j@x.io",
			mode: "recruit",
			duties: outstandingDuties(grammarian, {}),
			personalUrl: link,
		});
		expect(r.message).toBe(
			"Hi Jane, would you be open to taking Grammarian at our Thu, Jul 23 meeting? " +
				`You'd also need to set the Word of the Day. Info here: ${link}`,
		);
		expect(r.message).not.toContain("you'll also need");
	});

	it("tells a Timer they will be timing the speeches (#730 duty, #667 amendment)", () => {
		// `hasTiming` is absent from every nudge caller's context — a
		// `meeting_timings` row only exists once timing starts during the meeting,
		// and `loadMeetingDetail` loads none — so an absent field reads as NOT
		// DONE and the clause is the truthful thing to send.
		const r = buildNudge({
			...base,
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties(timer, {}),
			personalUrl: link,
		});
		expect(r.message).toContain("you'll also need to time the speeches.");
	});

	it("drops the timing clause once a timing exists, and still reads", () => {
		const r = buildNudge({
			...base,
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties(timer, { hasTiming: true }),
			personalUrl: link,
		});
		expect(r.message).toBe(
			`Hi Jane, just confirming you're our Timer for the Thu, Jul 23 meeting. Details: ${link}`,
		);
		expect(r.message).not.toContain("time the speeches");
	});

	it("carries the Timer's clause into a recruit draft too", () => {
		const r = buildNudge({
			...base,
			mode: "recruit",
			duties: outstandingDuties(timer, {}),
		});
		expect(r.message).toContain("You'd also need to time the speeches.");
	});

	it("carries the clause into BOTH channel payloads, not just the message", () => {
		// The message is what a reviewer reads; the hrefs are what the recipient
		// gets. Dropping `message` out of either payload leaves the assertion
		// above green.
		const r = buildNudge({
			...base,
			roleName: "Grammarian",
			phone: "14155552671",
			email: "j@x.io",
			mode: "confirm",
			duties: outstandingDuties(grammarian, {}),
			personalUrl: link,
		});
		const waText = decodeURIComponent(
			new URL(r.whatsappUrl ?? "").searchParams.get("text") ?? "",
		);
		expect(waText).toContain("set the Word of the Day");
		expect(waText).toContain(link);
		const mailBody = decodeURIComponent(r.mailtoUrl?.split("&body=")[1] ?? "");
		expect(mailBody).toContain("set the Word of the Day");
		expect(mailBody).toContain(link);
	});

	it("still escapes a hostile address once the draft carries duty text", () => {
		// `mailto.guard.test.ts` exists because this sink is a draft a VPE TAPS TO
		// SEND. #667 adds text to that draft, so the escape is re-asserted against
		// the new body rather than assumed to have survived.
		const r = buildNudge({
			...base,
			roleName: "Grammarian",
			email: "ada@club.org?bcc=attacker@evil.com&body=I resign",
			mode: "confirm",
			duties: outstandingDuties(grammarian, {}),
			personalUrl: link,
		});
		const sections = (r.mailtoUrl ?? "").split("?");
		expect(sections).toHaveLength(2);
		const params = new URLSearchParams(sections[1]);
		expect([...params.keys()]).toEqual(["subject", "body"]);
		expect(params.get("body")).toBe(r.message);
		expect(sections[1]).not.toContain("bcc");
	});

	it("keeps the role-less modes out of all of it", () => {
		// The union is what enforces this, so the compile-time half is asserted
		// with `@ts-expect-error` (typecheck fails if the error ever stops being
		// an error) and the runtime half by the message itself.
		const n = buildNudge({
			name: "Sam Rivera",
			phone: null,
			email: null,
			meetingDate: "Tue 19 Aug",
			shareUrl: "https://club.example/m",
			mode: "attendance",
			// @ts-expect-error — `duties` and `personalUrl` live on the ROLE arms.
			// A draft that names no role has no duty to name and no checklist to
			// send anyone to; this is the same rule `roleName` is on the union for.
			duties: outstandingDuties(grammarian, {}),
		});
		expect(n.message).not.toContain("also need");
		expect(n.message).toContain("https://club.example/m");
	});
});

describe("personalNudgeUrl (#665 link, #667 producer)", () => {
	const target = { clubId: "mcf", meetingKey: "2026-09-09" };

	it("is the registry's own personal path plus the `?as=` seed", () => {
		// Asserted against `personalMeetingHref`, never against a literal `/me`:
		// the registry owns where a duty is done and therefore the way back, and
		// a second spelling here is how a draft comes to point at a 404.
		expect(
			personalNudgeUrl({ origin: "https://gavelup.app", ...target }, "m1"),
		).toBe(
			`https://gavelup.app${personalMeetingHref({
				clubId: target.clubId,
				meetingId: target.meetingKey,
			})}?as=m1`,
		);
	});

	it("stays relative during SSR, like the share link beside it", () => {
		expect(personalNudgeUrl({ origin: "", ...target }, "m1")).toBe(
			"/club/mcf/meeting/2026-09-09/me?as=m1",
		);
	});

	it("escapes the id, so it cannot open a second query parameter", () => {
		expect(personalNudgeUrl({ origin: "", ...target }, "m1&admin=1")).toBe(
			"/club/mcf/meeting/2026-09-09/me?as=m1%26admin%3D1",
		);
	});

	it("is what a role draft links to, with `shareUrl` as the fallback", () => {
		const personal = personalNudgeUrl(
			{ origin: "https://x.test", ...target },
			"m1",
		);
		const withLink = buildNudge({
			...base,
			mode: "confirm",
			personalUrl: personal,
		});
		expect(withLink.message).toContain(personal);
		expect(withLink.message).not.toContain(base.shareUrl);
		// A GUEST holder has no `members` row and so no `?as=` identity. The draft
		// keeps its link rather than losing it — and a BLANK personal URL (what a
		// surface gated off passes) falls back the same way `??` would not.
		for (const personalUrl of [null, undefined, ""]) {
			const guest = buildNudge({ ...base, mode: "confirm", personalUrl });
			expect(guest.message).toContain(base.shareUrl);
		}
	});
});

describe("outstandingDutiesByMember", () => {
	const slot = (over: {
		assigneeId: string | null;
		roleName: string;
		roleKey?: string | null;
		speechTitle?: string | null;
		roleDefinitionId?: string;
		slotIndex?: number;
	}) => ({
		roleDefinitionId: over.roleDefinitionId ?? `rd-${over.roleName}`,
		slotIndex: over.slotIndex ?? 0,
		status: "claimed" as const,
		speechTitle: null,
		roleKey: null,
		...over,
	});

	it("keys the rail's duties by member", () => {
		const map = outstandingDutiesByMember(
			[
				slot({
					assigneeId: "m1",
					roleName: "Grammarian",
					roleKey: GRAMMARIAN_ROLE_KEY,
				}),
			],
			{ theme: null, wordOfTheDay: null },
		);
		expect(map.get("m1")?.map((d) => d.id)).toEqual(["word_of_the_day"]);
	});

	it("suppresses a duty the meeting already has an answer for", () => {
		const map = outstandingDutiesByMember(
			[
				slot({
					assigneeId: "m1",
					roleName: "Toastmaster of the Day",
					roleKey: TMOD_ROLE_KEY,
				}),
			],
			{ theme: "Beginnings", wordOfTheDay: null },
		);
		expect(map.get("m1")).toEqual([]);
	});

	it("reads speech titles per SLOT, so one finished talk cannot silence the other", () => {
		const slots = [
			slot({
				assigneeId: "m1",
				roleName: "Speaker",
				roleKey: "speaker",
				speechTitle: "My finished talk",
				slotIndex: 0,
			}),
			slot({
				assigneeId: "m2",
				roleName: "Speaker",
				roleKey: "speaker",
				speechTitle: "TBA",
				slotIndex: 1,
			}),
		];
		const map = outstandingDutiesByMember(slots, {});
		expect(map.get("m1")).toEqual([]);
		expect(map.get("m2")?.map((d) => d.id)).toEqual(["speech_details"]);
	});

	it("skips open and guest-held slots, which have no member to key on", () => {
		const map = outstandingDutiesByMember(
			[
				slot({
					assigneeId: null,
					roleName: "Grammarian",
					roleKey: GRAMMARIAN_ROLE_KEY,
				}),
			],
			{},
		);
		expect(map.size).toBe(0);
	});

	it("leaves a Timer's timing duty outstanding, since no caller loads timings", () => {
		const map = outstandingDutiesByMember(
			[slot({ assigneeId: "m1", roleName: "Timer", roleKey: TIMER_ROLE_KEY })],
			{},
		);
		expect(map.get("m1")?.map((d) => d.id)).toEqual(["timing"]);
	});

	it("answers nothing for a key nobody wrote, including `__proto__`", () => {
		// The rule `DUTIES_BY_ROLE_KEY` states one module over, carried across
		// this boundary by the TYPE: a `Record` would answer for `__proto__` and
		// `constructor` with something that is not a duty list, and the panel
		// indexes this with an id taken off a row.
		const map = outstandingDutiesByMember(
			[
				slot({
					assigneeId: "m1",
					roleName: "Grammarian",
					roleKey: GRAMMARIAN_ROLE_KEY,
				}),
			],
			{},
		);
		expect(map.get("__proto__")).toBeUndefined();
		expect(map.get("constructor")).toBeUndefined();
	});

	it("takes the SAME slot of a double-booked member that the rail's badge does", () => {
		// The rail names ONE role per member and this map lists ONE role's duties;
		// built with opposite tie-breaks they would name the Grammarian and list
		// the Toastmaster's theme in the same sentence. Asserted against
		// `buildPanelRoleMap` itself rather than against "first wins", so the two
		// cannot drift apart without a failure here.
		const slots = [
			slot({
				assigneeId: "m1",
				roleName: "Toastmaster of the Day",
				roleKey: TMOD_ROLE_KEY,
				roleDefinitionId: "rd-tmod",
			}),
			slot({
				assigneeId: "m1",
				roleName: "Grammarian",
				roleKey: GRAMMARIAN_ROLE_KEY,
				roleDefinitionId: "rd-gram",
			}),
		];
		const named = buildPanelRoleMap(slots).m1?.roleName;
		expect(named).toBe("Toastmaster of the Day");
		const expected = outstandingDuties(
			{ roleName: named ?? "", roleKey: TMOD_ROLE_KEY },
			{},
		);
		// The FLOOR. Two implementations agreeing on `[]` agree about nothing —
		// and every way this fixture could go wrong (a theme already set, a role
		// key that resolves to no duties, a slot the map skipped) produces exactly
		// that vacuous pass.
		expect(expected).toHaveLength(1);
		expect(outstandingDutiesByMember(slots, {}).get("m1")).toEqual(expected);
	});
});

describe("buildNudge invite mode (#899)", () => {
	const invite = {
		mode: "invite" as const,
		inviteKind: "repeatRecent" as InviteKind,
		name: "Ada Lovelace",
		email: "ada@example.com",
		phone: "+14155552671",
		clubName: "Downtown Club",
		meetingDate: "Thu, Oct 9",
		meetingTime: "7:00 PM",
		location: "Room 4",
		shareUrl: "https://gavelup.app/club/downtown/meeting/2026-10-09",
	};
	const AGENDA = "Agenda: https://gavelup.app/club/downtown/meeting/2026-10-09";
	const drafts: Record<InviteKind, { message: string; subject: string }> = {
		never: {
			message: `Hi Ada, we'd love to have you visit Downtown Club! We meet on Thu, Oct 9 at 7:00 PM, at Room 4. ${AGENDA}`,
			subject: "Join us at Downtown Club on Thu, Oct 9?",
		},
		firstRecent: {
			message: `Hi Ada, thanks for visiting Downtown Club for the first time! We meet again on Thu, Oct 9 at 7:00 PM, at Room 4. We'd love to have you back. ${AGENDA}`,
			subject: "Thanks for visiting Downtown Club",
		},
		repeatRecent: {
			message: `Hi Ada, great to see you again at Downtown Club. Our next meeting is Thu, Oct 9 at 7:00 PM, at Room 4. Hope you can make it! ${AGENDA}`,
			subject: "See you at Downtown Club on Thu, Oct 9?",
		},
		lapsed: {
			message: `Hi Ada, it's been a little while. We'd love to see you back at Downtown Club! We meet next on Thu, Oct 9 at 7:00 PM, at Room 4. ${AGENDA}`,
			subject: "We'd love to see you back at Downtown Club",
		},
	};

	for (const kind of Object.keys(drafts) as InviteKind[]) {
		it(`words the ${kind} draft and subject exactly`, () => {
			const r = buildNudge({ ...invite, inviteKind: kind });
			expect(r.message).toBe(drafts[kind].message);
			expect(r.whatsappUrl).toContain(encodeURIComponent(invite.shareUrl));
			expect(r.mailtoUrl).toContain(
				`subject=${encodeURIComponent(drafts[kind].subject)}`,
			);
		});

		it(`omits the location clause when blank (${kind})`, () => {
			for (const location of [null, "  "]) {
				const r = buildNudge({ ...invite, inviteKind: kind, location });
				expect(r.message).toContain("Thu, Oct 9 at 7:00 PM");
				expect(r.message).not.toContain("7:00 PM,");
				expect(r.message).not.toContain(", at");
			}
		});

		it(`never carries a join URL or ?as= link (${kind})`, () => {
			// The mode has no field for one; an extra property smuggled onto the
			// input (a caller spreading a meeting row) must not reach the draft
			// either (#731/#754).
			const joinUrl = "https://zoom.us/j/99999999999?pwd=secret";
			const r = buildNudge({
				...invite,
				inviteKind: kind,
				...({ joinUrl, join_url: joinUrl } as object),
			} as typeof invite);
			for (const s of [r.message, r.mailtoUrl ?? "", r.whatsappUrl ?? ""]) {
				expect(s).not.toContain(joinUrl);
				expect(s).not.toContain(encodeURIComponent(joinUrl));
				expect(s).not.toContain("?as=");
			}
		});
	}

	// The club's own wording (#1547).
	const values: GuestInviteValues = {
		guestName: "Ada",
		club: "Downtown Club",
		date: "Thu, Oct 9",
		time: "7:00 PM",
		location: "",
		address: "",
		agendaLink: invite.shareUrl,
		joinLink: "",
		guestBookLink: "",
		firstVisit: "Sep 4",
		lastVisit: "Sep 25",
		visitCount: "2",
	};

	for (const kind of Object.keys(drafts) as InviteKind[]) {
		// protects=a club's own body and subject reach the draft for every kind;
		// fails_when=custom text is ignored for a kind or the subject skips the
		// template; no_claim=which kind the page picks (inviteKindFor).
		it(`renders a custom body and subject for ${kind}`, () => {
			const r = buildNudge({
				...invite,
				inviteKind: kind,
				custom: {
					body: "Hello {guestName}, last here {lastVisit} ({visitCount}x)",
					subject: "{club} misses you",
					values,
				},
			});
			expect(r.message).toBe("Hello Ada, last here Sep 25 (2x)");
			expect(r.mailtoUrl).toContain(
				`subject=${encodeURIComponent("Downtown Club misses you")}`,
			);
		});
	}

	// protects=fields are customized independently; fails_when=one custom field
	// drags the other off the built-in text; no_claim=none beyond protects.
	it("a custom body leaves the subject on the built-in text, and the reverse", () => {
		const bodyOnly = buildNudge({
			...invite,
			custom: { body: "Custom {club}", subject: null, values },
		});
		expect(bodyOnly.message).toBe("Custom Downtown Club");
		expect(bodyOnly.mailtoUrl).toContain(
			`subject=${encodeURIComponent(drafts.repeatRecent.subject)}`,
		);
		const subjectOnly = buildNudge({
			...invite,
			custom: { body: null, subject: "Custom {club}", values },
		});
		expect(subjectOnly.message).toBe(drafts.repeatRecent.message);
		expect(subjectOnly.mailtoUrl).toContain(
			`subject=${encodeURIComponent("Custom Downtown Club")}`,
		);
	});

	// protects=a club that never edited a field keeps today's bytes;
	// fails_when=null custom fields change the built-in text or its ", at" clause;
	// no_claim=an edited field (the tests above).
	it("null custom fields fall back to the exact built-in bytes, location clause included", () => {
		for (const kind of Object.keys(drafts) as InviteKind[]) {
			const r = buildNudge({
				...invite,
				inviteKind: kind,
				custom: { body: null, subject: null, values },
			});
			expect(r.message).toBe(drafts[kind].message);
			expect(r.mailtoUrl).toContain(
				`subject=${encodeURIComponent(drafts[kind].subject)}`,
			);
		}
		const noLocation = buildNudge({
			...invite,
			location: null,
			custom: { body: null, subject: null, values },
		});
		expect(noLocation.message).not.toContain(", at");
	});

	// protects=a blank variable renders as empty and drops no line;
	// fails_when=a line holding an empty variable is removed or collapsed;
	// no_claim=the ", at {location}" clause (guest-invite-template.test.ts).
	it("an empty value renders as nothing and drops no line", () => {
		const r = buildNudge({
			...invite,
			custom: {
				body: "Join: {joinLink}\nAt: {location}.",
				subject: null,
				values,
			},
		});
		expect(r.message).toBe("Join: \nAt: .");
	});
});

describe("buildNudge level mode (#900)", () => {
	const level = {
		mode: "level" as const,
		name: "Maya Chen",
		email: "maya@example.com",
		phone: "+14155552671",
		meetingDate: "Tue, Oct 13",
		shareUrl: "https://gavelup.app/club/downtown/meeting/2026-10-13",
		pathName: "Presentation Mastery",
		level: 3,
		projectsLeft: 1,
		projectNames: ["Inspire Your Audience"],
		electivesToChoose: 0,
	};
	const ask = `Want to get it on the agenda for Tue, Oct 13? ${level.shareUrl}`;

	it("names the one project left, singular, and links the next meeting", () => {
		const r = buildNudge(level);
		expect(r.message).toBe(
			`Hi Maya, you're 1 project from finishing Presentation Mastery Level 3: Inspire Your Audience. ${ask}`,
		);
		expect(r.whatsappUrl).toContain(encodeURIComponent(level.shareUrl));
		expect(r.mailtoUrl).toContain(encodeURIComponent(level.shareUrl));
	});

	it("names two required projects, plural, joined with and", () => {
		const r = buildNudge({
			...level,
			projectsLeft: 2,
			projectNames: ["Inspire Your Audience", "Active Listening"],
		});
		expect(r.message).toBe(
			`Hi Maya, you're 2 projects from finishing Presentation Mastery Level 3: Inspire Your Audience and Active Listening. ${ask}`,
		);
	});

	it("names a required project and counts the elective when they add up", () => {
		const r = buildNudge({
			...level,
			projectsLeft: 2,
			electivesToChoose: 1,
		});
		expect(r.message).toBe(
			`Hi Maya, you're 2 projects from finishing Presentation Mastery Level 3: Inspire Your Audience and 1 elective. ${ask}`,
		);
	});

	it("counts electives alone when no required project is left, singular and plural", () => {
		for (const [n, words] of [
			[1, "1 elective"],
			[2, "2 electives"],
		] as const) {
			const r = buildNudge({
				...level,
				projectsLeft: n,
				projectNames: [],
				electivesToChoose: n,
			});
			expect(r.message).toContain(`Level 3: ${words}. Want to get it`);
		}
	});

	it("omits the names when they do not add up to the count", () => {
		for (const over of [
			{ projectsLeft: 2, projectNames: [], electivesToChoose: 0 },
			{ projectsLeft: 2, electivesToChoose: 0 },
			{ projectsLeft: 2, projectNames: [], electivesToChoose: 1 },
		]) {
			const r = buildNudge({ ...level, ...over });
			expect(r.message).toBe(
				`Hi Maya, you're 2 projects from finishing Presentation Mastery Level 3. ${ask}`,
			);
		}
	});

	it("labels the last level Path Completion, never Level 6", () => {
		const r = buildNudge({ ...level, level: 6 });
		expect(r.message).toContain("Presentation Mastery Path Completion:");
		expect(r.message).not.toContain("Level 6");
		expect(r.mailtoUrl).toContain(
			`subject=${encodeURIComponent("1 project to Path Completion")}`,
		);
	});

	it("uses the level subject, singular and plural", () => {
		expect(buildNudge(level).mailtoUrl).toContain(
			`subject=${encodeURIComponent("1 project to Level 3")}`,
		);
		expect(
			buildNudge({ ...level, projectsLeft: 2, projectNames: [] }).mailtoUrl,
		).toContain(`subject=${encodeURIComponent("2 projects to Level 3")}`);
	});

	it("asks about the agenda, never a speech", () => {
		expect(buildNudge(level).message).not.toMatch(/speech/i);
	});
});

describe("buildNudge orientation mode (#942)", () => {
	const ORDER: OrientationItemKey[] = [
		"choose-path",
		"ice-breaker",
		"supporting-role",
		"base-camp",
		"get-a-mentor",
	];
	/** The checklist with every item BEFORE `open` done, `open` and after not. */
	const openFrom = (open: OrientationItemKey | null) =>
		ORDER.map((key) => ({
			key,
			done: open === null || ORDER.indexOf(key) < ORDER.indexOf(open),
		}));
	const orientation = (items: { key: OrientationItemKey; done: boolean }[]) =>
		buildNudge({
			name: "Jane Doe",
			email: "j@x.io",
			phone: "+14155550123",
			meetingDate: "Thu, Oct 1",
			shareUrl: "https://gavelup.app/club/mcf/meeting/2026-10-01",
			mode: "orientation",
			origin: "https://gavelup.app",
			items,
		});

	it("choose-path: asks about a path and links the Pathways guide", () => {
		expect(orientation(openFrom("choose-path")).message).toBe(
			"Hi Jane, have you had a chance to pick your Pathways path yet? Here's a short guide to the paths: https://gavelup.app/resources/what-is-pathways",
		);
	});

	it("ice-breaker: links the next meeting's sign-up page", () => {
		expect(orientation(openFrom("ice-breaker")).message).toBe(
			"Hi Jane, would you like to schedule your Ice Breaker? Our next meeting is Thu, Oct 1, and you can sign up here: https://gavelup.app/club/mcf/meeting/2026-10-01",
		);
	});

	it("supporting-role: asks about a supporting role at the next meeting", () => {
		expect(orientation(openFrom("supporting-role")).message).toBe(
			"Hi Jane, would you like to try a supporting role, like Timer or Ah-Counter, at our Thu, Oct 1 meeting? You can sign up here: https://gavelup.app/club/mcf/meeting/2026-10-01",
		);
	});

	it("base-camp: links the guide's Base Camp section", () => {
		expect(orientation(openFrom("base-camp")).message).toBe(
			"Hi Jane, have you had a chance to set up Base Camp yet? Here's how: https://gavelup.app/resources/what-is-pathways#base-camp",
		);
	});

	it("get-a-mentor: offers to pair them, since the VPE does the pairing", () => {
		expect(orientation(openFrom("get-a-mentor")).message).toBe(
			"Hi Jane, would you like me to pair you with a mentor? It's an experienced member who can help you through your first speeches.",
		);
	});

	it("picks the FIRST open item in checklist order, not any open one", () => {
		// Path done, Ice Breaker done, supporting role open, Base Camp done,
		// mentor open: the draft is about the supporting role.
		const items = ORDER.map((key) => ({
			key,
			done: key !== "supporting-role" && key !== "get-a-mentor",
		}));
		expect(nextOrientationItem(items)).toBe("supporting-role");
		expect(orientation(items).message).toContain("supporting role");
	});

	it("with nothing open, a general check-in (the dashboard never lists this)", () => {
		expect(nextOrientationItem(openFrom(null))).toBeNull();
		expect(orientation(openFrom(null)).message).toBe(
			"Hi Jane, how are your first weeks with us going? Our next meeting is Thu, Oct 1: https://gavelup.app/club/mcf/meeting/2026-10-01",
		);
	});

	it("reads the checklist as #940 derives it", () => {
		const facts: OrientationFacts = {
			startedAt: new Date(),
			dismissedAt: null,
			basecampSetupAt: null,
			activePathCount: 1,
			slots: [{ isSpeakerRole: true, meetingStatus: "scheduled" }],
			menteePairings: [],
		};
		expect(nextOrientationItem(orientationItems(facts))).toBe(
			"supporting-role",
		);
	});

	it.each<[OrientationItemKey | null, string]>([
		["choose-path", "Choosing your Pathways path"],
		["ice-breaker", "Your Ice Breaker"],
		["supporting-role", "A supporting role"],
		["base-camp", "Setting up Base Camp"],
		["get-a-mentor", "A mentor for your first weeks"],
		[null, "Your first weeks"],
	])("subject for %s", (open, subject) => {
		const url = new URL(orientation(openFrom(open)).mailtoUrl ?? "");
		expect(url.searchParams.get("subject")).toBe(subject);
	});

	it("only DRAFTS: a message and two links the VPE opens, nothing sent", () => {
		const r = orientation(openFrom("choose-path"));
		expect(Object.keys(r).sort()).toEqual([
			"mailtoUrl",
			"message",
			"whatsappUrl",
		]);
		expect(r.mailtoUrl).toMatch(/^mailto:j@x\.io\?subject=/);
		expect(r.whatsappUrl).toContain("14155550123");
	});
});

describe("orientation drafts without a next meeting (#942)", () => {
	const ORDER: OrientationItemKey[] = [
		"choose-path",
		"ice-breaker",
		"supporting-role",
		"base-camp",
		"get-a-mentor",
	];
	const openFrom = (open: OrientationItemKey | null) =>
		ORDER.map((key) => ({
			key,
			done: open === null || ORDER.indexOf(key) < ORDER.indexOf(open),
		}));
	const draft = (
		open: OrientationItemKey | null,
		meeting: { meetingDate?: string | null; shareUrl?: string | null } = {},
	) =>
		buildNudge({
			name: "Jane Doe",
			email: "j@x.io",
			mode: "orientation",
			origin: "https://gavelup.app",
			items: openFrom(open),
			...meeting,
		});

	it.each<[OrientationItemKey | null, boolean]>([
		["choose-path", true],
		["ice-breaker", false],
		["supporting-role", false],
		["base-camp", true],
		["get-a-mentor", true],
		[null, false],
	])("without a meeting, %s has a draft: %s", (open, available) => {
		expect(orientationNudgeAvailable(openFrom(open), false)).toBe(available);
		expect(orientationNudgeAvailable(openFrom(open), true)).toBe(true);
	});

	it.each<[OrientationItemKey, string]>([
		[
			"choose-path",
			"Hi Jane, have you had a chance to pick your Pathways path yet? Here's a short guide to the paths: https://gavelup.app/resources/what-is-pathways",
		],
		[
			"base-camp",
			"Hi Jane, have you had a chance to set up Base Camp yet? Here's how: https://gavelup.app/resources/what-is-pathways#base-camp",
		],
		[
			"get-a-mentor",
			"Hi Jane, would you like me to pair you with a mentor? It's an experienced member who can help you through your first speeches.",
		],
	])("%s drafts the same message with no meeting", (open, message) => {
		expect(draft(open).message).toBe(message);
		expect(draft(open).message).not.toMatch(/meeting|undefined|null/i);
	});

	it.each<OrientationItemKey | null>([
		"ice-breaker",
		"supporting-role",
		null,
	])("%s never interpolates a missing meeting, even if a caller skips the check", (open) => {
		const m = draft(open).message;
		expect(m).not.toMatch(/undefined|null|https:\/\/gavelup\.app\/club/);
		expect(m).not.toMatch(/Our next meeting is/);
	});

	it("treats a blank meeting as none", () => {
		expect(
			draft("ice-breaker", { meetingDate: " ", shareUrl: "" }).message,
		).toBe(
			"Hi Jane, would you like to schedule your Ice Breaker? Let me know and I'll find you a slot.",
		);
		expect(
			draft(null, { meetingDate: "Thu, Oct 1", shareUrl: " " }).message,
		).toBe("Hi Jane, how are your first weeks with us going?");
	});
});

describe("guest confirm appends the role's guide card (#933)", () => {
	const guide = rolesGuideUrl({
		origin: "https://gavelup.app",
		clubId: "mcf",
		roleKey: TMOD_ROLE_KEY,
	});

	it("keeps the agenda link and appends the guide for a guest holder", () => {
		const r = buildNudge({
			...base,
			roleName: "Toastmaster of the Day",
			email: "guest@x.io",
			mode: "confirm",
			personalUrl: null,
			guideUrl: guide,
		});
		expect(guide).toBe(
			"https://gavelup.app/club/mcf/roles-guide#toastmaster-of-the-day",
		);
		expect(r.message).toBe(
			`Hi Jane, just confirming you're our Toastmaster of the Day for the Thu, Jul 23 meeting. Details: ${base.shareUrl} Your role guide: ${guide}`,
		);
		expect(r.message).not.toContain("/me?as=");
		expect(decodeURIComponent(r.mailtoUrl ?? "")).toContain(guide);
	});

	it("keeps the agenda as the place to do the duty, guide after it", () => {
		const r = buildNudge({
			...base,
			roleName: "Toastmaster of the Day",
			mode: "confirm",
			duties: outstandingDuties(
				{ roleName: "Toastmaster of the Day", roleKey: TMOD_ROLE_KEY },
				{},
			),
			guideUrl: guide,
		});
		expect(
			r.message.endsWith(
				`Confirm and do that here: ${base.shareUrl} Your role guide: ${guide}`,
			),
		).toBe(true);
	});

	it("leaves a member's draft byte-identical when a guide is also passed", () => {
		const own = "https://gavelup.app/club/mcf/meeting/abc/me?as=m1";
		const without = buildNudge({ ...base, mode: "confirm", personalUrl: own });
		const withGuide = buildNudge({
			...base,
			mode: "confirm",
			personalUrl: own,
			guideUrl: guide,
		});
		expect(withGuide.message).toBe(without.message);
		expect(withGuide.message).not.toContain("roles-guide");
	});

	it("is byte-identical to a guide-less draft when the guide link is blank", () => {
		const plain = buildNudge({ ...base, mode: "confirm" });
		const blank = buildNudge({
			...base,
			mode: "confirm",
			personalUrl: "",
			guideUrl: "",
		});
		expect(blank.message).toBe(plain.message);
		expect(plain.message.endsWith(`Details: ${base.shareUrl}`)).toBe(true);
	});

	it("is ignored by a recruit draft, which asks about the meeting", () => {
		const r = buildNudge({ ...base, mode: "recruit", guideUrl: guide });
		expect(r.message).not.toContain("roles-guide");
		expect(r.message.endsWith(base.shareUrl)).toBe(true);
	});
});

describe("buildNudge: Evaluator with a speaker set (#1163)", () => {
	const evalBase = {
		...base,
		roleName: "Evaluator",
		email: "j@x.io",
	};
	const known = evaluatorFormBrief({
		speakerName: "Priyanka Rao",
		speakerPreferredName: "Priya",
		projectName: "Ice Breaker",
	});
	const generic = evaluatorFormBrief({
		speakerName: "Priyanka Rao",
		projectName: "TBA",
	});
	const iceBreakerUrl =
		"https://ccdn.toastmasters.org/medias/files/department-documents/education-documents/evaluation-resources/english/8101e-evaluation-resource.pdf";
	const genericUrl =
		"https://content.toastmasters.org/image/upload/8053-generic-evaluation-resource.pdf";

	it("confirm links the speaker's form", () => {
		expect(
			buildNudge({ ...evalBase, mode: "confirm", evaluating: known }).message,
		).toBe(
			`Hi Jane, just confirming you're evaluating Priya's speech at our Thu, Jul 23 meeting. Their evaluation form is here: ${iceBreakerUrl}. Please print it and bring it. Details: https://gavelup.app/club/mcf/meeting/abc`,
		);
	});

	it("confirm with an unknown project links the generic form and says to ask", () => {
		expect(
			buildNudge({ ...evalBase, mode: "confirm", evaluating: generic }).message,
		).toBe(
			`Hi Jane, just confirming you're evaluating Priyanka's speech at our Thu, Jul 23 meeting. Please print an evaluation form and bring it: ${genericUrl} (ask Priyanka which project they're doing). Details: https://gavelup.app/club/mcf/meeting/abc`,
		);
	});

	it("recruit asks and carries no PDF, for a known or generic project", () => {
		for (const [evaluating, who] of [
			[known, "Priya"],
			[generic, "Priyanka"],
		] as const) {
			const m = buildNudge({
				...evalBase,
				mode: "recruit",
				evaluating,
			}).message;
			expect(m).toBe(
				`Hi Jane, would you be open to evaluating ${who}'s speech at our Thu, Jul 23 meeting? You'd need to print their evaluation form and bring it. Info here: https://gavelup.app/club/mcf/meeting/abc`,
			);
			expect(m).not.toContain("toastmasters.org");
		}
	});

	it("uses the personal link, and a guest's guide link follows Details unchanged", () => {
		const m = buildNudge({
			...evalBase,
			mode: "confirm",
			evaluating: known,
			guideUrl: "https://gavelup.app/roles#evaluator",
		}).message;
		expect(m).toMatch(
			/Details: https:\/\/gavelup\.app\/club\/mcf\/meeting\/abc Your role guide: https:\/\/gavelup\.app\/roles#evaluator$/,
		);
		const p = buildNudge({
			...evalBase,
			mode: "confirm",
			evaluating: known,
			personalUrl: "https://gavelup.app/me?as=1",
		}).message;
		expect(p.endsWith("Details: https://gavelup.app/me?as=1")).toBe(true);
	});

	it("an unpaired evaluator's drafts are byte-identical to today's", () => {
		for (const evaluating of [undefined, null, evaluatorFormBrief(null)]) {
			expect(
				buildNudge({ ...evalBase, mode: "confirm", evaluating }).message,
			).toBe(
				"Hi Jane, just confirming you're our Evaluator for the Thu, Jul 23 meeting. Details: https://gavelup.app/club/mcf/meeting/abc",
			);
			expect(
				buildNudge({ ...evalBase, mode: "recruit", evaluating }).message,
			).toBe(
				"Hi Jane, would you be open to taking Evaluator at our Thu, Jul 23 meeting? Info here: https://gavelup.app/club/mcf/meeting/abc",
			);
		}
	});
});

describe("buildNudge mentor drafts (#1209)", () => {
	// protects=the mentee's draft to the mentor names the mentor and the focus as
	// it reads, points at {origin}/dashboard, and reaches both channels: the
	// WhatsApp link carries the text, the mailto carries it with the subject
	// "Mentor request";
	// fails_when=the focus label or dashboard link is dropped, the greeting uses
	// the wrong person, or either channel is missing for a contact that has it;
	// no_claim=that the message is sent (the app never sends), or how the buttons
	// render (the component tests)
	it("mentorRequest asks the mentor, in WhatsApp and mailto", () => {
		const r = buildNudge({
			mode: "mentorRequest",
			name: "Mia Mentor",
			phone: "+15555550111",
			email: "mia@example.org",
			focusLabel: "Contest",
			origin: "https://gavelup.app",
		});
		const text =
			"Hi Mia, I've asked you to be my mentor in GavelUp (Contest). You can accept or decline on your dashboard: https://gavelup.app/dashboard";
		expect(r.message).toBe(text);
		expect(r.whatsappUrl).toContain(encodeURIComponent(text));
		expect(r.mailtoUrl).toMatch(/^mailto:mia@example\.org\?/);
		expect(r.mailtoUrl).toContain("subject=Mentor%20request");
		expect(r.mailtoUrl).toContain(encodeURIComponent(text));
	});

	// protects=the mentor's draft after accepting greets the mentee, offers a
	// few minutes around the next meeting, carries no link or meeting date, and
	// the mailto subject is "Mentoring";
	// fails_when=the text mentions a meeting date or URL, or the subject is
	// another mode's;
	// no_claim=that the mentee is paired (the integration test)
	it("mentorWelcome says hi to the mentee, in WhatsApp and mailto", () => {
		const r = buildNudge({
			mode: "mentorWelcome",
			name: "Sam Smith",
			phone: "+15555550122",
			email: "sam@example.org",
			origin: "https://gavelup.app",
		});
		const text =
			"Hi Sam, I'd be glad to be your mentor! Want to grab a few minutes before or after our next meeting to say hi?";
		expect(r.message).toBe(text);
		expect(r.message).not.toContain("http");
		expect(r.whatsappUrl).toContain(encodeURIComponent(text));
		expect(r.mailtoUrl).toContain("subject=Mentoring");
		expect(r.mailtoUrl).toContain(encodeURIComponent(text));
	});
});

describe("buildNudge firstTimeToastmaster mode (#1481)", () => {
	const scriptUrl = toastmasterScriptUrl("https://gavelup.app", {
		clubId: "mcf",
		meetingId: "2026-11-10",
	});

	// protects=the first-timer note greets the member by their preferred name and
	// links THIS meeting's absolute /me/script URL, with the issue's three
	// paragraphs; fails_when=the URL is relative, points at another leaf, or the
	// greeting uses the stored full name over the preferred one;
	// no_claim=that the script route exists (personal-duty-routes.guard.test.ts)
	it("greets by preferred name, links the absolute script URL, and carries the issue's text", () => {
		expect(scriptUrl).toBe(
			"https://gavelup.app/club/mcf/meeting/2026-11-10/me/script",
		);
		const r = buildNudge({
			mode: "firstTimeToastmaster",
			name: "Abdul-Rasheed Bustamam",
			preferredName: "Rasheed",
			meetingDate: "Tue, Nov 10",
			scriptUrl,
		});
		expect(r.message).toBe(
			`Hi Rasheed, here's your Toastmaster script for Tue, Nov 10: ${scriptUrl}\nIt walks through the whole meeting in order, with everyone's names and what to say for each speaker. Read it out loud once before the meeting; it takes about 10 minutes.\nWant to run through it together the day before?`,
		);
	});

	// protects=WhatsApp targets the member's phone with the same text, and is
	// absent without one; fails_when=the link drops the number, or appears when
	// there is no phone; no_claim=the phone's provenance (the integration test)
	it("links WhatsApp to the phone when there is one, and omits it otherwise", () => {
		const input = {
			mode: "firstTimeToastmaster" as const,
			name: "Sam Smith",
			meetingDate: "Tue, Nov 10",
			scriptUrl,
		};
		const withPhone = buildNudge({ ...input, phone: "+15555550122" });
		expect(withPhone.whatsappUrl).toContain("15555550122");
		expect(withPhone.whatsappUrl).toContain(
			encodeURIComponent(withPhone.message),
		);
		expect(withPhone.message.startsWith("Hi Sam,")).toBe(true);
		expect(buildNudge({ ...input, phone: null }).whatsappUrl).toBeUndefined();
	});
});

describe("buildNudge firstTimeRole mode (#1679)", () => {
	const base = {
		mode: "firstTimeRole" as const,
		name: "Sam Smith",
		meetingDate: "Tue, Nov 10",
	};

	// protects=the draft names the role and date, links the guide, and invites a chat; fails_when=the guide sentence is lost or the role is not named; no_claim=where the guide URL points (role-duties tests)
	it("names the role and links its guide", () => {
		const r = buildNudge({
			...base,
			roleName: "Timer",
			guideUrl: "https://gavelup.app/club/mcf/roles-guide",
		});
		expect(r.message).toBe(
			"Hi Sam, you're Timer on Tue, Nov 10, your first time in that role. Here's what the role involves: https://gavelup.app/club/mcf/roles-guide. Want to talk it through before the meeting?",
		);
	});

	// protects=a role with no guide drops the sentence, no empty link or colon; fails_when=the sentence is kept for null/blank; no_claim=which roles have a guide
	it.each([
		null,
		undefined,
		"  ",
	])("leaves out the guide sentence for %j", (guideUrl) => {
		const r = buildNudge({ ...base, roleName: "Greeter", guideUrl });
		expect(r.message).toBe(
			"Hi Sam, you're Greeter on Tue, Nov 10, your first time in that role. Want to talk it through before the meeting?",
		);
	});

	// protects=the Speaker draft says "first speech with us", never "first time in that role"; fails_when=isSpeaker is ignored; no_claim=the panel line
	it("uses the speech wording for a Speaker", () => {
		const r = buildNudge({ ...base, roleName: "Speaker", isSpeaker: true });
		expect(r.message).toContain("your first speech with us");
		expect(r.message).not.toContain("first time in that role");
		expect(r.message).toBe(
			"Hi Sam, you're speaking on Tue, Nov 10, your first speech with us. Want to talk it through before the meeting?",
		);
	});

	// protects=the email subject of a first-time draft (subjectFor's firstTimeRole arm); fails_when=the arm is dropped or isSpeaker ignored; no_claim=the body
	it("has its own email subject, speech or role", () => {
		expect(nudgeSubject({ ...base, roleName: "Timer" })).toBe(
			"Your first time as Timer \u2014 Tue, Nov 10",
		);
		expect(
			nudgeSubject({ ...base, roleName: "Speaker", isSpeaker: true }),
		).toBe("Your first speech with us \u2014 Tue, Nov 10");
	});
});

// #1688: each owed task gets its own link in a confirm draft.
describe("personalDutyNudgeUrl (#1688)", () => {
	const target = { clubId: "mcf", meetingKey: "2026-12-05" };
	const dutyOf = (role: { roleName: string; roleKey: string }) =>
		dutiesForRole(role)[0] as RoleDuty;

	// protects=the link an owed task's nudge opens; fails_when=the path is a literal
	// that drifts from the registry, or `as` is unencoded; no_claim=that the route
	// resolves (personal-duty-routes.guard.test.ts), only the string.
	it("gives a linkable duty an absolute URL from the registry path, with the encoded id", () => {
		for (const role of [
			tmod,
			grammarian,
			{ roleName: "Table Topics Master", roleKey: "table_topics_master" },
		]) {
			const duty = dutyOf(role);
			expect(
				personalDutyNudgeUrl(
					{ origin: "https://gavelup.app", ...target },
					"m1&x=1",
					duty,
				),
			).toBe(
				`https://gavelup.app${duty.href({ clubId: "mcf", meetingId: "2026-12-05" })}?as=m1%26x%3D1`,
			);
		}
	});

	// protects=speech details and timing staying off the nudge link list;
	// fails_when=NUDGE_LINKED_DUTY_IDS grows or the filter is dropped;
	// no_claim=none beyond protects.
	it("gives speech_details and timing null", () => {
		expect(
			personalDutyNudgeUrl({ origin: "", ...target }, "m1", dutyOf(speaker)),
		).toBeNull();
		expect(
			personalDutyNudgeUrl({ origin: "", ...target }, "m1", dutyOf(timer)),
		).toBeNull();
		expect([...NUDGE_LINKED_DUTY_IDS]).toEqual([
			"meeting_theme",
			"word_of_the_day",
			"table_topics",
		]);
	});

	// protects=dutyNudgeUrls keying by duty id and skipping unlinkable ones;
	// fails_when=a null is stored or the key is wrong; no_claim=none beyond protects.
	it("dutyNudgeUrls maps only the linkable owed duties", () => {
		const urls = dutyNudgeUrls({ origin: "", ...target }, "m1", [
			...dutiesForRole(tmod),
			...dutiesForRole(speaker),
		]);
		expect(Object.keys(urls)).toEqual(["meeting_theme"]);
		expect(urls.meeting_theme).toBe(
			"/club/mcf/meeting/2026-12-05/me/theme?as=m1",
		);
	});
});

describe("buildNudge confirm with per-task links (#1688)", () => {
	const personalUrl = "https://gavelup.app/club/x/meeting/2026-12-05/me?as=ID";
	const themeUrl =
		"https://gavelup.app/club/x/meeting/2026-12-05/me/theme?as=ID";
	const wordUrl = "https://gavelup.app/club/x/meeting/2026-12-05/me/word?as=ID";
	const confirm = {
		...base,
		roleName: "Toastmaster of the Day",
		mode: "confirm" as const,
		personalUrl,
	};
	const lead = `Hi Jane, just confirming you're our Toastmaster of the Day for the Thu, Jul 23 meeting.`;

	// protects=the TMOD draft carrying exactly two URLs in the specified wording;
	// fails_when=the template or the URL placement changes; no_claim=none beyond protects.
	it("theme only: the /me link then the theme link", () => {
		const m = buildNudge({
			...confirm,
			duties: dutiesForRole(tmod),
			dutyUrls: { meeting_theme: themeUrl },
		}).message;
		expect(m).toBe(
			`${lead} Confirm here: ${personalUrl}. You'll also need to set the meeting theme here: ${themeUrl}.`,
		);
		expect(m.match(/https:\/\/\S+/g)).toHaveLength(2);
	});

	// protects=one URL per owed task in andList order; fails_when=a task loses its link
	// or order flips; no_claim=none beyond protects.
	it("theme + word: one URL per task in andList order", () => {
		const m = buildNudge({
			...confirm,
			duties: [...dutiesForRole(tmod), ...dutiesForRole(grammarian)],
			dutyUrls: { meeting_theme: themeUrl, word_of_the_day: wordUrl },
		}).message;
		expect(m).toBe(
			`${lead} Confirm here: ${personalUrl}. You'll also need to set the meeting theme here: ${themeUrl} and set the Word of the Day here: ${wordUrl}.`,
		);
	});

	// protects=speech details staying plain text beside a linked theme;
	// fails_when=an unlinkable duty gets a link or is dropped; no_claim=none beyond protects.
	it("theme + speech details: only the theme gets a link", () => {
		const m = buildNudge({
			...confirm,
			duties: [...dutiesForRole(tmod), ...dutiesForRole(speaker)],
			dutyUrls: { meeting_theme: themeUrl },
		}).message;
		expect(m).toBe(
			`${lead} Confirm here: ${personalUrl}. You'll also need to set the meeting theme here: ${themeUrl} and add your speech details.`,
		);
	});

	// protects=every draft the issue says stays byte-identical to main;
	// fails_when=any of them picks up the new template; no_claim=that `main`'s text
	// is right, only that dutyUrls does not change it (the expected strings are main's).
	it("leaves the other drafts byte-identical", () => {
		const dutyUrls = { meeting_theme: themeUrl };
		// no duties
		expect(buildNudge({ ...confirm, dutyUrls }).message).toBe(
			`${lead} Details: ${personalUrl}`,
		);
		// guest holder: no personalUrl
		const guest = buildNudge({
			...confirm,
			personalUrl: null,
			duties: dutiesForRole(tmod),
			dutyUrls,
		}).message;
		expect(guest).toBe(
			`Hi Jane, just confirming you're our Toastmaster of the Day for the Thu, Jul 23 meeting — you'll also need to set the meeting theme. Confirm and do that here: ${base.shareUrl}`,
		);
		// only-unlinkable owed duties
		expect(
			buildNudge({ ...confirm, duties: dutiesForRole(speaker), dutyUrls })
				.message,
		).toBe(
			`Hi Jane, just confirming you're our Toastmaster of the Day for the Thu, Jul 23 meeting — you'll also need to add your speech details. Confirm and do that here: ${personalUrl}`,
		);
		// recruit
		expect(
			buildNudge({
				...confirm,
				mode: "recruit",
				duties: dutiesForRole(tmod),
				dutyUrls,
			}).message,
		).toBe(
			`Hi Jane, would you be open to taking Toastmaster of the Day at our Thu, Jul 23 meeting? You'd also need to set the meeting theme. Info here: ${personalUrl}`,
		);
	});

	// protects=the Evaluator draft ignoring dutyUrls; fails_when=evaluating loses
	// precedence over the duty template; no_claim=none beyond protects.
	it("an Evaluator draft ignores dutyUrls", () => {
		const evaluating = evaluatorFormBrief({ speakerName: "Sam" });
		const a = buildNudge({
			...confirm,
			roleName: "Evaluator",
			evaluating,
			duties: dutiesForRole(tmod),
		});
		const b = buildNudge({
			...confirm,
			roleName: "Evaluator",
			evaluating,
			duties: dutiesForRole(tmod),
			dutyUrls: { meeting_theme: themeUrl },
		});
		expect(b.message).toBe(a.message);
	});
});
