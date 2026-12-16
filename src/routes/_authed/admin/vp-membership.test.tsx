// @vitest-environment jsdom
//
// Component tests for the guest pipeline card's CONTACT LINE (the WhatsApp
// phone-links change). The card used to join phone and email into one string;
// they are separate elements now, which means the "·" between them is an
// element with a gate of its own — and that gate is the only piece of real
// conditional logic the change introduced.
//
// It exists because nothing else can see that gate. The `no-tel-links` source
// guard pins the substrings `phone={guest.phone}` / `name={guest.name}` and is
// structurally blind to the separator, the `hasPhone || hasEmail` outer gate,
// the `mailto:` anchor, and where `truncate` sits. The server suite stops at
// the payload. So the four states below — both present, phone blank, email
// absent, neither — are covered here or nowhere.
//
// The gate deliberately tests the TRIMMED value, because `WhatsAppPhoneLink`
// trims before deciding to render nothing. A gate on the raw column would leave
// a "·" dangling in front of the email for a whitespace-only phone; the second
// test is what holds that.
//
// Pattern follows vpe-dashboard.test.tsx / club-settings.test.tsx: mock the
// server-fn modules (they reach `#/db` → `pg`, which must not load under
// jsdom), stub `Route.useLoaderData`, and render `Route.options.component`
// directly rather than running the real loader.
import {
	cleanup,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	CONVERT_DEMOTED_MESSAGE,
	CONVERT_REACTIVATED_MESSAGE,
	type ConvertNotice,
} from "#/lib/guest-convert";
import type { GuestInviteTemplates } from "#/lib/guest-invite-template";
import type { BroughtCount } from "#/lib/guest-profile";
import { ROSTER_CONFLICT_COPY } from "#/lib/roster-conflict-copy";
import { getGuestInviteTemplates } from "#/server/guest-invite-template";
import {
	convertGuestToMember,
	deleteGuest,
	getGuestInviteContext,
	getGuestPipeline,
	getLinkCandidates,
	getOtherAdminClubs,
	linkGuestToMember,
	type NextMeetingSummary,
	type PipelineGuestRow,
	recordGuestInvite,
	setGuestStage,
	undoGuestConversion,
	unlinkGuestFromMember,
} from "#/server/guest-pipeline";
import type { GuestProfileRow } from "#/server/guests";
import { renderUnderMemoryRouter } from "#/test/router-harness";

vi.mock("#/server/guest-pipeline", () => ({
	convertGuestToMember: vi.fn(),
	deleteGuest: vi.fn(),
	getGuestInviteContext: vi.fn(),
	getGuestPipeline: vi.fn(),
	getOtherAdminClubs: vi.fn(),
	getLinkCandidates: vi.fn(),
	linkGuestToMember: vi.fn(),
	recordGuestInvite: vi.fn(),
	setGuestStage: vi.fn(),
	undoGuestConversion: vi.fn(),
	unlinkGuestFromMember: vi.fn(),
	updateGuest: vi.fn(),
}));
vi.mock("#/server/guest-invite-template", () => ({
	getGuestInviteTemplates: vi.fn(),
}));
vi.mock("#/server/clubs", () => ({
	getClubByIdentifier: vi.fn(),
}));
vi.mock("#/server/guests", () => ({
	getGuestProfile: vi.fn().mockResolvedValue(null),
	getGuestProfiles: vi.fn().mockResolvedValue({ rows: [], brought: [] }),
	updateGuestProfile: vi.fn(),
}));
vi.mock("sonner", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

import { Route } from "./vp-membership";

afterEach(() => {
	cleanup();
	// `restoreAllMocks` does not touch the `vi.fn()`s the module mocks above
	// hand out, so their call history would leak from one test into the next.
	vi.clearAllMocks();
	vi.restoreAllMocks();
});

/** `firstVisitAt: null` on purpose — a first-visit date puts its OWN " · " in
 *  the line below the contact line, and these tests query for "·" by text. */
function guestRow(over: Partial<PipelineGuestRow> = {}): PipelineGuestRow {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		name: "Ada Guest",
		preferredName: null,
		email: "ada@example.com",
		// The DISPLAY value (server-coalesced to E.164) — what the card links to.
		phone: "+14155552671",
		// The stored column verbatim — what the edit dialog prefills. Deliberately
		// a DIFFERENT string: both fields hold plausible numbers, so a dialog bound
		// to `phone` by mistake would still show one, and identical fixtures would
		// make the binding untestable.
		phoneRaw: "415-555-2671 x12",
		contactRefusal: null,
		stage: "prospect",
		convertedMembershipId: null,
		linkReversible: false,
		conversionUndoable: false,
		firstVisitAt: null,
		inviteFirstVisitAt: null,
		inviteVisitCount: 0,
		lastVisitAt: null,
		lastVisitWasLatestMeeting: false,
		visitCount: 0,
		heldSlotCount: 0,
		lastInvite: null,
		inviteCount: 0,
		invitedMeetingIds: [],
		createdAt: new Date("2026-08-01T00:00:00Z"),
		...over,
	};
}

/** No next meeting by default, so the invite control is in its disabled state
 *  and renders no extra links into the suites that predate it. */
const NO_NEXT_MEETING: NextMeetingSummary = {
	timezone: "America/Los_Angeles",
	nextMeeting: null,
};

/** No kind / home club / introducer on anyone by default (#1050). */
const NO_PROFILES: { rows: GuestProfileRow[]; brought: BroughtCount[] } = {
	rows: [],
	brought: [],
};

async function renderRoute(
	guests: PipelineGuestRow[],
	inviteContext: NextMeetingSummary & {
		joinLink?: string | null;
	} = NO_NEXT_MEETING,
	readOnly = false,
	profiles = NO_PROFILES,
	guestInviteTemplates: GuestInviteTemplates = {},
	guestInviteTemplatesFailed = false,
) {
	vi.spyOn(Route, "useLoaderData").mockReturnValue({
		guests,
		profiles,
		clubId: "22222222-2222-4222-8222-222222222222",
		clubName: "Downtown Club",
		clubSlug: "downtown",
		inviteContext,
		guestInviteTemplates,
		guestInviteTemplatesFailed,
		readOnly,
		// biome-ignore lint/suspicious/noExplicitAny: stubbed hook return
	} as any);

	const Component = Route.options.component as () => React.ReactElement;
	await renderUnderMemoryRouter(<Component />);
}

/**
 * Open a Radix dropdown the way a keyboard user does. jsdom has no pointer
 * capture, and Radix opens on `pointerdown` rather than `click`, so a plain
 * `fireEvent.click` on the trigger leaves the menu shut.
 */
function openMenu(trigger: HTMLElement) {
	fireEvent.keyDown(trigger, { key: "Enter" });
}

/** The row's ⋯ menu — Edit, Unlink, Undo conversion, Delete. */
function openMoreMenu(name: string) {
	openMenu(screen.getByRole("button", { name: `More actions for ${name}` }));
}

/** The row's lane dropdown — Prospect / Following up / Lost, then Joined…. */
function openLaneMenu(name: string) {
	openMenu(
		screen.getByRole("button", { name: new RegExp(`^Lane for ${name}`) }),
	);
}

/**
 * The text column of one guest's card — the name line, the contact line and the
 * visits line. Scoping every assertion to this element is what keeps a test
 * from passing on some other guest's contact details.
 */
function cardTextColumn(name: string): HTMLElement {
	const nameLine = screen.getByText(name);
	const column = nameLine.parentElement;
	expect(column, `no text column around "${name}"`).toBeTruthy();
	return column as HTMLElement;
}

