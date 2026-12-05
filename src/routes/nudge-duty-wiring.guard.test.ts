// The route→surface wiring for duty-aware nudge drafts (#667).
//
// `nudge.test.ts` proves the builder, `nudge-duty-wiring.test.tsx` proves each
// component passes what it is given. Neither can see this route: mounting it
// needs a QueryClientProvider, the identity gate, the minutes query and the
// whole agenda, which is why every derivation it holds is guarded by a source
// grep here — the same reason, and the same shape, as the two
// `attendance-*-wiring.guard.test.ts` files beside it.
//
// The gap this closes is specific and wide: `dutiesByMemberId`,
// `personalNudgeBase` and the agenda's `personalNudgeBase` are all OPTIONAL
// props with silent defaults, so deleting any one of them from the route
// typechecks, renders, and ships the pre-#667 draft with every component suite
// green. There is nothing to throw and nobody to notice except the member who
// gets the message.
//
// COMMENT-BLIND (`readSource`): every assertion is of the "this pattern must BE
// present" form, and this file quotes the patterns it looks for — a raw read
// would pass on a commented-out wiring. See `src/test/guard-source.ts`.
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";

const ROUTE = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"./club.$clubId.meeting.$meetingId.tsx",
);

describe("duty-aware nudge route wiring (#667)", () => {
	const src = readSource(ROUTE);

	// Both call sites are windowed, for the reason the sibling guard measured:
	// <MeetingAgenda> and <MeetingAttendancePanel> take same-named props, so a
	// whole-file `toContain` stays green when a prop is cleanly SWAPPED between
	// them — matched at the other component's tag.
	//
	// BOUNDED, not merely anchored. `indexOf` returns -1 for a missing `/>`, and
	// `slice(at, -1)` is not an empty window — it runs to EOF, which silently
	// turns every positional assertion below into the whole-file match this
	// windowing exists to avoid. That is loose in the FALSE-PASS direction, so
	// the closing offset is computed once here and asserted before anything
	// reads the slice.
	const tagWindow = (tag: string) => {
		const at = src.indexOf(tag);
		const end = at === -1 ? -1 : src.indexOf("/>", at);
		return { at, end, props: end > at ? src.slice(at, end) : "" };
	};
	const panel = tagWindow("<MeetingAttendancePanel");
	const agenda = tagWindow("<MeetingAgenda");
	const panelProps = panel.props;
	const agendaProps = agenda.props;

	it("finds both call sites, and each window stops at its own tag", () => {
		// Without this, a renamed element or a lost `/>` makes a window empty or
		// file-long and turns every `toContain` below into a failure whose
		// message says nothing about the cause — or, worse, into a pass.
		for (const [name, w] of [
			["<MeetingAttendancePanel", panel],
			["<MeetingAgenda", agenda],
		] as const) {
			expect(
				w.at,
				`expected a ${name} … /> call site in the route`,
			).toBeGreaterThan(-1);
			expect(
				w.end,
				`expected ${name} to be self-closing (\`/>\`), so its window has an end`,
			).toBeGreaterThan(w.at);
			expect(
				w.props.length,
				`expected a non-empty ${name} window`,
			).toBeGreaterThan(0);
		}
		// And each window holds ONE component's props. The two tags are the
		// thing a runaway slice would swallow, and swallowing is what makes a
		// swapped prop pass.
		expect(panelProps).not.toContain("<MeetingAgenda");
		expect(agendaProps).not.toContain("<MeetingAttendancePanel");
	});

	it("builds the rail's duty map with the extracted, unit-tested function", () => {
		// The WHOLE statement, not just the function name. Two arguments are
		// load-bearing and both are silent when wrong:
		//
		//  - `slots` UNFILTERED, like `buildPanelRoleMap(slots)` beneath it. A
		//    filtered argument still produces a plausible map, missing exactly
		//    the members whose rows the filter dropped.
		//  - `meeting`, which carries `theme` and `wordOfTheDay`. Passing `{}`
		//    typechecks (every `DutyContext` field is optional) and makes every
		//    duty outstanding forever — the draft then chases a Toastmaster about
		//    a theme the club set a week ago, which is the exact failure #667
		//    calls "suppression is the requirement, not a nicety".
		expect(src).toContain(
			"const nudgeDutiesByMemberId = outstandingDutiesByMember(slots, meeting);",
		);
	});

	it("builds the rail's evaluator map from the UNFILTERED slots (#1163)", () => {
		// Same first-slot-wins rule, and the same reason for the unfiltered
		// argument, as the duty map above. `evaluating` is optional down the whole
		// chain, so a deleted statement still typechecks and the rail quietly
		// drafts "you're our Evaluator" again.
		expect(src).toContain(
			"const nudgeEvaluatingByMemberId = evaluatingByMember(slots);",
		);
	});

	it("keeps the personal link's three parts pointing at THIS club and meeting", () => {
		// `clubId` is the club's URL segment and `urlKey` the meeting's; the
		// route also holds `meeting.clubId` (a uuid) and `meeting.id`, either of
		// which builds a URL that resolves to nothing the reader can use.
		// Whitespace-collapsed because the formatter owns the line breaks.
		expect(src.replace(/\s+/g, " ")).toContain(
			"const nudgePersonalBase = { origin: nudgeOrigin, clubId, meetingKey: urlKey, };",
		);
	});

	it("leaves the public share link pointing at the public meeting page", () => {
		// The role-less `attendance` / `arriving` drafts ask about the MEETING, so
		// they keep this link — #667 changes what the ROLE arms link to and
		// nothing else. Repointing `nudgeShareUrl` at `/me` would silently give
		// every "are you coming?" draft a personal page with no `?as=` on it.
		expect(src).toContain(
			"const nudgeShareUrl = `${nudgeOrigin}/club/${clubId}/meeting/${urlKey}`;",
		);
	});

	it("hands the rail its duty map and its link base", () => {
		// BARE names, not the agenda's `effectiveCanManage ? … : null` form: the
		// panel only ever mounts for someone who runs the meeting, and copying
		// the guarded expression here would strip the clause and the link out of
		// every draft the rail sends.
		expect(panelProps).toContain("dutiesByMemberId={nudgeDutiesByMemberId}");
		expect(panelProps).toContain("personalNudgeBase={nudgePersonalBase}");
	});

	it("hands the rail its evaluator map (#1163)", () => {
		// Windowed to the panel's own tag, like the two above: the agenda reads
		// `slot.evaluates` off its rows and takes no such prop.
		expect(panelProps).toContain(
			"evaluatingByMemberId={nudgeEvaluatingByMemberId}",
		);
		expect(agendaProps).not.toContain("evaluatingByMemberId");
	});

	it("hands the agenda the link base, gated like its share link", () => {
		// <MeetingAgenda> renders for plain members too, so this follows
		// `shareUrl` rather than the rail's bare form.
		// Whitespace-blind: the agenda now sits inside a tab panel, so the
		// formatter wraps the prop at a deeper indent (#1582); the prop is unchanged.
		expect(agendaProps.replace(/\s+/g, "")).toContain(
			"personalNudgeBase={effectiveCanManage?nudgePersonalBase:null}",
		);
	});
});

