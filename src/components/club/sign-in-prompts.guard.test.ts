// "Sign in to …" guard (#1863).
//
// protects=a dead-end sentence that a picked member could have tapped: every
//   "Sign in to …" string in the club, agenda and club-route UI is either the
//   `lead` attribute of a `SignInPrompt` / `OneTapSignIn`, or one of the
//   pinned (file, exact string, count) entries below, each with its reason.
// fails_when=a bare "Sign in to …" is added to a covered file as a string
//   literal, a template's text or JSX text (also when it is split across lines
//   or JSX expressions), or a pinned string appears more often than pinned or
//   not at all (a stale pin).
// no_claim=that a `lead` is actually rendered for a picked member (the
//   component tests of each site say so), that a string assembled at run time
//   from pieces in different variables is caught, or that lower-case "sign in
//   to" prose is (only the capitalised sentence a button replaces is looked
//   for). A comment can never cause a failure or an escape: this reads the
//   TypeScript syntax tree, not lines.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = resolve(fileURLToPath(import.meta.url), "../../..");
const LITERAL = "Sign in to";
const LEAD_TAGS = new Set(["SignInPrompt", "OneTapSignIn"]);

/** Every place the sentence may appear outside a `lead`, and why. */
const PINNED: { file: string; text: string; count: number; why: string }[] = [
	{
		file: "components/club/season-grid.tsx",
		text: "Sign in to say you can make it after all",
		count: 1,
		why: "CHIP_SIGN_IN_TITLE: the declined chip's tooltip, and the lead of the grid's one prompt. A tooltip cannot hold a control, and the chip is not a button.",
	},
];

interface Hit {
	text: string;
	line: number;
}

function sourceFilesUnder(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return sourceFilesUnder(path);
		return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
	});
}

function coveredFiles(): string[] {
	return [
		...sourceFilesUnder(join(SRC, "components/club")),
		...sourceFilesUnder(join(SRC, "components/agenda")),
		...readdirSync(join(SRC, "routes"))
			.filter((name) => name.startsWith("club."))
			.map((name) => join(SRC, "routes", name))
			.flatMap((path) =>
				statSync(path).isDirectory()
					? sourceFilesUnder(path)
					: /\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)
						? [path]
						: [],
			),
	];
}

// Stands in for a JSX expression whose text is not known statically.
const OPAQUE = "\uE000";
const collapse = (s: string) => s.replace(/\s+/g, " ").trim();

/** Is `node` (a string, a template or JSX text) the value of a `lead` attribute
 *  on a SignInPrompt / OneTapSignIn? Anything else, a `lead` on another
 *  component included, is not. */
function isLeadOfPrompt(node: ts.Node): boolean {
	let cur: ts.Node | undefined = node.parent;
	while (
		cur &&
		(ts.isJsxExpression(cur) ||
			ts.isTemplateExpression(cur) ||
			ts.isTemplateSpan(cur) ||
			ts.isParenthesizedExpression(cur))
	) {
		cur = cur.parent;
	}
	if (!cur || !ts.isJsxAttribute(cur) || cur.name.getText() !== "lead")
		return false;
	const element = cur.parent.parent; // JsxAttributes -> opening / self-closing
	return (
		(ts.isJsxOpeningElement(element) || ts.isJsxSelfClosingElement(element)) &&
		LEAD_TAGS.has(element.tagName.getText())
	);
}

/** Every sentence in `source` containing "Sign in to" that is not a lead. */
function signInSentencesOutsideLeads(source: string): Hit[] {
	const sf = ts.createSourceFile(
		"x.tsx",
		source,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TSX,
	);
	const hits: Hit[] = [];
	const lineOf = (n: ts.Node) =>
		sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
	const consider = (node: ts.Node, text: string) => {
		const t = collapse(text);
		if (t.includes(LITERAL) && !isLeadOfPrompt(node))
			hits.push({ text: t, line: lineOf(node) });
	};

	const visit = (node: ts.Node) => {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			// `<p>{"Sign in to x"}</p>` is counted once, as the element's text.
			const inChildren =
				ts.isJsxExpression(node.parent) &&
				(ts.isJsxElement(node.parent.parent) ||
					ts.isJsxFragment(node.parent.parent));
			if (!inChildren) consider(node, node.text);
		} else if (ts.isTemplateExpression(node)) {
			// Static pieces joined, so "Sign in to hand off ${x}" and a sentence cut
			// by a placeholder are both seen.
			consider(
				node,
				[node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(
					" ",
				),
			);
		} else if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
			// The children's text read as one string: "Sign in" / "to …" on two
			// lines, or around a `{" "}`, is one sentence.
			const joined = node.children
				.map((c) =>
					ts.isJsxText(c)
						? c.text
						: ts.isJsxExpression(c) &&
								c.expression &&
								(ts.isStringLiteral(c.expression) ||
									ts.isNoSubstitutionTemplateLiteral(c.expression))
							? c.expression.text
							: OPAQUE,
				)
				.join("");
			const t = collapse(joined.replace(new RegExp(OPAQUE, "g"), " "));
			if (t.includes(LITERAL) && !isLeadOfPrompt(node))
				hits.push({ text: t, line: lineOf(node) });
		}
		ts.forEachChild(node, visit);
	};
	visit(sf);
	return hits;
}

