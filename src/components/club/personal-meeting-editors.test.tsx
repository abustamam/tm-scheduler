// @vitest-environment jsdom
//
// Render tests for the two focused duty editors (#666).
//
// These exist because the route files that mount them cannot be imported by
// vitest at all — `#/server/meetings` → `#/db` → "DATABASE_URL is not set" — so
// every branch below would otherwise be reachable by a source grep and nothing
// else. `personal-meeting-body.test.tsx` next door is the precedent, and
// supplies both patterns used here: `vi.mock` of the write seams, and the
// memory-router harness a `<Link>` needs.
//
// ## The two cases worth reading first
//
// 1. **A theme save must send NOTHING but the theme (#772).** `updateMeeting` is
//    a patch: an omitted field is left alone. This editor used to echo six
//    stored values back because the writer nulled what it was not given, and
//    since that echo was a page-load snapshot it reverted whatever another
//    officer had saved since. So the payload assertion below runs the other way
//    now — a field reappearing on this payload is that lost update returning.
// 2. **A key-NULL look-alike role is denied (#464).** "Toastmaster Assistant"
//    and "Grammarian Assistant" are exactly what `createClubRole` produces —
//    every club-invented role carries a NULL key — and both must be refused the
//    form, the same way `resolveMeetingAgendaAuthz` refuses them the write.
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("#/server/meetings", () => ({
	updateMeeting: vi.fn(async () => ({ clubId: "c1" })),
	updateWordOfTheDay: vi.fn(async () => ({ clubId: "c1" })),
	updateTableTopicsNotes: vi.fn(async () => ({ clubId: "c1" })),
}));