describe("VP Membership — kind, Brought by and Visitors introduced (#1050)", () => {
	const ADA = "11111111-1111-4111-8111-111111111111";
	const BEN = "33333333-3333-4333-8333-333333333333";
	const SAM = "44444444-4444-4444-8444-444444444444";

	it("shows the kind caption and who brought each guest, and the per-member count", async () => {
		await renderRoute(
			[guestRow(), guestRow({ id: BEN, name: "Ben Visitor", email: null })],
			NO_NEXT_MEETING,
			false,
			{
				rows: [
					{
						guestId: ADA,
						kind: "visiting_toastmaster",
						homeClub: "Laguna Speakers",
						introducedByMemberId: SAM,
						introducedByName: "Sam Officer",
					},
					{
						guestId: BEN,
						kind: "visitor",
						homeClub: null,
						introducedByMemberId: SAM,
						introducedByName: "Sam Officer",
					},
				],
				brought: [{ memberId: SAM, name: "Sam Officer", count: 2 }],
			},
		);
		const ada = within(cardTextColumn("Ada Guest"));
		expect(ada.getByText("Visiting Toastmaster, Laguna Speakers")).toBeTruthy();
		expect(ada.getByText("Brought by Sam Officer")).toBeTruthy();
		// A Visitor gets no caption, but still their introducer.
		const ben = cardTextColumn("Ben Visitor");
		expect(ben.querySelector('[data-slot="guest-kind-caption"]')).toBeNull();
		expect(within(ben).getByText("Brought by Sam Officer")).toBeTruthy();

		const counts = document.querySelector(
			'[data-slot="brought-by-counts"]',
		) as HTMLElement;
		expect(counts).not.toBeNull();
		expect(within(counts).getByText("Sam Officer")).toBeTruthy();
		expect(within(counts).getByText("2 guests")).toBeTruthy();
	});

	it("says no introductions are recorded when nobody brought anyone", async () => {
		await renderRoute([guestRow()]);
		expect(screen.getByText("Visitors introduced")).toBeTruthy();
		expect(screen.getByText("No introductions recorded yet.")).toBeTruthy();
		expect(document.querySelector('[data-slot="guest-brought-by"]')).toBeNull();
	});
});

