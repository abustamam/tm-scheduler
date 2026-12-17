/**
 * Wiring guard for the one-tap sign-in (#1863): the pages that pass an
 * identity to `showWriteError` mount a `SignInSheetHost`, and the meeting route
 * hands the personal strip what it needs.
 *
 * The pages import the db layer and cannot be rendered under vitest, so the
 * source is asserted (CLAUDE.md: a component tested through its props cannot
 * see a WRONG or MISSING prop).
 *
 * protects=a refused write's "Sign in" opens the sheet on each page, and the
 *   strip's "Sign in to change your answer." is a one-tap control with the
 *   right club, page and cancelled flag.
 * fails_when=a host mount is removed (the toast silently falls back to a
 *   /signin navigation), made conditional on a pick that does not exist yet
 *   (agenda, club index: the pick can be made during the click), or the route
 *   stops passing `clubId` / `meetingPath` / `cancelled` to the strip.
 * no_claim=that the host renders (sign-in-prompts.test.tsx does); the exact
 *   expression given to a prop other than the ones listed.
 */
import { describe, expect, it } from "vitest";
import { readSource } from "#/test/guard-source";
import { openingTag } from "#/test/jsx-tag";

const HOST = "<SignInSheetHost />";
const ALWAYS = [
	"src/components/agenda/meeting-agenda.tsx",
	"src/routes/club.$clubId.index.tsx",
];
const ANY = [
	"src/routes/club.$clubId_.meeting.$meetingId.rsvp.tsx",
	"src/components/club/personal-meeting-body.tsx",
];

describe("SignInSheetHost mounts (#1863)", () => {
	it.each([...ALWAYS, ...ANY])("%s mounts one", (file) => {
		const src = readSource(file);
		expect(src.split(HOST)).toHaveLength(2);
		expect(src).toMatch(
			/import \{[^}]*\bSignInSheetHost\b[^}]*\} from "#\/components\/club\/one-tap-sign-in"|from "\.\/one-tap-sign-in"/,
		);
	});

	// A pick can be made during the click (`requireIdentity`), so a host gated on
	// an identity would not exist when the refusal's toast is tapped.
	it.each(ALWAYS)("%s mounts it with no identity gate", (file) => {
		const src = readSource(file);
		const before = src.slice(0, src.indexOf(HOST)).trimEnd();
		expect(before.endsWith("?")).toBe(false);
		expect(before.endsWith("&&")).toBe(false);
	});
});

describe("the meeting route's strip wiring (#1863)", () => {
	const route = readSource("src/routes/club.$clubId.meeting.$meetingId.tsx");
	const tag = openingTag(route, "MeetingPersonalStrip");

	it("passes the club uuid and this page's path", () => {
		expect(tag).toMatch(/clubId=\{clubUuid\}/);
		expect(tag).toMatch(
			/meetingPath=\{`\/club\/\$\{clubId\}\/meeting\/\$\{urlKey\}`\}/,
		);
	});

	it("passes whether the meeting is cancelled", () => {
		expect(tag).toMatch(/cancelled=\{cancelled\}/);
	});
});