describe("per-task nudge links reach both confirm call sites (#1688)", () => {
	// The route only hands down `personalNudgeBase`; the two components build the
	// `personalUrl` for a confirm draft, so `dutyUrls` is built beside it. A
	// deleted `dutyUrls` still typechecks (optional) and ships the old draft.
	const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
	const panel = readSource(
		resolve(root, "components/club/meeting-attendance-panel.tsx"),
	);
	const agenda = readSource(
		resolve(root, "components/agenda/meeting-agenda.tsx"),
	);
	const buttons = readSource(
		resolve(root, "components/club/nudge-buttons.tsx"),
	);

	// protects=the attendance rail's confirm draft carrying per-task links;
	// fails_when=the dutyUrls line is deleted or built from another member's id;
	// no_claim=that the draft text uses them (nudge.test.ts).
	it("the rail builds dutyUrls for its confirm draft from the member's own id", () => {
		expect(panel.replace(/\s+/g, " ")).toContain(
			"dutyUrls: personalNudgeBase ? dutyNudgeUrls(personalNudgeBase, m.id, duties ?? []) : undefined",
		);
	});

	// protects=the agenda card's confirm draft carrying per-task links, for a
	// member holder only; fails_when=dutyUrls is dropped or built for a guest;
	// no_claim=that the draft text uses them (nudge.test.ts).
	it("the agenda card builds dutyUrls for a MEMBER holder only", () => {
		expect(agenda.replace(/\s+/g, "")).toContain(
			"dutyUrls={holderMemberId&&personalNudgeBase?dutyNudgeUrls(personalNudgeBase,holderMemberId,outstandingDutiesForSlot(slot,meeting),):undefined}",
		);
	});

	// protects=NudgeButtons forwarding dutyUrls into the draft input;
	// fails_when=the forwarding line is deleted (optional prop, still typechecks);
	// no_claim=the value's content (the two call-site tests above).
	it("NudgeButtons passes dutyUrls into the draft next to personalUrl", () => {
		expect(buttons).toContain("dutyUrls: props.dutyUrls,");
	});
});