describe("VP Membership guest card — contact line", () => {
	it("links the phone to WhatsApp and separates it from the email", async () => {
		await renderRoute([guestRow()]);
		const card = within(cardTextColumn("Ada Guest"));

		const phone = card.getByRole("link", { name: /\+14155552671/ });
		expect(phone.getAttribute("href")).toContain("whatsapp");
		expect(phone.getAttribute("title")).toBe("Message Ada Guest on WhatsApp");
		// The email keeps its mailto: — only the phone changed scheme.
		expect(
			card.getByRole("link", { name: "ada@example.com" }).getAttribute("href"),
		).toBe("mailto:ada@example.com");
		expect(card.getByText("·")).toBeTruthy();
	});

	// protects=a guest with a phone gets an sms: anchor right after the WhatsApp number (guests carry no preference, so always); fails_when=the SmsPhoneLink is dropped or precedes the number; no_claim=a digit-less number (sms-phone-link.test.tsx)
	it("offers an SMS link beside the WhatsApp number (#1758)", async () => {
		await renderRoute([guestRow()]);
		const card = within(cardTextColumn("Ada Guest"));
		const sms = card.getByRole("link", { name: "Text Ada Guest by SMS" });
		expect(sms.getAttribute("href")).toBe("sms:+14155552671");
		const wa = card.getByRole("link", { name: /\+14155552671/ });
		expect(
			wa.compareDocumentPosition(sms) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
	});

	it("keeps the separator bound to the email so they wrap together", async () => {
		// The contact line became wrappable when phone and email stopped being one
		// truncated string. As its own flex item the "·" could be pushed to the end
		// of line 1 with the address starting line 2 — a dangling separator that
		// reads as punctuation on the phone number instead of a divider.
		//
		// Structural, because jsdom performs no layout and cannot be asked where
		// the line breaks. The property that MAKES it wrap correctly is that the
		// two are one flex child, and that IS observable: same parent, and that
		// parent is not the wrapping row itself.
		await renderRoute([guestRow()]);
		const card = within(cardTextColumn("Ada Guest"));
		const sep = card.getByText("·");
		const emailLink = card.getByRole("link", { name: "ada@example.com" });
		const phone = card.getByRole("link", { name: /\+14155552671/ });

		expect(
			sep.parentElement,
			"The separator must share a parent with the email anchor, or the flex " +
				"container can wrap between them and strand the '·' at the end of " +
				"the previous line.",
		).toBe(emailLink.parentElement);
		// …and that shared parent is a child of the wrapping row, not the row
		// itself — otherwise "same parent" is trivially true and pins nothing.
		expect(sep.parentElement).not.toBe(phone.parentElement);
	});

	it("renders no separator and no phone for a whitespace-only number", async () => {
		// `WhatsAppPhoneLink` trims and renders NOTHING for this value, so a gate
		// on the raw column would leave a "·" hanging in front of the email with
		// nothing to its left.
		await renderRoute([guestRow({ phone: "   " })]);
		const card = within(cardTextColumn("Ada Guest"));

		expect(card.queryByText("·")).toBeNull();
		expect(card.queryByRole("link", { name: /WhatsApp/i })).toBeNull();
		expect(card.getByRole("link", { name: "ada@example.com" })).toBeTruthy();
	});

	it("builds the mailto: from the trimmed email, not the raw column", async () => {
		// The gate tests the trimmed value, so the href has to be built from the
		// same string — otherwise a padded row ships `mailto: ada@example.com `.
		await renderRoute([guestRow({ email: "  ada@example.com  " })]);
		const card = within(cardTextColumn("Ada Guest"));

		expect(
			card.getByRole("link", { name: "ada@example.com" }).getAttribute("href"),
		).toBe("mailto:ada@example.com");
	});

	it("escapes a stored email so it cannot inject mailto headers", async () => {
		// Everything after the first `?` in a mailto URL is HEADERS the reader's
		// mail client honours, so a stored "a@b.com?bcc=…" interpolated raw makes
		// the VPM's own client blind-copy a third party on a message they believe
		// is private. `newGuestSchema` and `assignGuestSchema` now validate this
		// column as an email, but rows written before that persist — the write fix
		// stops new values, this stops the stored ones.
		const hostile = "ada@example.com?bcc=attacker@evil.com&subject=hi";
		await renderRoute([guestRow({ email: hostile })]);
		const card = within(cardTextColumn("Ada Guest"));
		const href =
			card.getByRole("link", { name: hostile }).getAttribute("href") ?? "";

		// Structural, not an exact-string match: the assertion is "no live
		// delimiter survives", which stays true under any correct escaping.
		expect(href.startsWith("mailto:")).toBe(true);
		expect(href.slice("mailto:".length)).not.toMatch(/[?&]/);
		// And it still parses as one recipient with an empty header section —
		// the property a partial escape would break.
		expect(new URL(href).search).toBe("");
		// The visible text is unchanged: escaping the href must not mangle what
		// the officer reads, which is how they notice the address is wrong.
		expect(card.getByRole("link", { name: hostile })).toBeTruthy();
	});

	it("renders no separator when the guest has a phone but no email", async () => {
		await renderRoute([guestRow({ email: null })]);
		const card = within(cardTextColumn("Ada Guest"));

		expect(card.queryByText("·")).toBeNull();
		expect(card.getByRole("link", { name: /\+14155552671/ })).toBeTruthy();
		expect(card.queryByRole("link", { name: /@/ })).toBeNull();
	});

	it("renders no contact line at all when the guest has neither", async () => {
		await renderRoute([guestRow({ email: null, phone: null })]);
		const column = cardTextColumn("Ada Guest");

		// Structural, not textual: the name line and the visits line, and nothing
		// between them. An empty contact <div> would still pass a "no · and no
		// link" assertion while shipping a stray empty row.
		expect(column.children.length).toBe(2);
		expect(within(column).queryByRole("link")).toBeNull();
		expect(within(column).queryByText("·")).toBeNull();
	});
});

/**
 * The guest edit dialog prefills the STORED phone, not the coalesced one.
 *
 * `loadGuestPipeline` carries the number twice — `phone` coalesced to E.164 for
 * the card's WhatsApp link, `phoneRaw` byte-for-byte for this form. Coalescing
 * is a country-code GUESS, so a guest stored as "415-555-2671 x12" displays as
 * "+1415555267112"; prefilling THAT shows the VPM a number nobody typed, in the
 * dialog they opened to fix a name.
 *
 * Both fields are plausible numbers on the same object, so only an assertion on
 * the VALUE separates the two bindings — hence a fixture where they differ.
 */
describe("VP Membership guest card — edit dialog phone prefill", () => {
	async function openEditDialog(): Promise<HTMLInputElement> {
		openMoreMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
		return (await screen.findByLabelText("Phone")) as HTMLInputElement;
	}

	it("prefills the stored value, not the E.164 the card links to", async () => {
		await renderRoute([guestRow()]);

		// The card is read FIRST: the dialog is modal, so opening it `aria-hidden`s
		// the rest of the page. Asserting both in one test pins the SPLIT — display
		// coalesced, form raw — which a prefill-only assertion would not, since
		// reverting BOTH to the raw column would satisfy it.
		expect(
			within(cardTextColumn("Ada Guest"))
				.getByRole("link", { name: /\+14155552671/ })
				.getAttribute("href"),
		).toContain("14155552671");

		expect(
			(await openEditDialog()).value,
			"The guest edit dialog must prefill `guest.phoneRaw` (the stored " +
				"column), not `guest.phone` (coalesced for display) — see " +
				"PipelineGuestRow.phoneRaw.",
		).toBe("415-555-2671 x12");
	});

	it("prefills a digit-less stored value verbatim", async () => {
		// `toStoredPhone` preserves input it cannot normalize, and the guest
		// editor's phone field has no digit requirement — reachable in normal use.
		// Coalescing passes it through unchanged, so this case alone would pass on
		// either binding; it is here for the branch, paired with the one above.
		await renderRoute([
			guestRow({ phone: "call the office", phoneRaw: "call the office" }),
		]);
		expect((await openEditDialog()).value).toBe("call the office");
	});

	it("prefills empty for a guest with no number on file", async () => {
		await renderRoute([guestRow({ phone: null, phoneRaw: null })]);
		expect((await openEditDialog()).value).toBe("");
	});
});

describe("VP Membership guest card — undo a conversion (#618)", () => {
	const MEMBERSHIP = "33333333-3333-4333-8333-333333333333";

	/** A guest converted for real: pointer set, and NOT a link. */
	function convertedRow(over: Partial<PipelineGuestRow> = {}) {
		return guestRow({
			name: "Converted Guest",
			stage: "joined",
			convertedMembershipId: MEMBERSHIP,
			linkReversible: false,
			conversionUndoable: true,
			...over,
		});
	}

	it("offers Undo conversion on a real convert that carries a record", async () => {
		await renderRoute([convertedRow()]);
		openMoreMenu("Converted Guest");
		expect(
			await screen.findByRole("menuitem", { name: /undo conversion/i }),
		).toBeTruthy();
	});

	it("offers nothing when the conversion predates the record", async () => {
		// The server would refuse this one, and an action that always fails is
		// worse than none — the same reasoning that keeps Unlink off a real
		// convert. Asserted as an ABSENCE because that is the actual invariant.
		await renderRoute([convertedRow({ conversionUndoable: false })]);
		openMoreMenu("Converted Guest");
		await screen.findByRole("menuitem", { name: "Edit" });
		expect(
			screen.queryByRole("menuitem", { name: /undo conversion/i }),
		).toBeNull();
	});

	it("offers Unlink, not Undo, for a guest that was LINKED", async () => {
		await renderRoute([
			convertedRow({ linkReversible: true, conversionUndoable: false }),
		]);
		openMoreMenu("Converted Guest");
		expect(
			await screen.findByRole("menuitem", { name: /unlink/i }),
		).toBeTruthy();
		expect(
			screen.queryByRole("menuitem", { name: /undo conversion/i }),
		).toBeNull();
	});

	it("offers no Undo on a STRANDED guest, which has its own controls back", async () => {
		// Stranded = joined with a null pointer (#632). There is no membership
		// left to unwind, and the card offers the lane dropdown again.
		await renderRoute([
			convertedRow({ convertedMembershipId: null, conversionUndoable: false }),
		]);
		// Read before opening the menu: an open menu is modal and hides the page.
		expect(
			screen.getByRole("button", { name: /^Lane for Converted Guest/ }),
		).toBeTruthy();
		openMoreMenu("Converted Guest");
		await screen.findByRole("menuitem", { name: "Edit" });
		expect(
			screen.queryByRole("menuitem", { name: /undo conversion/i }),
		).toBeNull();
	});

	it("offers no Delete and no lane dropdown once converted", async () => {
		// Delete of a converted guest is refused by the server too.
		await renderRoute([convertedRow()]);
		expect(
			screen.queryByRole("button", { name: /^Lane for Converted Guest/ }),
		).toBeNull();
		openMoreMenu("Converted Guest");
		await screen.findByRole("menuitem", { name: "Edit" });
		expect(screen.queryByRole("menuitem", { name: "Delete" })).toBeNull();
	});
});

/**
 * The reactivation notice (#501).
 *
 * Convert reuses the person's existing membership in this club when there is
 * one, and it now WAKES that row when it had lapsed — `inactive` hides a
 * membership from the roster, the sign-up sheet, the season grid and every
 * picker, so the old behaviour produced a member nobody could see behind a
 * success toast saying it had worked. The wake-up is deliberately not silent:
 * Person dedup can match the wrong human (#561), and this line is the admin's
 * chance to notice.
 *
 * The gate is the FLAG → COPY seam, which is the only conditional logic the UI
 * half introduced. The copy is imported from `#/lib/guest-convert` rather than
 * retyped here, so a reworded constant cannot leave the assertion agreeing with
 * a sentence the app no longer ships. What this cannot see is sonner's own
 * rendering of `description` — the module is mocked, as every toast test in
 * this repo mocks it.
 */
describe("VP Membership guest card — reactivation notice (#501)", () => {
	function prospect() {
		return guestRow({ name: "Returning Guest", stage: "prospect" });
	}

	async function clickConvert(
		result: Partial<ConvertNotice> & { reactivated: boolean },
	) {
		vi.mocked(convertGuestToMember).mockResolvedValue({
			ok: true,
			membershipId: "44444444-4444-4444-8444-444444444444",
			personId: "55555555-5555-4555-8555-555555555555",
			closedOfficerPositions: [],
			...result,
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
		} as any);
		await renderRoute([prospect()]);
		openLaneMenu("Returning Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
		fireEvent.click(await screen.findByRole("button", { name: /new member/i }));
		await waitFor(() => expect(convertGuestToMember).toHaveBeenCalled());
		await waitFor(() => expect(toast.success).toHaveBeenCalled());
		return vi.mocked(toast.success).mock.calls.at(-1);
	}

	it("says a lapsed membership was reactivated, and names the prior status", async () => {
		const call = await clickConvert({ reactivated: true });

		expect(call?.[0]).toContain("Returning Guest");
		expect(call?.[1]).toEqual({ description: CONVERT_REACTIVATED_MESSAGE });
		// The prior status is the half that makes this worth showing: "we did
		// something" is not information, "this human was already on your roster
		// and had lapsed" is. Asserted on the constant's VALUE so a rewrite that
		// drops it fails here rather than passing on an identity comparison.
		expect(CONVERT_REACTIVATED_MESSAGE).toMatch(/inactive/i);
	});

	it("says nothing extra when convert did not reactivate anything", async () => {
		// The common path: a fresh membership, or reuse of one that was already
		// active. A notice here would cry wolf and admins would learn to ignore
		// it — so the ABSENCE is the invariant, not merely "some other text".
		const call = await clickConvert({ reactivated: false });

		expect(call?.[0]).toContain("Returning Guest");
		expect(call?.[1]).toBeUndefined();
	});

	it("says the club role was written back down, and where to undo that", async () => {
		// A SILENT demotion is its own bug. The admin is looking at a guest card
		// that shows no role at all, so unless the toast says so, the one thing
		// they cannot discover is that converting this guest changed somebody's
		// permissions — and they may have wanted that person back as an admin.
		const call = await clickConvert({
			reactivated: true,
			demotedFrom: "admin",
		});

		const description = (call?.[1] as { description: string }).description;
		expect(description).toContain(CONVERT_REACTIVATED_MESSAGE);
		expect(description).toContain(CONVERT_DEMOTED_MESSAGE);
		// The remedy, asserted on the VALUE: a notice that reports a demotion
		// without naming where to reverse it leaves the admin hunting.
		expect(CONVERT_DEMOTED_MESSAGE).toMatch(/member page/i);
	});

	it("names the officer term the wake-up ended, beside the demotion", async () => {
		// Two permission changes in one button press (#805): the stored role goes
		// down, and the open term that would have granted the same access through
		// effective-admin (#202) is ended with it. Both sentences, or the admin
		// is told less than the convert actually did to someone's standing.
		const call = await clickConvert({
			reactivated: true,
			demotedFrom: "admin",
			closedOfficerPositions: ["president"],
		});

		const description = (call?.[1] as { description: string }).description;
		expect(description).toContain(CONVERT_DEMOTED_MESSAGE);
		expect(description).toContain("President");
		expect(description).toMatch(/full club admin/i);
	});

	it("says a fresh member's email is already on another roster entry (#759)", async () => {
		// A FRESH membership — `reactivated: false` — which the notice used to be
		// structurally silent on. It is the only convert that writes an address.
		const call = await clickConvert({
			reactivated: false,
			rosterConflict: "shared_address",
		});

		expect(call?.[1]).toEqual({
			description: ROSTER_CONFLICT_COPY.shared_address,
		});
	});
});

/**
 * The invite-to-next-meeting control (#899). A draft plus a record of who
 * reached out — the app never sends. What is pinned here is the half no server
 * test can see: which rows get the control, the two disabled reasons and their
 * precedence, the history line, and that tapping a draft records exactly once
 * without stopping the draft from opening.
 */
describe("VP Membership guest card — invite to the next meeting (#899)", () => {
	// 2099 so the meeting is always in the future relative to the test clock.
	const NEXT_AT = new Date("2099-10-09T02:00:00Z"); // Thu Oct 8, 7pm in LA
	const withNext: NextMeetingSummary = {
		timezone: "America/Los_Angeles",
		nextMeeting: {
			id: "33333333-3333-4333-8333-333333333333",
			urlKey: "2099-10-08",
			scheduledAt: NEXT_AT,
			location: "Room 4",
		},
	};

	function inviteGroup(): HTMLElement {
		return screen.getByRole("group", { name: /^Invite/ });
	}

	it("renders for Prospects and Following up, not for Joined, Lost or a stranded guest", async () => {
		await renderRoute(
			[
				guestRow({ id: "a1111111-1111-4111-8111-111111111111", name: "P One" }),
				guestRow({
					id: "a2222222-2222-4222-8222-222222222222",
					name: "F Two",
					stage: "following_up",
				}),
				guestRow({
					id: "a3333333-3333-4333-8333-333333333333",
					name: "L Three",
					stage: "lost",
				}),
				// Stranded: joined with a null pointer (#618). It renders in Joined
				// and the server refuses it, so it gets no control.
				guestRow({
					id: "a4444444-4444-4444-8444-444444444444",
					name: "S Four",
					stage: "joined",
					convertedMembershipId: null,
				}),
			],
			withNext,
		);
		const groups = screen.getAllByRole("group", {
			name: "Invite to Thu, Oct 8",
		});
		expect(groups).toHaveLength(2);
		// Each belongs to an invitable row.
		for (const name of ["P One", "F Two"]) {
			const row = screen.getByText(name).closest("div.border-b");
			expect(
				within(row as HTMLElement).getByRole("group", { name: /^Invite/ }),
			).toBeTruthy();
		}
		for (const name of ["L Three", "S Four"]) {
			const row = screen.getByText(name).closest("div.border-b");
			expect(
				within(row as HTMLElement).queryByRole("group", { name: /^Invite/ }),
			).toBeNull();
		}
	});

	it("is disabled with 'Schedule the next meeting first' when there is none — even with no contact", async () => {
		// Both disabled reasons apply; the no-meeting reason wins.
		await renderRoute([guestRow({ phone: null, email: null })]);
		const group = inviteGroup();
		expect(group.getAttribute("aria-disabled")).toBe("true");
		expect(group.getAttribute("title")).toBe("Schedule the next meeting first");
		expect(
			within(group).getByText("Schedule the next meeting first"),
		).toBeTruthy();
		expect(within(group).queryAllByRole("link")).toHaveLength(0);
	});

	it("is disabled with 'Add an email or phone to invite' when the guest has no contact", async () => {
		await renderRoute([guestRow({ phone: "  ", email: null })], withNext);
		const group = inviteGroup();
		expect(group.getAttribute("aria-disabled")).toBe("true");
		expect(group.getAttribute("title")).toBe("Add an email or phone to invite");
		expect(
			within(group).getByText("Add an email or phone to invite"),
		).toBeTruthy();
		expect(within(group).queryAllByRole("link")).toHaveLength(0);
	});

	it("is disabled under a read-only impersonation, whose write would be refused", async () => {
		// The page loads under the admin-VIEW gate, which read-only impersonation
		// passes; `recordGuestInvite` needs the admin WRITE gate, which it does
		// not. Live links would open a draft and then fail to record it.
		await renderRoute([guestRow()], withNext, true);
		const group = inviteGroup();
		expect(group.getAttribute("aria-disabled")).toBe("true");
		expect(group.getAttribute("title")).toBe(
			"Read-only view: invites can't be recorded",
		);
		expect(within(group).queryAllByRole("link")).toHaveLength(0);
	});

	it("drafts to the public agenda and records the invite exactly once per tap", async () => {
		vi.mocked(recordGuestInvite).mockResolvedValue({ ok: true });
		await renderRoute([guestRow()], withNext);
		const group = inviteGroup();
		const email = await within(group).findByRole("link", { name: /email/i });
		const href = email.getAttribute("href") ?? "";
		expect(decodeURIComponent(href)).toContain(
			"/club/downtown/meeting/2099-10-08",
		);
		expect(decodeURIComponent(href)).toContain("at Room 4");

		const click = new MouseEvent("click", { bubbles: true, cancelable: true });
		email.dispatchEvent(click);
		// The draft must still open: the handler does not prevent navigation.
		expect(click.defaultPrevented).toBe(false);
		expect(recordGuestInvite).toHaveBeenCalledTimes(1);
		expect(recordGuestInvite).toHaveBeenCalledWith({
			data: {
				clubId: "22222222-2222-4222-8222-222222222222",
				guestId: "11111111-1111-4111-8111-111111111111",
				meetingId: "33333333-3333-4333-8333-333333333333",
			},
		});

		vi.mocked(recordGuestInvite).mockClear();
		fireEvent.click(within(group).getByRole("link", { name: /whatsapp/i }));
		expect(recordGuestInvite).toHaveBeenCalledTimes(1);
	});

	it("words the draft by the guest's visit recency", async () => {
		const cases: Array<[Partial<PipelineGuestRow>, string]> = [
			[{}, "we'd love to have you visit"],
			[
				{ inviteVisitCount: 1, lastVisitWasLatestMeeting: true },
				"for the first time",
			],
			[
				{ inviteVisitCount: 2, lastVisitWasLatestMeeting: true },
				"great to see you again",
			],
			[
				{ inviteVisitCount: 2, lastVisitWasLatestMeeting: false },
				"it's been a little while",
			],
		];
		for (const [over, phrase] of cases) {
			await renderRoute([guestRow(over)], withNext);
			const email = await within(inviteGroup()).findByRole("link", {
				name: /email/i,
			});
			expect(decodeURIComponent(email.getAttribute("href") ?? "")).toContain(
				phrase,
			);
			cleanup();
		}
	});

	// protects=acceptance 2 on the page: a saved template reaches the draft for
	// that kind only, with the guest's own values; and {joinLink} fills from the
	// invite context; fails_when=the template is ignored, applied to another
	// kind, or filled with the wrong guest/visit value;
	// no_claim=the editor, or the server (guest-invite-template.integration.test.ts).
	it("a saved template reaches the invite draft, for its kind only", async () => {
		const templates: GuestInviteTemplates = {
			lapsed: {
				body: "Hi {guestName}, miss you at {club}! Last here {lastVisit}. Join: {joinLink}",
				subject: "Back to {club}?",
			},
		};
		const withLink = { ...withNext, joinLink: "https://meet.example.com/room" };
		const lapsed = {
			inviteVisitCount: 2,
			lastVisitWasLatestMeeting: false,
			lastVisitAt: new Date("2026-09-25T20:00:00Z"),
		};
		await renderRoute(
			[guestRow(lapsed)],
			withLink,
			false,
			NO_PROFILES,
			templates,
		);
		const email = await within(inviteGroup()).findByRole("link", {
			name: /email/i,
		});
		const href = decodeURIComponent(email.getAttribute("href") ?? "");
		expect(href).toContain(
			"Hi Ada, miss you at Downtown Club! Last here Sep 25. Join: https://meet.example.com/room",
		);
		expect(href).toContain("subject=Back to Downtown Club?");
		cleanup();

		// Another kind keeps the built-in text.
		await renderRoute(
			[guestRow({ inviteVisitCount: 1, lastVisitWasLatestMeeting: true })],
			withLink,
			false,
			NO_PROFILES,
			templates,
		);
		const other = await within(inviteGroup()).findByRole("link", {
			name: /email/i,
		});
		const otherHref = decodeURIComponent(other.getAttribute("href") ?? "");
		expect(otherHref).toContain("for the first time");
		expect(otherHref).not.toContain("miss you");
	});

	// protects=acceptance 8's page half: a failed template load does not error the
	// loader and the guests still draft with defaults; fails_when=the rejection
	// propagates or the loader returns undefined templates;
	// no_claim=the server read (integration test); the loader runs with mocked reads.
	it("a failed template load falls back to defaults in the loader", async () => {
		const club = {
			clubId: "22222222-2222-4222-8222-222222222222",
			name: "Downtown Club",
			clubRole: "admin",
		};
		const context = {
			clubs: [club],
			activeClubId: club.clubId,
			officerPositions: [],
			impersonating: null,
		};
		vi.mocked(getGuestPipeline).mockResolvedValue([]);
		vi.mocked(getGuestInviteContext).mockResolvedValue({
			...NO_NEXT_MEETING,
			joinLink: null,
		});
		vi.mocked(getOtherAdminClubs).mockResolvedValue([]);
		const { getClubByIdentifier } = await import("#/server/clubs");
		vi.mocked(getClubByIdentifier).mockResolvedValue(null);
		const load = Route.options.loader as unknown as (a: {
			context: unknown;
		}) => Promise<{
			guestInviteTemplates: GuestInviteTemplates;
			guestInviteTemplatesFailed: boolean;
		}>;

		vi.mocked(getGuestInviteTemplates).mockRejectedValue(new Error("boom"));
		const failed = await load({ context });
		expect(failed.guestInviteTemplates).toEqual({});
		expect(failed.guestInviteTemplatesFailed).toBe(true);

		const saved = { never: { body: "Hello {guestName}" } };
		vi.mocked(getGuestInviteTemplates).mockResolvedValue(saved);
		const ok = await load({ context });
		expect(ok.guestInviteTemplates).toEqual(saved);
		expect(ok.guestInviteTemplatesFailed).toBe(false);
	});

	// protects=acceptance 8 end to end and decision C: after a failed load the page
	// renders, the guest's draft is the DEFAULT text, and a notice says so, while a
	// successful load shows no notice; fails_when=the draft is blank or custom, the
	// notice is missing after a failure or shows after a success;
	// no_claim=the loader's own fallback (the test above).
	it("a failed template load renders the default draft and a visible notice", async () => {
		const guest = guestRow({ inviteVisitCount: 0 });
		const withNext2: NextMeetingSummary = {
			timezone: "America/Los_Angeles",
			nextMeeting: {
				id: "33333333-3333-4333-8333-333333333333",
				urlKey: "2099-10-08",
				scheduledAt: new Date("2099-10-09T02:00:00Z"),
				location: "Room 4",
			},
		};
		const draftOf = async () => {
			const email = await within(
				screen.getByRole("group", { name: /^Invite/ }),
			).findByRole("link", { name: /email/i });
			return decodeURIComponent(email.getAttribute("href") ?? "");
		};
		await renderRoute([guest], withNext2, false, NO_PROFILES, {}, true);
		expect(screen.getByTestId("invite-templates-failed").textContent).toBe(
			"Couldn't load your club's custom invite wording; drafts below use the default text.",
		);
		expect(await draftOf()).toContain(
			"we'd love to have you visit Downtown Club! We meet on",
		);
		cleanup();
		await renderRoute([guest], withNext2);
		expect(screen.queryByTestId("invite-templates-failed")).toBeNull();
	});

	it("shows the write-error toast when recording fails", async () => {
		vi.mocked(recordGuestInvite).mockRejectedValue(
			new Error("That meeting is cancelled."),
		);
		await renderRoute([guestRow()], withNext);
		fireEvent.click(
			await within(inviteGroup()).findByRole("link", { name: /email/i }),
		);
		await waitFor(() =>
			expect(toast.error).toHaveBeenCalledWith("That meeting is cancelled."),
		);
	});

	it("shows who invited them, and how many meetings", async () => {
		await renderRoute([
			guestRow({
				lastInvite: {
					meetingId: "33333333-3333-4333-8333-333333333333",
					meetingAt: NEXT_AT,
					invitedByName: "Sam Officer",
				},
				inviteCount: 3,
			}),
		]);
		const history = document.querySelector(
			'[data-slot="guest-invite-history"]',
		);
		expect(history?.textContent).toBe(
			"Invited to Thu, Oct 8 · by Sam Officer · invited to 3 meetings",
		);
		// An upcoming invite is a badge, so it stands out from the muted lines.
		expect(
			document.querySelector('[data-slot="guest-invited-badge"]')?.textContent,
		).toBe("Invited to Thu, Oct 8");
	});

	it("offers 'Resend invite' when already invited to the next meeting", async () => {
		await renderRoute(
			[
				guestRow({
					lastInvite: {
						meetingId: "33333333-3333-4333-8333-333333333333",
						meetingAt: NEXT_AT,
						invitedByName: "Sam Officer",
					},
					inviteCount: 1,
					invitedMeetingIds: ["33333333-3333-4333-8333-333333333333"],
				}),
			],
			withNext,
		);
		expect(screen.getByRole("group", { name: "Resend invite" })).toBeTruthy();
		expect(
			screen.queryByRole("group", { name: "Invite to Thu, Oct 8" }),
		).toBeNull();
	});

	it("offers 'Resend invite' when invited to the next meeting and later to another", async () => {
		// `lastInvite` is the later meeting; the next one is still invited.
		await renderRoute(
			[
				guestRow({
					lastInvite: {
						meetingId: "44444444-4444-4444-8444-444444444444",
						meetingAt: new Date("2099-10-16T02:00:00Z"),
						invitedByName: null,
					},
					inviteCount: 2,
					invitedMeetingIds: [
						"44444444-4444-4444-8444-444444444444",
						"33333333-3333-4333-8333-333333333333",
					],
				}),
			],
			withNext,
		);
		expect(screen.getByRole("group", { name: "Resend invite" })).toBeTruthy();
	});

	it("keeps the date on a disabled control even when already invited", async () => {
		await renderRoute(
			[
				guestRow({
					phone: null,
					email: null,
					invitedMeetingIds: ["33333333-3333-4333-8333-333333333333"],
				}),
			],
			withNext,
		);
		const group = screen.getByRole("group", { name: "Invite to Thu, Oct 8" });
		expect(group.getAttribute("aria-disabled")).toBe("true");
	});

	it("keeps 'Invite to {date}' when the last invite was to a different meeting", async () => {
		await renderRoute(
			[
				guestRow({
					lastInvite: {
						meetingId: "44444444-4444-4444-8444-444444444444",
						meetingAt: new Date("2026-01-09T03:00:00Z"),
						invitedByName: null,
					},
					inviteCount: 1,
					invitedMeetingIds: ["44444444-4444-4444-8444-444444444444"],
				}),
			],
			withNext,
		);
		expect(
			screen.getByRole("group", { name: "Invite to Thu, Oct 8" }),
		).toBeTruthy();
	});

	it("omits 'by' for a null inviter, the count for one meeting, and says 'Last' once it has passed", async () => {
		await renderRoute([
			guestRow({
				lastInvite: {
					meetingId: "33333333-3333-4333-8333-333333333333",
					meetingAt: new Date("2026-01-09T03:00:00Z"), // Thu Jan 8 in LA
					invitedByName: null,
				},
				inviteCount: 1,
			}),
		]);
		expect(screen.getByText("Last invited to Thu, Jan 8")).toBeTruthy();
		// A past invite stays muted text, not a badge.
		expect(
			document.querySelector('[data-slot="guest-invited-badge"]'),
		).toBeNull();
	});
});

/**
 * The lane dropdown and "Joined…" (asked for directly, 2026-09-28). Convert
 * and "Already a member?" were two buttons whose difference — whether a NEW
 * roster member gets created — neither label said; they are now the two answers
 * to one question behind the lane dropdown's Joined… entry.
 */
describe("VP Membership guest card — lane dropdown and Joined…", () => {
	it("names the current lane on the trigger", async () => {
		await renderRoute([guestRow({ stage: "following_up" })]);
		expect(
			screen.getByRole("button", { name: "Lane for Ada Guest: Following up" })
				.textContent,
		).toContain("Following up");
	});

	it("moves the guest to the lane picked", async () => {
		vi.mocked(setGuestStage).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			{ ok: true } as any,
		);
		await renderRoute([guestRow()]);
		openLaneMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitemradio", { name: "Lost" }));
		await waitFor(() =>
			expect(setGuestStage).toHaveBeenCalledWith({
				data: expect.objectContaining({ stage: "lost" }),
			}),
		);
	});

	it("does not write when the current lane is picked again", async () => {
		await renderRoute([guestRow()]);
		openLaneMenu("Ada Guest");
		fireEvent.click(
			await screen.findByRole("menuitemradio", { name: "Prospect" }),
		);
		expect(setGuestStage).not.toHaveBeenCalled();
	});

	it("keeps the Joined dialog open when convert is refused, so the link is one tap away", async () => {
		// #617 refuses Convert for a guest already on the roster. Closing on that
		// refusal would send the admin back through the menu for the answer the
		// same dialog offers.
		vi.mocked(convertGuestToMember).mockRejectedValue(
			new Error("Already on the roster"),
		);
		await renderRoute([guestRow()]);
		openLaneMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
		fireEvent.click(await screen.findByRole("button", { name: /new member/i }));
		await waitFor(() =>
			expect(toast.error).toHaveBeenCalledWith("Already on the roster"),
		);
		expect(
			screen.getByRole("button", { name: /already on the roster/i }),
		).toBeTruthy();
	});

	it("links to an existing member from 'Already on the roster' without converting", async () => {
		vi.mocked(getLinkCandidates).mockResolvedValue([
			{
				id: "66666666-6666-4666-8666-666666666666",
				name: "Ada Member",
				suggested: true,
				sharesMeeting: false,
			},
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
		] as any);
		vi.mocked(linkGuestToMember).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			{ ok: true } as any,
		);
		await renderRoute([guestRow()]);
		openLaneMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
		fireEvent.click(
			await screen.findByRole("button", { name: /already on the roster/i }),
		);
		fireEvent.click(await screen.findByRole("button", { name: /Ada Member/ }));
		fireEvent.click(screen.getByRole("button", { name: "Link them" }));
		await waitFor(() =>
			expect(linkGuestToMember).toHaveBeenCalledWith({
				data: expect.objectContaining({
					memberId: "66666666-6666-4666-8666-666666666666",
				}),
			}),
		);
		expect(convertGuestToMember).not.toHaveBeenCalled();
	});
});