vi.mock("sonner", () => ({
	toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

const { toast } = await import("sonner");
const { updateMeeting, updateTableTopicsNotes, updateWordOfTheDay } =
	await import("#/server/meetings");
const { renderUnderMemoryRouter } = await import("#/test/router-harness");
const { PersonalTableTopicsEditor, PersonalThemeEditor, PersonalWordEditor } =
	await import("./personal-meeting-editors");

afterEach(cleanup);
beforeEach(() => vi.clearAllMocks());

const MEMBER = "33333333-3333-4333-8333-333333333333";
const OTHER = "44444444-4444-4444-8444-444444444444";

/** The stored meta on the rendered meeting. Each value is distinct so a payload
 *  that crosses two fields fails — and since #772 none of it may travel on a
 *  theme save at all. */
const STORED = {
	id: "22222222-2222-4222-8222-222222222222",
	// Comfortably in the future, so `isMeetingOver`'s day check is false whenever
	// this suite runs — no wall-clock time bomb.
	scheduledAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
	status: "scheduled",
	theme: "Old theme",
	location: "The Old Library, Room 5",
	// #731 — on the row the editor renders, and pointedly NOT on its payload.
	joinUrl: "https://zoom.us/j/1234567890",
	wordOfTheDay: "ineffable",
	wodDefinition: "too great to be expressed in words",
	wodExample: "an ineffable joy",
	notes: "Bring the spare timing lights",
	reminders: "Contest entries close Friday",
	tableTopicsNotes: "1. THE COMEBACK\nTell us your story.",
};

const slot = (
	roleName: string,
	roleKey: string | null,
	assigneeId: string,
) => ({
	roleName,
	roleKey,
	assigneeId,
});

const TMOD_SLOT = slot(
	"Toastmaster of the Day",
	"toastmaster_of_the_day",
	MEMBER,
);
const GRAMMARIAN_SLOT = slot("Grammarian", "grammarian", MEMBER);

type Props = Parameters<typeof PersonalThemeEditor>[0];

function props(over: Partial<Props> = {}): Props {
	return {
		clubId: "harbor-city",
		meetingId: "2026-09-15",
		meeting: { ...STORED },
		slots: [TMOD_SLOT],
		timezone: "America/Chicago",
		canManage: false,
		memberId: MEMBER,
		isSignedIn: false,
		onSaved: vi.fn(async () => {}),
		...over,
	};
}

const renderTheme = (over: Partial<Props> = {}) => {
	const p = props(over);
	return renderUnderMemoryRouter(<PersonalThemeEditor {...p} />).then(() => p);
};
const renderWord = (over: Partial<Props> = {}) => {
	const p = props({ slots: [GRAMMARIAN_SLOT], ...over });
	return renderUnderMemoryRouter(<PersonalWordEditor {...p} />).then(() => p);
};

/**
 * The payload each assertion reads. Throws rather than optional-chaining to
 * `undefined`: a payload assertion against a writer that was never called is
 * the vacuous pass this whole file exists to avoid.
 */
function payloadOf(mock: { mock: { calls: unknown[][] } }, name: string) {
	const call = mock.mock.calls[0];
	if (!call) throw new Error(`${name} was never called`);
	return (call[0] as { data: Record<string, unknown> }).data;
}
const themePayload = () => payloadOf(vi.mocked(updateMeeting), "updateMeeting");
const wordPayload = () =>
	payloadOf(vi.mocked(updateWordOfTheDay), "updateWordOfTheDay");

describe("PersonalThemeEditor — who is offered the form", () => {
	it("offers it to the meeting's self-asserted Toastmaster", async () => {
		await renderTheme();
		expect(screen.getByLabelText("Theme")).toBeTruthy();
		expect(screen.getByRole("button", { name: /save theme/i })).toBeTruthy();
	});

	it("offers it to a club officer who does not hold the TMOD slot", async () => {
		// The admin arm. `resolveMeetingAgendaAuthz` grants it, so telling them
		// otherwise would be a false denial on a capability they really have.
		await renderTheme({
			slots: [slot(TMOD_SLOT.roleName, TMOD_SLOT.roleKey, OTHER)],
			canManage: true,
			isSignedIn: true,
		});
		expect(screen.getByLabelText("Theme")).toBeTruthy();
	});

	it("refuses the meeting's Grammarian", async () => {
		await renderTheme({ slots: [GRAMMARIAN_SLOT] });
		expect(screen.queryByLabelText("Theme")).toBeNull();
		expect(screen.getByText(/only this meeting's toastmaster/i)).toBeTruthy();
	});

	it("refuses a member holding no relevant role", async () => {
		await renderTheme({
			slots: [
				slot("Timer", "timer", MEMBER),
				slot(TMOD_SLOT.roleName, TMOD_SLOT.roleKey, OTHER),
			],
		});
		expect(screen.queryByLabelText("Theme")).toBeNull();
	});

	// #464. Every club-invented role carries a NULL key, and the name fallback
	// matches the canonical name EXACTLY — never as a prefix.
	it("refuses a club-invented role whose NAME merely looks like the TMOD", async () => {
		await renderTheme({ slots: [slot("Toastmaster Assistant", null, MEMBER)] });
		expect(screen.queryByLabelText("Theme")).toBeNull();
		expect(screen.getByText(/only this meeting's toastmaster/i)).toBeTruthy();
	});

	it("still recognises the TMOD after the club RENAMES the role", async () => {
		// The key is the identity; the name is a label.
		await renderTheme({
			slots: [slot("MC", "toastmaster_of_the_day", MEMBER)],
		});
		expect(screen.getByLabelText("Theme")).toBeTruthy();
	});

	it("closes on a completed meeting, and says so instead of blaming the role", async () => {
		await renderTheme({ meeting: { ...STORED, status: "completed" } });
		expect(screen.queryByLabelText("Theme")).toBeNull();
		expect(screen.getByText(/this meeting is finished/i)).toBeTruthy();
		expect(screen.queryByText(/only this meeting's toastmaster/i)).toBeNull();
	});

	it("closes on a cancelled meeting even though its date is still ahead", async () => {
		await renderTheme({ meeting: { ...STORED, status: "cancelled" } });
		expect(screen.queryByLabelText("Theme")).toBeNull();
		expect(screen.getByText(/cancelled/i)).toBeTruthy();
	});

	it("always offers the way back, blocked or not", async () => {
		await renderTheme({ meeting: { ...STORED, status: "completed" } });
		const back = screen.getByRole("link", {
			name: /back to your meeting page/i,
		});
		expect(back.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-15/me",
		);
	});
});

describe("PersonalThemeEditor — the save", () => {
	it("prefills the stored theme", async () => {
		await renderTheme();
		expect((screen.getByLabelText("Theme") as HTMLInputElement).value).toBe(
			"Old theme",
		);
	});

	it("sends ONLY the theme — no field it is not editing (#772)", async () => {
		const p = await renderTheme();
		const input = screen.getByLabelText("Theme");
		await userEvent.clear(input);
		await userEvent.type(input, "New beginnings");
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));

		await waitFor(() => expect(updateMeeting).toHaveBeenCalledTimes(1));
		const data = themePayload();
		expect(data.theme).toBe("New beginnings");
		// The INVERSION of this file's original assertion, and the point of #772.
		// This editor used to echo six stored values back because the writer
		// nulled what it was not given; the echo was a page-load snapshot, so it
		// also reverted whatever another officer had saved in the meantime. A
		// patch writer means the right payload is the SMALL one, and a field
		// appearing here again is that lost update coming back.
		for (const field of [
			"location",
			"joinUrl",
			"wordOfTheDay",
			"wodDefinition",
			"wodExample",
			"notes",
			"reminders",
		]) {
			expect(
				(data as Record<string, unknown>)[field],
				`${field} must not ride along on a theme save`,
			).toBeUndefined();
		}
		expect(p.onSaved).toHaveBeenCalledTimes(1);
	});

	it("writes against the RESOLVED meeting uuid, never the URL segment", async () => {
		await renderTheme();
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(updateMeeting).toHaveBeenCalled());
		// The segment is a club-local date key and the writer validates a uuid, so
		// passing it would reject the save after the page rendered fine.
		expect(themePayload().meetingId).toBe(STORED.id);
	});

	it("says nothing about the time (#772)", async () => {
		await renderTheme();
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(updateMeeting).toHaveBeenCalled());
		// It used to resubmit the meeting's wall time, which `applyMeetingUpdate`
		// compared TO THE MINUTE for a caller who may not reschedule — so a
		// timezone or rounding slip here refused a theme save as an attempted
		// reschedule. Omitting it cannot read as a move.
		expect(themePayload().scheduledAt).toBeUndefined();
	});

	it("self-asserts the member id for an anonymous caller", async () => {
		await renderTheme();
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(updateMeeting).toHaveBeenCalled());
		expect(themePayload().selfMemberId).toBe(MEMBER);
	});

	it("STILL self-asserts for a signed-in caller — the session is not a grant", async () => {
		// This case previously asserted `toBeNull()`, and that was the bug rather
		// than the contract. `isSignedIn` comes from `publicShellDecision`, which
		// returns `shell: true` for ANY member of the club — not just an admin. So
		// nulling on it broke the exact person this feature is for: an ordinary
		// signed-in member holding this meeting's TMOD slot got the form rendered
		// (`runsMeeting` includes `isTmod`) and a permission error on Save.
		//
		// Sending it is not the forgeable input #396 removed, because nothing
		// trusts it: `resolveMeetingAgendaAuthz` runs the admin arm first without
		// reading it, and the self-assert arm verifies it against
		// `role_slots.assigned_member_id` before crediting it.
		await renderTheme({ isSignedIn: true });
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(updateMeeting).toHaveBeenCalled());
		expect(themePayload().selfMemberId).toBe(MEMBER);
	});

	it("does NOT hand back to the personal page when the write fails", async () => {
		// The tick is the receipt: returning after a failed save would show a
		// checklist that has not moved, with the error toast already gone.
		vi.mocked(updateMeeting).mockRejectedValueOnce(new Error("nope"));
		const p = await renderTheme();
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(updateMeeting).toHaveBeenCalled());
		expect(p.onSaved).not.toHaveBeenCalled();
	});
});

describe("PersonalWordEditor — who is offered the form", () => {
	it("offers it to the meeting's self-asserted Grammarian", async () => {
		await renderWord();
		expect(screen.getByLabelText("Word")).toBeTruthy();
	});

	it("offers it to the meeting's Toastmaster too", async () => {
		// `resolveWordOfTheDayAuthz` has three grant arms, and `canEditWod` alone
		// is the pure Grammarian's — reading it on its own denies the TMOD.
		await renderWord({ slots: [TMOD_SLOT] });
		expect(screen.getByLabelText("Word")).toBeTruthy();
	});

	it("offers it to a club officer holding neither slot", async () => {
		await renderWord({
			slots: [slot("Grammarian", "grammarian", OTHER)],
			canManage: true,
			isSignedIn: true,
		});
		expect(screen.getByLabelText("Word")).toBeTruthy();
	});

	it("refuses a member holding no relevant role", async () => {
		await renderWord({
			slots: [
				slot("Timer", "timer", MEMBER),
				slot("Grammarian", "grammarian", OTHER),
			],
		});
		expect(screen.queryByLabelText("Word")).toBeNull();
		expect(screen.getByText(/only this meeting's grammarian/i)).toBeTruthy();
	});

	it("refuses a club-invented role whose NAME merely looks like the Grammarian", async () => {
		await renderWord({ slots: [slot("Grammarian Assistant", null, MEMBER)] });
		expect(screen.queryByLabelText("Word")).toBeNull();
	});

	it("closes on a completed meeting", async () => {
		await renderWord({ meeting: { ...STORED, status: "completed" } });
		expect(screen.queryByLabelText("Word")).toBeNull();
		expect(screen.getByText(/this meeting is finished/i)).toBeTruthy();
	});
});

describe("PersonalWordEditor — the save", () => {
	it("prefills all three stored fields", async () => {
		await renderWord();
		expect((screen.getByLabelText("Word") as HTMLInputElement).value).toBe(
			STORED.wordOfTheDay,
		);
		expect(
			(screen.getByLabelText("Definition") as HTMLTextAreaElement).value,
		).toBe(STORED.wodDefinition);
		expect(
			(screen.getByLabelText("Example sentence") as HTMLTextAreaElement).value,
		).toBe(STORED.wodExample);
	});

	/** Retype one input, leaving the other two as they were seeded. */
	async function retype(label: string, value: string) {
		const input = screen.getByLabelText(label);
		await userEvent.clear(input);
		if (value) await userEvent.type(input, value);
		await userEvent.click(
			screen.getByRole("button", { name: /save word of the day/i }),
		);
		await waitFor(() => expect(updateWordOfTheDay).toHaveBeenCalledTimes(1));
		return wordPayload();
	}

	it("sends the changed word and OMITS the two fields nobody touched", async () => {
		// Inverted by #793, and the direction is the whole change. This used to
		// assert the untouched definition and example rode along, because
		// `applyWordOfTheDayUpdate` nulled what it was not given. They came off a
		// page-load snapshot, so that save wrote back an example the Toastmaster had
		// added since. The writer is a patch now: absent means leave it alone, and a
		// field reappearing here is that lost update returning.
		const p = await renderWord();
		const data = await retype("Word", "loquacious");
		expect(data.wordOfTheDay).toBe("loquacious");
		// `in`, not `toBeUndefined`: an absent key and a key holding `undefined`
		// read the same to the writer but not to a reader of this payload, and the
		// contract is that the editor SAYS NOTHING about a field it did not edit.
		expect("wodDefinition" in data).toBe(false);
		expect("wodExample" in data).toBe(false);
		expect(data.meetingId).toBe(STORED.id);
		expect(data.selfMemberId).toBe(MEMBER);
		expect(p.onSaved).toHaveBeenCalledTimes(1);
	});

	it("sends a blanked input as an explicit clear, not as silence", async () => {
		// The half a patch writer breaks if the form is not changed in the same
		// breath (#772's trap, hit here by #793): an officer clearing the example
		// means to clear it, and an omission now means the opposite.
		await renderWord();
		const data = await retype("Example sentence", "");
		expect("wodExample" in data).toBe(true);
		expect(data.wodExample).toBe("");
		expect("wordOfTheDay" in data).toBe(false);
	});

	it("treats a field retyped to what it already said as NOT an edit", async () => {
		// The difference between diffing the seed and flagging onChange, and the
		// reason it is the seed: a Grammarian who clicks into the definition,
		// retypes it identically and saves must not write that page-load value over
		// whatever is stored now.
		await renderWord();
		const data = await retype("Definition", STORED.wodDefinition);
		expect("wodDefinition" in data).toBe(false);
	});

	it("sends nothing but the identity fields when nothing was edited", async () => {
		await renderWord();
		await userEvent.click(
			screen.getByRole("button", { name: /save word of the day/i }),
		);
		await waitFor(() => expect(updateWordOfTheDay).toHaveBeenCalledTimes(1));
		expect(Object.keys(wordPayload()).sort()).toEqual([
			"meetingId",
			"selfMemberId",
		]);
	});

	it("trims what it does send", async () => {
		await renderWord();
		const data = await retype("Word", "  loquacious  ");
		expect(data.wordOfTheDay).toBe("loquacious");
	});

	it("does NOT hand back to the personal page when the write fails", async () => {
		vi.mocked(updateWordOfTheDay).mockRejectedValueOnce(new Error("nope"));
		const p = await renderWord();
		await userEvent.click(
			screen.getByRole("button", { name: /save word of the day/i }),
		);
		await waitFor(() => expect(updateWordOfTheDay).toHaveBeenCalled());
		expect(p.onSaved).not.toHaveBeenCalled();
	});
});

const TTM_SLOT = slot("Table Topics Master", "table_topics_master", MEMBER);
const renderTopics = (over: Partial<Props> = {}) => {
	const p = props({ slots: [TTM_SLOT], ...over });
	return renderUnderMemoryRouter(<PersonalTableTopicsEditor {...p} />).then(
		() => p,
	);
};
const topicsPayload = () =>
	payloadOf(vi.mocked(updateTableTopicsNotes), "updateTableTopicsNotes");
const NOTES_LABEL = "Table Topics notes";

describe("PersonalTableTopicsEditor — who is offered the form (#880)", () => {
	it("offers it to the meeting's self-asserted Table Topics Master", async () => {
		await renderTopics();
		expect(screen.getByLabelText(NOTES_LABEL)).toBeTruthy();
	});

	it("offers it to a renamed Table Topics Master, by key", async () => {
		await renderTopics({
			slots: [slot("Topicsmaster", "table_topics_master", MEMBER)],
		});
		expect(screen.getByLabelText(NOTES_LABEL)).toBeTruthy();
	});

	it("offers it to the meeting's Toastmaster", async () => {
		await renderTopics({ slots: [TMOD_SLOT] });
		expect(screen.getByLabelText(NOTES_LABEL)).toBeTruthy();
	});

	it("offers it to a club officer holding neither slot", async () => {
		await renderTopics({
			slots: [slot("Table Topics Master", "table_topics_master", OTHER)],
			canManage: true,
			isSignedIn: true,
		});
		expect(screen.getByLabelText(NOTES_LABEL)).toBeTruthy();
	});

	it("refuses a member holding no relevant role", async () => {
		await renderTopics({
			slots: [
				GRAMMARIAN_SLOT,
				slot("Table Topics Master", "table_topics_master", OTHER),
			],
		});
		expect(screen.queryByLabelText(NOTES_LABEL)).toBeNull();
		expect(
			screen.getByText(/only this meeting's table topics master/i),
		).toBeTruthy();
	});

	it("refuses a club-invented look-alike with a NULL key", async () => {
		await renderTopics({
			slots: [slot("Table Topics Master Assistant", null, MEMBER)],
		});
		expect(screen.queryByLabelText(NOTES_LABEL)).toBeNull();
	});

	it("closes on a completed meeting", async () => {
		await renderTopics({ meeting: { ...STORED, status: "completed" } });
		expect(screen.queryByLabelText(NOTES_LABEL)).toBeNull();
		expect(screen.getByText(/this meeting is finished/i)).toBeTruthy();
	});
});

describe("PersonalTableTopicsEditor — the save (#880)", () => {
	const save = async () => {
		await userEvent.click(
			screen.getByRole("button", { name: /save table topics/i }),
		);
		await waitFor(() =>
			expect(updateTableTopicsNotes).toHaveBeenCalledTimes(1),
		);
		return topicsPayload();
	};

	it("prefills the stored notes", async () => {
		await renderTopics();
		expect(
			(screen.getByLabelText(NOTES_LABEL) as HTMLTextAreaElement).value,
		).toBe(STORED.tableTopicsNotes);
	});

	it("sends the notes and the identity fields, and nothing else", async () => {
		const p = await renderTopics();
		const input = screen.getByLabelText(NOTES_LABEL);
		await userEvent.clear(input);
		await userEvent.type(input, "1. 🏆 THE COMEBACK{Enter}Tell us.");
		const data = await save();
		expect(Object.keys(data).sort()).toEqual([
			"meetingId",
			"selfMemberId",
			"tableTopicsNotes",
		]);
		expect(data.tableTopicsNotes).toBe("1. 🏆 THE COMEBACK\nTell us.");
		expect(data.meetingId).toBe(STORED.id);
		expect(data.selfMemberId).toBe(MEMBER);
		expect(updateMeeting).not.toHaveBeenCalled();
		expect(updateWordOfTheDay).not.toHaveBeenCalled();
		expect(p.onSaved).toHaveBeenCalledTimes(1);
	});

	it("sends a blanked field as an explicit clear", async () => {
		await renderTopics();
		await userEvent.clear(screen.getByLabelText(NOTES_LABEL));
		const data = await save();
		expect("tableTopicsNotes" in data).toBe(true);
		expect(data.tableTopicsNotes).toBe("");
	});

	it("omits the notes when nothing was edited", async () => {
		await renderTopics();
		const data = await save();
		expect(Object.keys(data).sort()).toEqual(["meetingId", "selfMemberId"]);
	});
});

// #1688: the "Saved" panel replaces the success toast and the return to /me.
describe("DutySavedPanel via the three editors (#1688)", () => {
	const LONG =
		"Unbelievablyloooooooooooooooooooooooooooooooooooooooooooooooooong";
	const buttons = () => ({
		agenda: screen.getByRole("link", { name: "See the agenda" }),
		back: screen.getByRole("link", { name: "Back to your page" }),
		change: screen.getByRole("button", { name: "Change it" }),
	});

	// protects=a member seeing lasting proof of a save, with the value and the
	// three next steps; fails_when=the panel is missing, names the wrong value,
	// links elsewhere, drops min-h-11, a success toast still fires, or the live
	// region swallows the buttons; no_claim=
	// layout (jsdom has none: the 375px check is a browser screenshot) and the
	// write itself (updateMeeting is a mock).
	it("theme: shows Saved, the value, three targets and no success toast", async () => {
		const p = await renderTheme();
		const input = screen.getByLabelText("Theme");
		await userEvent.clear(input);
		await userEvent.type(input, LONG);
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));

		await screen.findByRole("heading", { name: "Saved" });
		expect(
			screen.getByText(`Your theme \u201c${LONG}\u201d is on the agenda.`),
		).toBeTruthy();
		const { agenda, back, change } = buttons();
		expect(agenda.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-15",
		);
		expect(back.getAttribute("href")).toBe(
			"/club/harbor-city/meeting/2026-09-15/me",
		);
		for (const el of [agenda, back, change]) {
			expect(el.className).toContain("min-h-11");
		}
		// Only the "what was saved" line is the live region, not the buttons.
		const live = screen.getByRole("status");
		expect(live.textContent).toBe(
			`Your theme \u201c${LONG}\u201d is on the agenda.`,
		);
		expect(live.contains(agenda)).toBe(false);
		expect(toast.success).not.toHaveBeenCalled();
		expect(p.onSaved).toHaveBeenCalledTimes(1);
	});

	// protects=the escape hatch back to the form with the saved text; fails_when=
	// the form comes back with the page-load value or the panel never leaves;
	// no_claim=none beyond protects.
	it("theme: Change it returns to the form holding the saved value", async () => {
		await renderTheme();
		const input = screen.getByLabelText("Theme");
		await userEvent.clear(input);
		await userEvent.type(input, "Fresh start");
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await screen.findByRole("heading", { name: "Saved" });
		await userEvent.click(buttons().change);
		expect((screen.getByLabelText("Theme") as HTMLInputElement).value).toBe(
			"Fresh start",
		);
	});

	// protects=the Grammarian seeing what was saved, with the Word of the Day
	// named; fails_when=the line names the wrong field/value or a toast fires;
	// no_claim=the write itself (updateWordOfTheDay is a mock) or layout.
	it("word: shows the Word of the Day line", async () => {
		await renderWord();
		const input = screen.getByLabelText("Word");
		await userEvent.clear(input);
		await userEvent.type(input, "ebullient");
		await userEvent.click(
			screen.getByRole("button", { name: /save word of the day/i }),
		);
		await screen.findByRole("heading", { name: "Saved" });
		expect(
			screen.getByText(
				"Your Word of the Day \u201cebullient\u201d is on the agenda.",
			),
		).toBeTruthy();
		expect(toast.success).not.toHaveBeenCalled();
		expect(buttons().agenda).toBeTruthy();
	});

	// protects=the Saved panel never naming a Word of the Day the save did not
	// write (the member edited only the definition, so the form's word is a
	// page-load value another officer may have changed); fails_when=the panel
	// quotes the form's word when the patch omitted it; no_claim=the write
	// payload (the "OMITS" test above) or the panel's wording when the word was
	// edited or cleared.
	it("word: editing only the definition does not name the untouched word", async () => {
		await renderWord();
		const input = screen.getByLabelText("Definition");
		await userEvent.clear(input);
		await userEvent.type(input, "A new definition");
		await userEvent.click(
			screen.getByRole("button", { name: /save word of the day/i }),
		);
		await screen.findByRole("heading", { name: "Saved" });
		expect(wordPayload()).not.toHaveProperty("wordOfTheDay");
		expect(screen.getByRole("status").textContent).toBe(
			"Your Word of the Day is saved.",
		);
		expect(screen.queryByText(new RegExp(STORED.wordOfTheDay))).toBeNull();
	});

	// protects=the Table Topics Master seeing the save confirmed; fails_when=the
	// line is missing or a toast fires; no_claim=the notes' content or layout.
	it("topics: shows the Table Topics line", async () => {
		await renderTopics();
		await userEvent.click(
			screen.getByRole("button", { name: /save table topics/i }),
		);
		await screen.findByRole("heading", { name: "Saved" });
		expect(screen.getByText("Your Table Topics are saved.")).toBeTruthy();
		expect(toast.success).not.toHaveBeenCalled();
	});

	// protects=errors staying as they were: toast, form kept, no panel; fails_when=
	// the panel shows after a failed write; no_claim=none beyond protects.
	it("a failed save toasts the error, keeps the form and shows no panel", async () => {
		vi.mocked(updateMeeting).mockRejectedValueOnce(new Error("nope"));
		await renderTheme();
		await userEvent.click(screen.getByRole("button", { name: /save theme/i }));
		await waitFor(() => expect(toast.error).toHaveBeenCalledWith("nope"));
		expect(screen.queryByRole("heading", { name: "Saved" })).toBeNull();
		expect(screen.getByLabelText("Theme")).toBeTruthy();
	});
});