/** The offenders in one file: hits that are neither a lead nor within the
 *  pinned count, plus any pin that no longer matches what is there. */
function offendersIn(
	file: string,
	source: string,
	pins: typeof PINNED,
): string[] {
	const out: string[] = [];
	const remaining = new Map(
		pins.filter((p) => p.file === file).map((p) => [p.text, p.count]),
	);
	const seen = new Map<string, number>();
	for (const hit of signInSentencesOutsideLeads(source)) {
		// A pinned string is allowed up to its count; an enclosing element's text
		// that merely contains it is the same hit, not a second use.
		const pinned = [...remaining.keys()].find((t) => hit.text === t);
		if (pinned === undefined) {
			out.push(`${file}:${hit.line} ${hit.text}`);
			continue;
		}
		seen.set(pinned, (seen.get(pinned) ?? 0) + 1);
		if ((seen.get(pinned) ?? 0) > (remaining.get(pinned) ?? 0))
			out.push(`${file}:${hit.line} ${hit.text} (more than pinned)`);
	}
	for (const [text, count] of remaining)
		if ((seen.get(text) ?? 0) < count)
			out.push(`${file}: pin "${text}" x${count} found ${seen.get(text) ?? 0}`);
	return out;
}

describe("a 'Sign in to …' sentence is a one-tap lead or a pinned string (#1863)", () => {
	it("covers the club, agenda and club-route files", () => {
		const files = coveredFiles().map((f) => relative(SRC, f));
		expect(files).toContain("components/club/season-grid.tsx");
		expect(files).toContain("components/agenda/meeting-agenda.tsx");
		expect(files).toContain("routes/club.$clubId_.meeting.$meetingId.rsvp.tsx");
	});

	it("has no bare sentence in any covered file", () => {
		const offenders = coveredFiles().flatMap((file) =>
			offendersIn(relative(SRC, file), readFileSync(file, "utf8"), PINNED),
		);
		expect(offenders).toEqual([]);
	});

	it("every pin names a file that exists and gives a reason", () => {
		for (const pin of PINNED) {
			expect(statSync(join(SRC, pin.file)).isFile()).toBe(true);
			expect(pin.why.length).toBeGreaterThan(20);
		}
	});

	describe("self-test: each way the earlier line guard passed a bare sentence", () => {
		const bare = (src: string) => offendersIn("f.tsx", src, []);

		it("rejects a bare JSX string and a plain string", () => {
			expect(bare('<p className="x">Sign in to change it</p>')).toHaveLength(1);
			expect(bare('const t = "Sign in to change it";')).toHaveLength(1);
		});

		it("accepts the lead of a SignInPrompt or OneTapSignIn, plain or template", () => {
			expect(bare('<SignInPrompt lead="Sign in to change it" />')).toEqual([]);
			expect(
				bare("<OneTapSignIn lead={`Sign in to hand off ${role}`} />"),
			).toEqual([]);
		});

		it("rejects a `{/* sign-in-fallback */}` comment as an escape", () => {
			expect(
				bare("{/* sign-in-fallback */}\n<p>Sign in to change it</p>"),
			).toHaveLength(1);
		});

		it("rejects a trailing `// sign-in-fallback` as an escape", () => {
			expect(
				bare('const t = "Sign in to change it"; // sign-in-fallback'),
			).toHaveLength(1);
		});

		it("rejects a bare sentence beside a comment that mentions lead=", () => {
			expect(bare('// lead= \nconst t = "Sign in to change it";')).toHaveLength(
				1,
			);
			expect(
				bare('<p>Sign in to change it</p> // <X lead="a" />'),
			).toHaveLength(1);
		});

		it("rejects a `lead` on another component, and a sentence after it", () => {
			expect(bare('<Other lead="Sign in to change it" />')).toHaveLength(1);
			expect(
				bare('<SignInPrompt lead="ok" />\n<p lead="x">Sign in to z</p>'),
			).toHaveLength(1);
		});

		it("rejects a sentence split across JSX lines or expressions", () => {
			expect(bare("<p>\n\tSign in\n\tto change it\n</p>")).toHaveLength(1);
			expect(bare('<p>Sign in{" "}to change it</p>')).toHaveLength(1);
		});

		it("allows a pinned string once, and rejects a second use or a stale pin", () => {
			const pin = [
				{
					file: "f.tsx",
					text: "Sign in to change it",
					count: 1,
					why: "a long enough reason here",
				},
			];
			const one = 'const t = "Sign in to change it";';
			expect(offendersIn("f.tsx", one, pin)).toEqual([]);
			expect(offendersIn("f.tsx", `${one}\n${one}`, pin)).toHaveLength(1);
			expect(offendersIn("f.tsx", "const t = 1;", pin)).toHaveLength(1);
			// A pin is for its own file only.
			expect(offendersIn("g.tsx", one, pin)).toHaveLength(1);
		});
	});
});