/**
 * The ⋯ menu's three writes, run end to end: each calls its server fn with
 * this guest and toasts what happened, and a failure toasts the server's own
 * message.
 */
describe("VP Membership guest card — ⋯ menu writes", () => {
	const MEMBERSHIP = "33333333-3333-4333-8333-333333333333";

	it("unlinks a linked guest", async () => {
		vi.mocked(unlinkGuestFromMember).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			{ ok: true } as any,
		);
		await renderRoute([
			guestRow({
				stage: "joined",
				convertedMembershipId: MEMBERSHIP,
				linkReversible: true,
			}),
		]);
		openMoreMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: "Unlink" }));
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				"Ada Guest is no longer linked.",
			),
		);
		expect(unlinkGuestFromMember).toHaveBeenCalledWith({
			data: expect.objectContaining({ guestId: guestRow().id }),
		});
	});

	it("undoes a conversion only after the admin confirms", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
		vi.mocked(undoGuestConversion).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			{ ok: true } as any,
		);
		await renderRoute([
			guestRow({
				stage: "joined",
				convertedMembershipId: MEMBERSHIP,
				conversionUndoable: true,
			}),
		]);
		openMoreMenu("Ada Guest");
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Undo conversion" }),
		);
		expect(confirm).toHaveBeenCalled();
		expect(undoGuestConversion).not.toHaveBeenCalled();

		confirm.mockReturnValue(true);
		openMoreMenu("Ada Guest");
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Undo conversion" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith("Ada Guest is a guest again."),
		);
		expect(undoGuestConversion).toHaveBeenCalledTimes(1);
	});

	it("the confirm text says a reused membership stays, and one an admin changed is left standing (#1736)", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
		const textFor = async (extra: Record<string, unknown>) => {
			confirm.mockClear();
			await renderRoute([
				guestRow({
					stage: "joined",
					convertedMembershipId: MEMBERSHIP,
					conversionUndoable: true,
					...extra,
				}),
			]);
			openMoreMenu("Ada Guest");
			fireEvent.click(
				await screen.findByRole("menuitem", { name: "Undo conversion" }),
			);
			const text = String(confirm.mock.calls[0]?.[0]);
			cleanup();
			return text;
		};
		const reused = await textFor({ conversionCreatedMembership: false });
		expect(reused).toContain("it stays");
		expect(reused).not.toContain("removes the membership");
		const edited = await textFor({
			conversionCreatedMembership: true,
			conversionEditedSince: true,
		});
		expect(edited).toContain("the membership stays as it is");
		expect(edited).not.toContain("removes the membership");
		const removed = await textFor({
			conversionCreatedMembership: true,
			conversionEditedSince: false,
		});
		expect(removed).toContain("removes the membership the conversion created");
	});

	it("says the membership was left standing, its status and that it keeps its roles, when an admin had changed it", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
		vi.mocked(undoGuestConversion).mockResolvedValue({
			ok: true,
			slotIds: [],
			membershipDeleted: false,
			statusLeftAs: "former",
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
		} as any);
		await renderRoute([
			guestRow({
				stage: "joined",
				convertedMembershipId: MEMBERSHIP,
				conversionUndoable: true,
			}),
		]);
		openMoreMenu("Ada Guest");
		fireEvent.click(
			await screen.findByRole("menuitem", { name: "Undo conversion" }),
		);
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				"Ada Guest is a guest again. Their membership was left standing as former, and it keeps its roles.",
			),
		);
		// The confirm text names the case, so the admin is told before they click.
		expect(confirm).toHaveBeenCalledWith(
			expect.stringContaining(
				"If it used an existing member, the membership is not deleted.",
			),
		);
	});

	it("deletes from the confirm dialog and says how many roles went back to Open", async () => {
		vi.mocked(deleteGuest).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			{ ok: true, slotsReopened: 2 } as any,
		);
		await renderRoute([guestRow({ heldSlotCount: 2 })]);
		openMoreMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		expect(
			(await screen.findByRole("dialog")).textContent,
			"the confirm must say the held roles are reset",
		).toMatch(/2 roles, which will be reset to Open/);
		fireEvent.click(screen.getByRole("button", { name: "Delete guest" }));
		await waitFor(() =>
			expect(toast.success).toHaveBeenCalledWith(
				"Ada Guest deleted. 2 roles reset to Open.",
			),
		);
	});

	it("toasts the server's message when a write fails", async () => {
		vi.mocked(deleteGuest).mockRejectedValue(new Error("Guest has converted"));
		await renderRoute([guestRow()]);
		openMoreMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
		fireEvent.click(
			await screen.findByRole("button", { name: "Delete guest" }),
		);
		await waitFor(() =>
			expect(toast.error).toHaveBeenCalledWith("Guest has converted"),
		);
	});
});

