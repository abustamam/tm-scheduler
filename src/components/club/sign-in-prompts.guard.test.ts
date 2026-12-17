// "Sign in to …" guard (#1863).
//
// protects=a dead-end sentence that a picked member could have tapped: every
//   "Sign in to …" string in the club, agenda and club-route UI is either the
//   `lead=` of a `SignInPrompt` / `OneTapSignIn`, or a fallback marked
//   `sign-in-fallback` that a guarded one-tap control stands in front of.
// fails_when=a bare "Sign in to …" is added to a covered file, so a picked
//   member meets a sentence (or a link to /signin) with no one-tap control.
// no_claim=that a `lead=` is actually rendered for a picked member (the
//   component tests of each site say so), or that a string built at run time
//   is caught; this reads raw source, line by line.
//
// "The offender list must be empty" shape, so it reads RAW source (see
// `#/test/guard-source`): a comment can only cause a false failure here, and
// comment-only lines are skipped by hand below.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = resolve(fileURLToPath(import.meta.url), "../../..");
const LITERAL = "Sign in to";

function sourceFilesIn(dir: string, keep: (name: string) => boolean): string[] {
	return readdirSync(dir)
		.filter(keep)
		.map((name) => join(dir, name))
		.filter((path) => statSync(path).isFile())
		.filter((path) => /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path));
}

function coveredFiles(): string[] {
	return [
		...sourceFilesIn(join(SRC, "components/club"), () => true),
		...sourceFilesIn(join(SRC, "components/agenda"), () => true),
		...sourceFilesIn(join(SRC, "routes"), (name) => name.startsWith("club.")),
	];
}

function isCommentLine(line: string): boolean {
	const t = line.trim();
	return (
		t.startsWith("//") ||
		t.startsWith("*") ||
		t.startsWith("/*") ||
		t.startsWith("{/*")
	);
}

/** The offending `file:line` pairs in `source`. */
function bareSignInSentences(source: string): number[] {
	const lines = source.split("\n");
	const offenders: number[] = [];
	lines.forEach((line, i) => {
		if (!line.includes(LITERAL) || isCommentLine(line)) return;
		const previous = lines[i - 1] ?? "";
		const allowed =
			line.includes("lead=") ||
			previous.includes("lead=") ||
			/sign-in-fallback/.test(lines.slice(Math.max(0, i - 3), i).join("\n"));
		if (!allowed) offenders.push(i + 1);
	});
	return offenders;
}

describe("a 'Sign in to …' sentence is a one-tap lead or a marked fallback (#1863)", () => {
	it("covers the club, agenda and club-route files", () => {
		const files = coveredFiles().map((f) => f.slice(SRC.length + 1));
		expect(files).toContain("components/club/season-grid.tsx");
		expect(files).toContain("components/agenda/meeting-agenda.tsx");
		expect(files).toContain("routes/club.$clubId_.meeting.$meetingId.rsvp.tsx");
	});

	it("has no bare sentence in any covered file", () => {
		const offenders = coveredFiles().flatMap((file) =>
			bareSignInSentences(readFileSync(file, "utf8")).map(
				(line) => `${file.slice(SRC.length + 1)}:${line}`,
			),
		);
		expect(offenders).toEqual([]);
	});

	// The `sign-in-fallback` comment is an escape hatch: any "Sign in to" within
	// three lines of it passes. So its uses are listed, and a new one fails here
	// until a person adds it (and says why) in review.
	it("the sign-in-fallback escape is used only where it is listed", () => {
		const users = coveredFiles()
			.filter((file) =>
				/^\s*\/\/ sign-in-fallback/m.test(readFileSync(file, "utf8")),
			)
			.map((file) => file.slice(SRC.length + 1));
		expect(users).toEqual(["components/club/season-grid.tsx"]);
	});

	it("rejects a bare string and accepts a lead or a marked fallback", () => {
		expect(
			bareSignInSentences('<p className="x">Sign in to change it</p>'),
		).toEqual([1]);
		expect(
			bareSignInSentences('<SignInPrompt lead="Sign in to change it" />'),
		).toEqual([]);
		expect(
			bareSignInSentences(
				'// sign-in-fallback: tooltip\nconst T = "Sign in to change it";',
			),
		).toEqual([]);
		expect(bareSignInSentences("// Sign in to change it")).toEqual([]);
	});
});