describe("VP Membership guest card — Joined… dialog details", () => {
	async function openJoined(name = "Ada Guest") {
		openLaneMenu(name);
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
	}

	it("names a stranded guest's trigger 'Move to…', visibly and to a screen reader", async () => {
		await renderRoute([
			guestRow({ stage: "joined", convertedMembershipId: null }),
		]);
		const trigger = screen.getByRole("button", {
			name: "Lane for Ada Guest: Move to…",
		});
		expect(trigger.textContent).toContain("Move to…");
	});

	it("tells a stranded guest's admin the earlier membership was removed", async () => {
		await renderRoute([
			guestRow({ stage: "joined", convertedMembershipId: null }),
		]);
		await openJoined();
		expect((await screen.findByRole("dialog")).textContent).toMatch(
			/earlier membership was removed/,
		);
	});

	it("goes Back from the roster search to the question, and reopens at the question", async () => {
		vi.mocked(getLinkCandidates).mockResolvedValue(
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
			[] as any,
		);
		await renderRoute([guestRow()]);
		await openJoined();
		fireEvent.click(
			await screen.findByRole("button", { name: /already on the roster/i }),
		);
		await screen.findByPlaceholderText("Search the roster…");
		fireEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(
			await screen.findByRole("button", { name: /new member/i }),
		).toBeTruthy();

		// Leave it on the search step, close, reopen: it starts at the question.
		fireEvent.click(
			screen.getByRole("button", { name: /already on the roster/i }),
		);
		await screen.findByPlaceholderText("Search the roster…");
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await openJoined();
		expect(
			await screen.findByRole("button", { name: /new member/i }),
		).toBeTruthy();
	});
});

/**
 * #1157: an address typed on the public guest book is the card's UNCONFIRMED
 * note (`bookEmail`). The card flags it; converting asks the officer about it,
 * with no default answer, and sends what they decided as `confirmedEmail`.
 */
describe("VP Membership guest card — unconfirmed guest-book address (#1157)", () => {
	const BOOK = "typed@example.com";
	const bookOnly = () =>
		guestRow({ email: null, bookEmail: BOOK, name: "Noted Guest" });

	async function openConfirm() {
		vi.mocked(convertGuestToMember).mockResolvedValue({
			ok: true,
			membershipId: "44444444-4444-4444-8444-444444444444",
			personId: "55555555-5555-4555-8555-555555555555",
			closedOfficerPositions: [],
			reactivated: false,
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
		} as any);
		await renderRoute([bookOnly()]);
		openLaneMenu("Noted Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
		fireEvent.click(await screen.findByRole("button", { name: /new member/i }));
		await screen.findByText(/not confirmed\. Ask Noted Guest/);
	}
	const convertButton = () =>
		screen.getByRole("button", { name: "Convert" }) as HTMLButtonElement;

	// protects=a card with only a book note shows the address as a mailto link with an Unconfirmed badge; a card with a vouched address shows no badge;
	// fails_when=the note is shown as if confirmed, or the badge appears on a vouched card;
	// no_claim=the dialog (next tests); the loader is stubbed with the row.
	it("flags the note as Unconfirmed, and only when no address is vouched", async () => {
		await renderRoute([bookOnly()]);
		const link = screen.getByRole("link", { name: BOOK }) as HTMLAnchorElement;
		expect(link.getAttribute("href")).toBe("mailto:typed@example.com");
		const badge = document.querySelector(
			'[data-slot="unconfirmed-email-badge"]',
		);
		expect(badge?.textContent).toBe("Unconfirmed");
		expect(badge?.getAttribute("title")).toBe(
			"Typed on the public guest book. Not confirmed by an officer.",
		);
		cleanup();

		await renderRoute([guestRow({ bookEmail: "stale@example.com" })]);
		expect(
			document.querySelector('[data-slot="unconfirmed-email-badge"]'),
		).toBeNull();
		expect(screen.getByRole("link", { name: "ada@example.com" })).toBeTruthy();
	});

	// protects=the confirm step shows the address and the unconfirmed sentence, keeps Convert disabled until a radio is chosen, and sends confirmedEmail equal to the (editable) input;
	// fails_when=the radios default to an answer, Convert is enabled early, or the input is not what is sent;
	// no_claim=what the server does with it (guest-convert-email.integration.test.ts); convertGuestToMember is mocked.
	it("asks first, with no default, and sends the address the officer confirmed", async () => {
		await openConfirm();
		expect(
			document.querySelector('[data-slot="unconfirmed-email-address"]')
				?.textContent,
		).toBe(BOOK);
		expect(
			document.querySelector('[data-slot="unconfirmed-email-notice"]')
				?.textContent,
		).toContain("Typed on the public guest book — not confirmed.");
		expect(
			(screen.getByLabelText("Use this address") as HTMLInputElement).checked,
		).toBe(false);
		expect(
			(screen.getByLabelText("Leave it off for now") as HTMLInputElement)
				.checked,
		).toBe(false);
		expect(convertButton().disabled).toBe(true);

		fireEvent.click(screen.getByLabelText("Use this address"));
		const input = (await screen.findByLabelText(
			"Email address",
		)) as HTMLInputElement;
		expect(input.value).toBe(BOOK);
		fireEvent.change(input, { target: { value: "not-an-address" } });
		expect(convertButton().disabled).toBe(true);
		fireEvent.change(input, { target: { value: "fixed@example.com" } });
		expect(convertButton().disabled).toBe(false);
		fireEvent.click(convertButton());

		await waitFor(() =>
			expect(convertGuestToMember).toHaveBeenCalledWith({
				data: expect.objectContaining({ confirmedEmail: "fixed@example.com" }),
			}),
		);
	});

	// protects="Leave it off for now" enables Convert and sends confirmedEmail null;
	// fails_when=leaving it off sends the note anyway, or sends nothing (which an old server reads the same, but the contract is an explicit null);
	// no_claim=none beyond protects.
	it("sends confirmedEmail null when the officer leaves it off", async () => {
		await openConfirm();
		fireEvent.click(screen.getByLabelText("Leave it off for now"));
		expect(convertButton().disabled).toBe(false);
		fireEvent.click(convertButton());
		await waitFor(() =>
			expect(convertGuestToMember).toHaveBeenCalledWith({
				data: expect.objectContaining({ confirmedEmail: null }),
			}),
		);
	});

	// protects=a card with a vouched address converts in one click and sends no confirmedEmail key;
	// fails_when=the question is asked, or a confirmedEmail is sent, for an address an officer already vouched;
	// no_claim=none beyond protects.
	it("does not ask, and sends no confirmedEmail, when the address is vouched", async () => {
		vi.mocked(convertGuestToMember).mockResolvedValue({
			ok: true,
			membershipId: "44444444-4444-4444-8444-444444444444",
			personId: "55555555-5555-4555-8555-555555555555",
			closedOfficerPositions: [],
			reactivated: false,
			// biome-ignore lint/suspicious/noExplicitAny: the server fn's wrapped return type
		} as any);
		await renderRoute([guestRow({ bookEmail: "stale@example.com" })]);
		openLaneMenu("Ada Guest");
		fireEvent.click(await screen.findByRole("menuitem", { name: /joined/i }));
		fireEvent.click(await screen.findByRole("button", { name: /new member/i }));
		await waitFor(() => expect(convertGuestToMember).toHaveBeenCalled());
		const sent = vi.mocked(convertGuestToMember).mock.calls[0]?.[0] as {
			data: Record<string, unknown>;
		};
		expect(sent.data).not.toHaveProperty("confirmedEmail");
	});
});

describe("VP Membership — Visiting Toastmasters are outside the funnel (#1608)", () => {
	const VIC = "55555555-5555-4555-8555-555555555555";
	const WES = "66666666-6666-4666-8666-666666666666";
	const ORPHAN = "77777777-7777-4777-8777-777777777777";
	const profile = (
		guestId: string,
		kind: "visitor" | "visiting_toastmaster",
	): GuestProfileRow => ({
		guestId,
		kind,
		homeClub: kind === "visiting_toastmaster" ? "Laguna Speakers" : null,
		introducedByMemberId: null,
		introducedByName: null,
	});

	// protects=lanes and their counts hold visitors only, and every Visiting
	// Toastmaster (at any stage) is listed in the collapsed section with no
	// stage or invite control, Edit and Joined… kept; a guest with no profile
	// entry stays a visitor;
	// fails_when=the board buckets on stage alone, or the section lists a visitor;
	// no_claim=server refusals (integration suite) or the picker.
	it("partitions the board by kind", async () => {
		await renderRoute(
			[
				guestRow({
					id: VIC,
					name: "Vic Visiting",
					stage: "prospect",
					visitCount: 2,
					firstVisitAt: new Date("2026-08-14T20:00:00Z"),
					lastVisitAt: new Date("2026-09-25T20:00:00Z"),
				}),
				guestRow({ id: WES, name: "Wes Lost", stage: "lost" }),
				guestRow({ id: ORPHAN, name: "Olga NoProfile", stage: "prospect" }),
				guestRow({ name: "Ada Guest", stage: "prospect" }),
			],
			NO_NEXT_MEETING,
			false,
			{
				rows: [
					profile(VIC, "visiting_toastmaster"),
					profile(WES, "visiting_toastmaster"),
					profile("11111111-1111-4111-8111-111111111111", "visitor"),
				],
				brought: [],
			},
		);
		const section = screen.getByTestId("visiting-toastmasters");
		expect(within(section).getByText("Visiting Toastmasters (2)")).toBeTruthy();
		expect(within(section).getByText("Vic Visiting")).toBeTruthy();
		expect(within(section).getByText("Wes Lost")).toBeTruthy();
		expect(within(section).queryByText("Ada Guest")).toBeNull();
		expect(within(section).queryByText("Olga NoProfile")).toBeNull();
		// No lane dropdown for a Visiting Toastmaster; Edit stays in the menu.
		expect(
			screen.queryByRole("button", { name: /^Lane for Vic Visiting/ }),
		).toBeNull();
		expect(
			within(section).getAllByRole("button", { name: /Joined…/ }),
		).toHaveLength(2);
		// The invite control (a "Invite" group with no next meeting) is absent on
		// a Visiting Toastmaster row, present on the visitor rows in the same
		// render (positive control).
		expect(section.querySelector('[data-slot="guest-invite"]')).toBeNull();
		expect(within(section).queryByRole("group", { name: "Invite" })).toBeNull();
		expect(screen.getAllByRole("group", { name: "Invite" })).toHaveLength(2);
		// Name, home club, visit count and last visit are shown.
		// Two Visiting Toastmasters share the fixture's home club.
		expect(within(section).getAllByText(/Laguna Speakers/)).toHaveLength(2);
		expect(
			within(section).getByText(/2 visits · first Aug 14 · last Sep 25/),
		).toBeTruthy();
		// Prospects lane: only the two visitors, so the header reads 2, Lost 0.
		const prospects = screen.getByRole("heading", { name: /^Prospects/ });
		expect(prospects.textContent).toMatch(/2$/);
		const lost = screen.getByRole("heading", { name: /^Lost/ });
		expect(lost.textContent).toMatch(/0$/);
	});

	// protects=criterion 5: kind is not a stage, so switching a guest back to
	// `visitor` restores the lane their stored stage names;
	// fails_when=the board drops or rewrites a stored stage for a visitor;
	// no_claim=the kind editor itself.
	it("a visitor at a stored non-prospect stage renders in that lane", async () => {
		await renderRoute(
			[guestRow({ id: WES, name: "Wes Lost", stage: "lost" })],
			NO_NEXT_MEETING,
			false,
			{ rows: [profile(WES, "visitor")], brought: [] },
		);
		expect(screen.queryByTestId("visiting-toastmasters")).toBeNull();
		const lost = screen.getByRole("heading", { name: /^Lost/ });
		expect(lost.textContent).toMatch(/1$/);
		const prospects = screen.getByRole("heading", { name: /^Prospects/ });
		expect(prospects.textContent).toMatch(/0$/);
		expect(screen.getByText("Wes Lost")).toBeTruthy();
	});
});
