/**
 * Source guard: **every writer of `people.email` is named, and each one that a
 * club can reach carries its authority in the statement itself.**
 *
 * Since #907 (ADR-0029) the column is the Person's ONE address and the key a
 * sign-in binds on. Its writers are: the bind (which writes only an address a
 * magic link just proved); the club-side writers — the roster edit and the CSV
 * importer's fill — each of which may write ONLY while
 * nobody has signed in as the Person (`isNull(people.userId)`) and the club is
 * their sole holder (`soleHoldingClub(...)`), BOTH in the UPDATE's own WHERE;
 * and the superadmin/operator waivers. The history below is why it is
 * enforced by SHAPE.
 *
 * This replaces the enumeration `person-email-guard.guard.test.ts` held (#755).
 * That test existed because four different club-reachable paths wrote the
 * identity key and each needed the same blast-radius predicate; the predicate
 * was never the thing that was wrong, the LIST was, three review rounds running.
 * #756 removed the writers instead of guarding them, so the list is one entry
 * long. The claim is precisely: **a club-scoped actor cannot RE-KEY an existing
 * Person's address.** Creation still carries one — the matcher exempts a plain
 * INSERT on purpose, because `people.email` is also ADR-0008's dedupe hint — and
 * saying "cannot write the column at all" would be false in the same sentence
 * this file exists to make true.
 *
 * **The matcher is the part that has been wrong every time, so it is tested
 * too.** A first cut of THIS file keyed on the literal token `email` appearing
 * between `.update(people)` and its `.where(`, and review found three ways past
 * it — a SET passed as a variable, an update with no WHERE, and a raw
 * `db.execute(sql\`update people …\`)`. The importer's own line was
 * `.set(pdRest)` at the time, so restoring the exact cross-club write #756
 * removed would have left this test green. The rule now is SHAPE, not text: a
 * `people` update whose SET is anything other than an inline object literal is
 * unreviewable by scanning and is refused outright.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/** Everything the scan covers: all of `src/` and `scripts/`, recursively. */
const ROOTS = [
	join(import.meta.dirname, ".."),
	join(import.meta.dirname, "..", "..", "scripts"),
];
const SERVER_DIR = import.meta.dirname;

/** The single sanctioned writer, and the export that does it. */
const BINDER_FILE = "server/account-link-logic.ts";
const BINDER_FN = "bindVerifiedPerson";

/**
 * Writers that set `people.email` outside the bind, each keyed by the FUNCTION
 * that does it and carrying the number of write sites its file is allowed.
 * `fillMemberContact` is reachable by a club's own admin through the Easy-Speak
 * import (#1492; an officer with an open term is an effective admin there, and a
 * superadmin runs it too), so it carries the member-edit predicates in its
 * statement (#907), whoever calls it.
 *
 * Keyed per function and per COUNT on purpose: the test this one replaces waived
 * whole files, so a second `update(people).set({ email })` added anywhere inside
 * a waived file was silently exempt — the same over-capture shape, one level up.
 */
const WAIVERS: Array<{
	/** The file, keyed relative to `src/`. A file may carry SEVERAL waivers
	 *  (#1125: `guest-pipeline-logic.ts` has two), each held to its own
	 *  function's body and to its own `sites`. */
	file: string;
	fn: string;
	sites: number;
	reason: string;
	/** Its UPDATE must carry `isNull(people.userId)` in the statement itself. */
	requiresUnlinkedGuard?: boolean;
	/** A CLUB-side writer (#907): its UPDATE must also carry the sole-holder
	 *  predicate, `soleHoldingClub(...)`, in the statement itself. */
	requiresSoleHolder?: boolean;
	/** The member's own change (#1091): its UPDATE must carry
	 *  `eq(people.userId, …)` in the statement itself, so it can only ever
	 *  move the address of the Person bound to the confirming account. */
	requiresBoundToUser?: boolean;
	/** Convert's adopt of a PRISTINE guest Person (#1124): its UPDATE must carry
	 *  `pristineGuestPerson(` in the statement itself, which is the one definition
	 *  of "nobody has signed in, no membership, nothing it owns, no other guest row,
	 *  no roster-identity column, no removal on record". Contact is NOT one of its
	 *  conditions (#1125). It stands in for `isNull(people.userId)`: the function
	 *  holds it, and a source test below pins that it does. */
	requiresPristineGuestPerson?: boolean;
	/** An officer's edit of a GUEST's contact (#1125): its UPDATE must carry
	 *  `guestContactWritable(` in the statement itself, which is the one
	 *  definition of "nobody has signed in, no club holds them as a member, and
	 *  this club holds a guest row on them". It stands in for
	 *  `isNull(people.userId)` and `soleHoldingClub`, which are the MEMBER-side
	 *  rule (a guest row never counts as a holder); a source test below pins that
	 *  the function holds the unbound and no-membership arms. */
	requiresGuestContactWritable?: boolean;
}> = [
	// A member changing their OWN sign-in address (#1091, ADR-0030). The new
	// address was just proved by a link to its inbox; the write runs in the
	// same transaction that moves `user.email`.
	{
		file: "server/account-email-change-logic.ts",
		fn: "confirmEmailChange",
		sites: 1,
		reason:
			"the member's own verified change of sign-in address (#1091, ADR-0030), only on the Person bound to the confirming account",
		requiresBoundToUser: true,
	},
	// The officer's typo repair (#907). Club-reachable, so both predicates.
	{
		file: "server/members-logic.ts",
		fn: "applyMemberEdit",
		sites: 1,
		reason: "roster edit, unbound sole-holder Persons only",
		requiresUnlinkedGuard: true,
		requiresSoleHolder: true,
	},
	// Convert-to-member's adopt of a PRISTINE guest Person (#1124, ADR-0031; the
	// maintainer's option A of 2026-10-09). Club-reachable (an officer's click). The
	// Person is one the guest row names that nobody has signed in as, that holds no
	// membership, owns nothing, is named by no other guest row, carries no
	// roster-identity column and has no removal on record: the only kind of Person a
	// convert may adopt. Any other gets a fresh Person (an INSERT, which the matcher
	// exempts) and is left as it is. So the statement can only ever write a Person
	// nobody has a claim on. Since #1125 its email and phone are the Person's OWN,
	// written by a guest writer, so it re-writes them in their canonical spelling
	// rather than filling a blank; a guest's contact no longer says the Person was a
	// member's. It is the only writer whose Person has NO membership yet, so
	// `soleHoldingClub`, which demands a vouching membership, cannot be its
	// predicate; its predicate is `pristineGuestPerson(guestId)`, in the statement's
	// own WHERE, which reads false the moment the membership exists (so the UPDATE
	// runs before the membership insert) and which includes `user_id IS NULL`.
	{
		file: "server/guest-pipeline-logic.ts",
		fn: "applyConvertGuestToMember",
		sites: 1,
		reason:
			"convert adopts a PRISTINE guest Person, keeping the contact it carries; any other Person gets a fresh one (#1124, option A)",
		requiresPristineGuestPerson: true,
	},
	// An officer correcting a GUEST's contact (#1125, ADR-0031), written to the
	// Person the guest row names. Club-reachable. The Person owns their contact and
	// clubs are custodians until the person speaks for themselves, so the statement
	// carries `guestContactWritable(clubId)`: nobody has signed in as them, no club
	// holds them as a member, and THIS club holds a guest row on them. It is NOT
	// `soleHoldingClub`: a guest row is never a holder, so a guest row in another
	// club neither blocks this write nor is blocked by it. A write that matches no
	// row is a refusal, and the edit (the name too) rolls back.
	{
		file: "server/guest-pipeline-logic.ts",
		fn: "applyUpdateGuest",
		sites: 1,
		reason:
			"an officer's correction of a guest's contact, on guest-only unbound Persons their club holds a guest row on (#1125)",
		requiresGuestContactWritable: true,
	},
	// A guest merge filling the keeper Person's BLANK email from the absorbed,
	// guest-only Person it is about to delete (#1609). Club-reachable (an admin's
	// click). The UPDATE runs after the absorbed Person is gone, and carries
	// `guestContactWritable(clubId)` (nobody signed in as the keeper, no
	// membership, this club holds a guest row on it) AND `isNull(people.email)`
	// in its own WHERE: a stored address is never overwritten, and a member's or
	// signed-in Person is never written from a guest card.
	{
		file: "server/guest-merge-logic.ts",
		fn: "applyMergeGuests",
		sites: 1,
		reason:
			"fills a blank keeper-Person email from the absorbed guest-only Person (#1609)",
		requiresGuestContactWritable: true,
	},
	// A guest-book page filling a BLANK on a guest already on file (#1895), from
	// an admin's confirm click. Club-reachable. The UPDATE carries
	// `guestContactWritable(clubId)` and the blank test in its own WHERE: an
	// address on file is never overwritten, and a member's or signed-in Person is
	// never written from a paper page.
	{
		file: "server/guest-book-apply.ts",
		fn: "fillBlankGuestBookContact",
		sites: 1,
		reason:
			"fills a blank email on a guest-only unbound Person this club holds a guest row on, from the guest-book confirm page (#1895)",
		requiresGuestContactWritable: true,
	},
	// The anonymous guest book does NOT appear here since #1157: an address typed
	// without a session is a club's note on its own guest row (`guests.book_email`),
	// never a `people.email` write. `guest-book-email.guard.test.ts` holds that.
	// The CSV importer's fill-only address (#907). Club-reachable.
	{
		file: "server/import-members-logic.ts",
		fn: "importPeopleAndMembers",
		sites: 1,
		reason: "CSV fill of a blank address, unbound sole-holder Persons only",
		requiresUnlinkedGuard: true,
		requiresSoleHolder: true,
	},
	// The Easy-Speak importer's fill-only address (#1240). Reachable by a club
	// admin of that club as well as a superadmin (#1492), so it follows the
	// member-edit rule (#907) in its own statement: BOTH predicates below are
	// required, and the plan (`placeContacts`, `emailWritable`) mirrors them.
	{
		file: "server/history-import-logic.ts",
		fn: "fillMemberContact",
		sites: 1,
		reason:
			"Easy-Speak contact fill of a blank address, unbound sole-holder Persons only (#1240)",
		requiresUnlinkedGuard: true,
		requiresSoleHolder: true,
	},
	// A test fixture helper: never shipped, never reachable from the app. It
	// stands in for every fixture that used to write `members.email`.
	{
		file: "test/db.ts",
		fn: "setMemberEmail",
		sites: 1,
		reason: "test fixture helper, not shipped",
	},
	// The same, for a GUEST's contact, which is its Person's since #1125.
	{
		file: "test/db.ts",
		fn: "setGuestContact",
		sites: 1,
		reason: "test fixture helper, not shipped",
	},
	// The console repair for a club's FIRST admin, before anyone has signed in —
	// the bootstrap case, where no verified address exists yet. It carries
	// `isNull(people.userId)` in the same statement so a sign-in mid-edit cannot
	// leave a linked Person holding a typed address. NOT held to the sole-holder
	// rule: a superadmin is the one person who may repair a shared Person.
	{
		file: "server/onboarding-logic.ts",
		fn: "updateUnclaimedAdminEmail",
		sites: 1,
		reason: "superadmin console, first-admin bootstrap repair",
		// Its `admin.userId` check runs OUTSIDE the write's transaction, so under
		// READ COMMITTED a sign-in landing in that window would leave a LINKED
		// Person carrying a superadmin-typed address — from the one writer whose
		// waiver claims it is safe. The predicate has to be in the STATEMENT.
		//
		// Asserted on the SOURCE because the behaviour is unreachable from a test:
		// the pre-write check fires first for every state a test can construct, so
		// deleting `isNull(people.userId)` from the UPDATE left the whole suite
		// green. That was found by mutation, and this is the gate that replaces the
		// test which could not fail.
		requiresUnlinkedGuard: true,
	},
	// Merges two Person rows; only ever FILLS a null keeper address
	// (`keeper.email ?? absorbed.email`), never moves a set one.
	{
		file: "server/people-merge-logic.ts",
		fn: "mergePeople",
		sites: 1,
		reason: "superadmin merge, fill-only on the keeper",
	},
];

/** Every `.ts` source under `ROOTS`, recursively, excluding tests. */
function sources(): Array<{ key: string; text: string }> {
	const out: Array<{ key: string; text: string }> = [];
	const walk = (dir: string) => {
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			return; // `scripts/` may not exist in every checkout shape
		}
		for (const entry of entries) {
			const full = join(dir, entry);
			if (statSync(full).isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.endsWith(".ts") && !entry.endsWith(".tsx")) continue;
			if (entry.includes(".test.") || entry.endsWith(".d.ts")) continue;
			out.push({
				key: relative(join(SERVER_DIR, ".."), full),
				text: readFileSync(full, "utf8"),
			});
		}
	};
	for (const root of ROOTS) walk(root);
	return out;
}

/**
 * Strip line and block comments, so a `;` or the word `email` inside prose
 * cannot steer the scan. This repo writes very long comments — several of them
 * about this very column — so an un-stripped source is the likeliest way the
 * matcher lies, in either direction.
 */
function withoutComments(src: string): string {
	return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");
}

/**
 * The local binding for `#/db/schema`'s `people` export in this file, so an
 * aliased import (`import { people as p }`) cannot rename its way past the scan.
 * Defaults to `people` when there is no import to read.
 */
function peopleBinding(src: string): string {
	const alias = /import\s*\{[^}]*\bpeople\s+as\s+(\w+)/.exec(src);
	return alias?.[1] ?? "people";
}

/**
 * Write sites in `src` that RE-KEY `people.email`, matched by SHAPE.
 *
 * The rules, each earned by an evasion found in review:
 *   - **comments are stripped first.** The span used to end at the first `;`
 *     CHARACTER, so a semicolon in a trailing comment truncated the body before
 *     `.set(` was seen and the site vanished.
 *   - **the table is resolved through its local binding**, including a
 *     namespace qualifier or an `as` cast, so `schema.people`, `people as any`
 *     and an aliased import are all still the same table.
 *   - **a SET that is not an inline object literal is flagged outright** — a
 *     variable, a spread, a ternary. Scanning cannot read what it contains, and
 *     the production call site that mattered was exactly `.set(pdRest)`.
 *   - **an update with NO `.set(` we can read is flagged**, so a chain split
 *     across statements (`const q = db.update(people); q.set(...)`) is caught by
 *     the half that is visible.
 *   - **raw SQL is matched by its TEXT wherever it appears** — any template or
 *     string literal — rather than by the call that runs it, because
 *     `sql.raw(...)`, a hoisted fragment and `$client.query(...)` all evaded a
 *     scan anchored on `.execute(sql\`…\`)`.
 *   - **an UPSERT counts as a re-key.** `insert(people).onConflictDoUpdate({ set })`
 *     writes an EXISTING row, and `people.customer_id` is globally unique, so
 *     the importer upserting on it is the single most likely future writer.
 *
 * It deliberately does NOT flag a plain INSERT. Person CREATION still carries
 * the address — a fresh row is nobody's identity yet, and `people.email` is
 * ADR-0008's fallback dedupe key. The rule is about RE-KEYING a Person who
 * already exists.
 */
function emailWriteSites(source: string): string[] {
	const hits: string[] = [];
	const src = withoutComments(source);
	const table = peopleBinding(source);
	// `people`, `schema.people`, `people as any` — any of them, inside the call.
	const target = `(?:\\w+\\.)?${table}(?:\\s+as\\s+\\w+)?`;

	/**
	 * Judge one SET clause. `opener` differs by shape: a query builder writes
	 * `.set({…})`, drizzle's upsert writes `set: {…}` inside the conflict object.
	 * An opener that is present but whose argument is not a readable literal is
	 * flagged; an opener that is absent entirely is flagged too, because a chain
	 * split across statements leaves the write in the half we cannot see.
	 */
	const classifySet = (body: string, kind: string, opener: RegExp) => {
		const literalRe = new RegExp(`${opener.source}\\s*(\\{[\\s\\S]*?\\})`);
		const set = literalRe.exec(body);
		if (!set) {
			hits.push(
				opener.test(body)
					? `${kind} with a non-literal SET`
					: `${kind} whose SET could not be read`,
			);
			return;
		}
		const literal = set[1] ?? "";
		if (literal.includes("...")) {
			hits.push(`${kind} with a spread in its SET`);
			return;
		}
		if (/\bemail\b/.test(literal)) hits.push(`${kind} setting email`);
	};

	for (const m of src.matchAll(
		new RegExp(`\\.update\\(\\s*${target}\\s*\\)([\\s\\S]*?);`, "g"),
	)) {
		classifySet(m[1] ?? "", "update(people)", /\.set\(/);
	}

	// An upsert re-keys an existing row. Only the conflict branch matters, and it
	// spells its SET `set: {…}` rather than `.set(…)`.
	for (const m of src.matchAll(
		new RegExp(`\\.insert\\(\\s*${target}\\s*\\)([\\s\\S]*?);`, "g"),
	)) {
		const body = m[1] ?? "";
		if (/\.onConflictDoUpdate\(/.test(body)) {
			classifySet(body, "insert(people).onConflictDoUpdate", /\bset:/);
		}
	}

	// Raw SQL, by its text, wherever it is written. Schema-qualified too.
	for (const m of src.matchAll(
		/`([^`]*)`|"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'/g,
	)) {
		const text = m[1] ?? m[2] ?? m[3] ?? "";
		if (
			/update\s+(?:"?public"?\.)?"?people"?[\s\S]*\bset\b[\s\S]*\bemail\b/i.test(
				text,
			)
		) {
			hits.push("raw SQL update of people.email");
		}
	}

	return hits;
}

/**
 * The `update(people)` statements in `source` whose inline SET writes `email`,
 * comments stripped — what the per-waiver predicate checks read.
 */
function emailWriteStatements(source: string): string[] {
	const src = withoutComments(source);
	const out: string[] = [];
	for (const m of src.matchAll(/\.update\(\s*people\s*\)([\s\S]*?);/g)) {
		const body = m[1] ?? "";
		const set = /\.set\(\s*(\{[\s\S]*?\})/.exec(body)?.[1] ?? "";
		if (/\bemail\b/.test(set)) out.push(body);
	}
	return out;
}

/**
 * One top-level function's own source: from `function <fn>` to the closing `}` at
 * column 0 (the formatter indents everything inside). A file may hold several
 * waived writers, each with its own predicate, so a waiver is checked against ITS
 * function and never against a sibling that happens to be in the same file.
 * Empty when the function is not found.
 */
function functionBody(source: string, fn: string): string {
	const start = new RegExp(
		`(?:^|\\n)(?:export )?(?:async )?function ${fn}\\b`,
	).exec(source);
	if (!start) return "";
	const end = source.indexOf("\n}\n", start.index + 1);
	return source.slice(start.index, end === -1 ? undefined : end + 3);
}

/**
 * The matcher, against source it has never seen. A guard test that cannot be
 * shown to fail is a guard test nobody can trust, and this family has been wrong
 * in BOTH directions already: a file-level ancestor passed while a writer sat
 * unguarded beside a guarded sibling (#755), and its first run flagged the one
 * module that merely READ the column. The production files are all supposed to
 * pass, so they can never demonstrate either.
 */
describe("the matcher itself", () => {
	const flags = (src: string) => emailWriteSites(src).length;

	it("flags a write of the column", () => {
		expect(
			flags(`
				await db.update(people)
					.set({ email: typed })
					.where(eq(people.id, personId));
			`),
		).toBe(1);
	});

	it("flags a write that hides the column among other fields", () => {
		expect(
			flags(`
				await tx.update(people)
					.set({ name: row.name, email: row.email, phone: row.phone })
					.where(eq(people.id, personId));
			`),
		).toBe(1);
	});

	it("flags a SET whose argument is a VARIABLE", () => {
		// The shape that mattered: `import-members-logic` once read `.set(pdRest)`,
		// so putting the email back into that object would have restored the
		// removed cross-club writer with this test green.
		expect(
			flags(`
				const patch = { email: typed };
				await db.update(people).set(patch).where(eq(people.id, personId));
			`),
		).toBe(1);
	});

	it("flags a SET spread from another object", () => {
		expect(
			flags(`
				await db.update(people).set({ ...pd.set }).where(eq(people.id, id));
			`),
		).toBe(1);
	});

	it("flags an update with NO where clause at all", () => {
		expect(flags(`await db.update(people).set({ email: typed });`)).toBe(1);
	});

	it("flags a raw SQL update", () => {
		expect(
			flags("await db.execute(sql`update people set email = null`);"),
		).toBe(1);
	});

	it("does NOT flag a module that only MATCHES on the column", () => {
		expect(
			flags(`
				await db.update(people)
					.set({ userId })
					.where(sql\`lower(\${people.email}) = lower(\${account.email})\`);
			`),
		).toBe(0);
	});

	it("does NOT flag an INSERT that carries the column", () => {
		expect(
			flags("await tx.insert(people).values({ name, email, phone });"),
		).toBe(0);
	});

	it("does NOT flag an update of a DIFFERENT table", () => {
		expect(
			flags(
				`await db.update(members).set({ email }).where(eq(members.id, id));`,
			),
		).toBe(0);
	});

	// ---------------------------------------------------------------------
	// Derived from the matcher's OWN assumptions, not from the bug reports.
	// Each of these evaded the previous cut, whose self-tests covered only the
	// evasions review had already named — so the block confirmed yesterday's
	// fixes and probed nothing about today's matcher.
	// ---------------------------------------------------------------------

	it("flags an UPSERT that re-keys on conflict", () => {
		// `people.customer_id` is globally UNIQUE, so the CSV importer upserting on
		// it is the most likely way this column ever gets written again.
		expect(
			flags(
				`await db.insert(people).values({ name, email }).onConflictDoUpdate({ target: people.customerId, set: { email: typed } });`,
			),
		).toBe(1);
	});

	it("does NOT flag an upsert whose conflict branch leaves email alone", () => {
		expect(
			flags(
				`await db.insert(people).values({ name, email }).onConflictDoUpdate({ target: people.customerId, set: { name: row.name } });`,
			),
		).toBe(0);
	});

	it("is not fooled by a semicolon inside a comment", () => {
		expect(
			flags(
				"await db\n\t.update(people) // re-key; see #756\n\t.set({ email: typed })\n\t.where(eq(people.id, id));",
			),
		).toBe(1);
	});

	it("flags an update whose chain is split across statements", () => {
		expect(
			flags(
				"const q = db.update(people);\nawait q.set({ email: typed }).where(eq(people.id, id));",
			),
		).toBe(1);
	});

	it("flags a write through an ALIASED import", () => {
		expect(
			flags(
				`import { people as p } from "#/db/schema";\nawait db.update(p).set({ email: typed }).where(eq(p.id, id));`,
			),
		).toBe(1);
	});

	it("flags a write through a namespaced or cast table reference", () => {
		expect(
			flags(`await db.update(schema.people).set({ email: t }).where(x);`),
		).toBe(1);
		expect(
			flags(`await db.update(people as any).set({ email: t }).where(x);`),
		).toBe(1);
	});

	it("reads convert's adopt UPDATE as one email write carrying the pristine predicate (#1124)", () => {
		// The waiver for `applyConvertGuestToMember` holds the statement to one
		// token, and it can only do that if `emailWriteStatements` hands it the
		// whole statement: `.where(...)` and `.returning(...)` included, and the
		// phone-only statement beside it NOT counted, since its SET carries no email.
		const src = `
			const adopted = await tx
				.update(people)
				.set({ name, preferredName, email, phone })
				.where(
					and(eq(people.id, guestPersonId), pristineGuestPerson(input.guestId)),
				)
				.returning({ id: people.id });
			await tx
				.update(people)
				.set({ phone })
				.where(and(eq(people.id, personId), isNull(people.phone)));
		`;
		expect(emailWriteSites(src)).toEqual(["update(people) setting email"]);
		const stmts = emailWriteStatements(src);
		expect(stmts).toHaveLength(1);
		expect(stmts[0]).toMatch(/pristineGuestPerson\(/);
	});

	it("pristineGuestPerson itself carries the conditions the waiver leans on", () => {
		// The waiver names the predicate, not the conditions, so the function's own
		// source is what must hold them: unbound, no contact, and a membership test.
		const src = readFileSync(join(SERVER_DIR, "account-link-logic.ts"), "utf8");
		const fn =
			/export function pristineGuestPerson\(([\s\S]*?)\n}\n/.exec(src)?.[0] ??
			"";
		expect(fn, "pristineGuestPerson is gone or renamed").not.toBe("");
		expect(fn).toMatch(/isNull\(\s*people\.userId\s*\)/);
		expect(fn).toMatch(/\.from\(\s*holding\s*\)/);
		// Contact is deliberately NOT one of its conditions (#1125): a guest's own
		// email and phone are on its Person, so testing them would make every guest
		// with an address read as a former member and no convert would ever adopt.
		// The roster-identity columns and the removal arm are what remain.
		expect(withoutComments(fn)).not.toMatch(/people\.(email|phone)\b/);
		expect(fn).toMatch(/isNull\(\s*people\.customerId\s*\)/);
		expect(fn).toMatch(/releasedPersonSubquery\(\)/);
	});

	it("flags raw SQL however it is written or executed", () => {
		expect(
			flags("await db.execute(sql.raw(`update people set email = null`));"),
		).toBe(1);
		expect(
			flags(
				"const s = sql`update people set email = null`;\nawait db.execute(s);",
			),
		).toBe(1);
		expect(
			flags('await db.$client.query("update public.people set email = null");'),
		).toBe(1);
	});
});

describe("people.email writers (verified identity address)", () => {
	it("scans a non-trivial number of files", () => {
		// A scan that silently matched nothing would make every assertion below
		// vacuous — the exact way an enumeration stops being one.
		expect(sources().length).toBeGreaterThan(50);
	});

	it("is written only by the bind and the named waivers", () => {
		const offenders: string[] = [];
		for (const { key, text } of sources()) {
			if (WAIVERS.some((w) => w.file === key) || key === BINDER_FILE) continue;
			for (const hit of emailWriteSites(text)) offenders.push(`${key}: ${hit}`);
		}
		expect(
			offenders,
			`These files write people.email, the Person's one address and the key a ` +
				`sign-in binds on (#907). Every writer is named in WAIVERS; a club-side ` +
				`one must carry isNull(people.userId) AND soleHoldingClub(clubId) in ` +
				`its UPDATE's own WHERE. Add a waiver with a reason, or do not write it.`,
		).toEqual([]);
	});

	it("the one writer sets user_id in the SAME statement", () => {
		// The invariant that makes the column trustworthy, and the one a future
		// edit is most likely to break by "just updating the email here too":
		// `people.email` cannot move without the account link moving with it.
		const src = readFileSync(join(SERVER_DIR, "account-link-logic.ts"), "utf8");
		expect(emailWriteSites(src), "the binder should carry exactly one").toEqual(
			["update(people) setting email"],
		);
		const stmt = /\.update\(\s*people\s*\)([\s\S]*?);/.exec(src)?.[1] ?? "";
		expect(stmt, "the bind no longer sets user_id alongside email").toMatch(
			/userId:/,
		);
		expect(
			stmt,
			"the bind no longer refuses a Person that already holds an account",
		).toMatch(/isNull\(\s*people\.userId\s*\)/);
		expect(src, `${BINDER_FN} is gone or renamed`).toMatch(
			new RegExp(`function ${BINDER_FN}\\b`),
		);
	});

	it("the bind reads the verified address itself, never from a parameter", () => {
		// The name is the guarantee. If the address can arrive as an argument, a
		// third call site can label a typed string "verified" and every gate here
		// stays green — which is the whole defect, reintroduced by signature.
		const src = readFileSync(join(SERVER_DIR, "account-link-logic.ts"), "utf8");
		const signature =
			/export async function bindVerifiedPerson\(([\s\S]*?)\)\s*:/.exec(
				src,
			)?.[1] ?? "";
		expect(signature, "the bind takes an address from its caller").not.toMatch(
			/email/i,
		);
		expect(src).toMatch(/verifiedEmailFor\(input\.userId\)/);
	});

	it("the sign-in resolver refuses on ambiguity, not just on no-match", () => {
		// A SOURCE assertion because no behavioural test can hold this one, and that
		// was established by mutation rather than assumed: changing
		// `candidates.length !== 1` to `=== 0` leaves the whole suite green, because
		// arm 3 of the bind's WHERE independently refuses when two Persons carry the
		// address. Applying BOTH mutations together turns the two household tests
		// red, which is what proves the redundancy is real and symmetric.
		//
		// It is still worth gating: with the candidate count weakened, arm 3 becomes
		// the ONLY thing standing between a shared household address and one spouse
		// binding the other's Person — and a single point of failure on a takeover
		// is exactly what this file exists to prevent.
		const src = readFileSync(join(SERVER_DIR, "account-link-logic.ts"), "utf8");
		const fn =
			/export async function linkPersonToUser\(([\s\S]*?)\n}/.exec(src)?.[1] ??
			"";
		expect(fn, "linkPersonToUser is gone or renamed").not.toBe("");
		expect(
			fn,
			"the candidate count no longer refuses 2+ candidates — arm 3 of the bind " +
				"is then the only thing refusing a household takeover",
		).toMatch(/candidates\.length\s*!==\s*1/);
	});

	it("names every waiver, so a silent exemption cannot accrete", () => {
		const byKey = new Map(sources().map((s) => [s.key, s.text]));
		// A file may carry several waivers (#1125), so the file's TOTAL is the sum of
		// its waivers' sites, and each waiver is then held to its own function.
		const totals = new Map<string, number>();
		for (const w of WAIVERS) {
			totals.set(w.file, (totals.get(w.file) ?? 0) + w.sites);
		}
		for (const [key, total] of totals) {
			const text = byKey.get(key);
			expect(
				text,
				`${key} is waived but no longer exists — drop the waiver`,
			).toBeDefined();
			expect(
				emailWriteSites(text ?? ""),
				`${key} now has more people.email write sites than its waivers allow`,
			).toHaveLength(total);
		}
		for (const waiver of WAIVERS) {
			const key = waiver.file;
			const text = byKey.get(key) ?? "";
			expect(
				waiver.reason.length,
				`${key} has an empty waiver reason`,
			).toBeGreaterThan(10);
			expect(
				text,
				`${key}'s waiver names ${waiver.fn}, which is not in the file`,
			).toMatch(new RegExp(`function ${waiver.fn}\\b`));
			// Per-COUNT, not per-file: a second write site added to a waived file
			// would otherwise ride in on the first one's exemption. And per FUNCTION:
			// one file may now hold several writers with different predicates, so each
			// waiver is checked against its own function's body, never a sibling's.
			const body = functionBody(text, waiver.fn);
			expect(body, `${key}: ${waiver.fn}'s body could not be sliced`).not.toBe(
				"",
			);
			expect(
				emailWriteSites(body),
				`${waiver.fn} (${key}) has a different number of people.email write sites than its waiver says`,
			).toHaveLength(waiver.sites);

			// Every email-writing statement in the function, not merely the first
			// `update(people)` — `applyMemberEdit` writes the phone and the goes-by
			// name to the same table, and checking the first statement would check
			// the wrong one.
			const stmts = emailWriteStatements(body);
			if (
				waiver.requiresUnlinkedGuard ||
				waiver.requiresSoleHolder ||
				waiver.requiresBoundToUser ||
				waiver.requiresPristineGuestPerson ||
				waiver.requiresGuestContactWritable
			) {
				expect(
					stmts,
					`${key}: no readable people.email UPDATE to check`,
				).toHaveLength(waiver.sites);
			}
			for (const stmt of stmts) {
				if (waiver.requiresUnlinkedGuard) {
					expect(
						stmt,
						`${key}'s people.email write must carry isNull(people.userId) in the STATEMENT — ` +
							`a check outside the transaction is a TOCTOU, and no behavioural test can reach it`,
					).toMatch(/isNull\(\s*people\.userId\s*\)/);
				}
				if (waiver.requiresBoundToUser) {
					expect(
						stmt,
						`${key}'s people.email write must carry eq(people.userId, …) in the STATEMENT — ` +
							`a member may move only the address of the Person bound to their own account (#1091)`,
					).toMatch(/eq\(\s*people\.userId\s*,/);
				}
				if (waiver.requiresSoleHolder) {
					expect(
						stmt,
						`${key}'s people.email write must carry soleHoldingClub(...) in the STATEMENT — ` +
							`a club may change an address only while it is the Person's sole holder (#907)`,
					).toMatch(/soleHoldingClub\(/);
				}
				if (waiver.requiresPristineGuestPerson) {
					expect(
						stmt,
						`${key}'s people.email write must carry pristineGuestPerson(...) in the STATEMENT — ` +
							`a Person that was ever a member, signed in or owns history ` +
							`is not the guest's to re-key (#1124)`,
					).toMatch(/pristineGuestPerson\(/);
				}
				if (waiver.requiresGuestContactWritable) {
					expect(
						stmt,
						`${key}'s people.email write must carry guestContactWritable(...) in the STATEMENT — ` +
							`an officer may correct a guest's contact only while nobody has signed in as them, ` +
							`no club holds them as a member, and this club holds a guest row on them (#1125)`,
					).toMatch(/guestContactWritable\(/);
				}
			}
		}
	});

	it("guestContactWritable carries the arms the waivers lean on", () => {
		// The waivers name the predicate, not its conditions, so the function's own
		// source is what must hold them: unbound and no membership (through
		// `unboundGuestOnlyPerson`, which says both) and a guest row of THIS club.
		const src = readFileSync(join(SERVER_DIR, "account-link-logic.ts"), "utf8");
		const writable = withoutComments(functionBody(src, "guestContactWritable"));
		expect(writable, "guestContactWritable is gone or renamed").not.toBe("");
		expect(writable).toMatch(/unboundGuestOnlyPerson\(\)/);
		// ...and no past as a member: the arm that keeps a removed member's Person
		// (no membership, so it reads guest-only) from being rewritten through a card.
		expect(writable).toMatch(/noMemberHistory\(\)/);
		expect(writable).toMatch(/clubGuestRow\.clubId\s*,\s*clubId/);
		const unbound = withoutComments(
			functionBody(src, "unboundGuestOnlyPerson"),
		);
		expect(unbound).toMatch(/isNull\(\s*people\.userId\s*\)/);
		expect(unbound).toMatch(/notExists\(/);
		expect(unbound).toMatch(/\.from\(\s*holding\s*\)/);
		// It is deliberately NOT the member-side rule.
		expect(writable).not.toMatch(/soleHoldingClub/);

		const fillable = withoutComments(functionBody(src, "guestContactFillable"));
		expect(fillable, "guestContactFillable is gone or renamed").not.toBe("");
		expect(fillable).toMatch(/guestContactWritable\(\s*clubId\s*\)/);
		expect(fillable).toMatch(/ne\(\s*otherClubGuestRow\.clubId\s*,\s*clubId/);
		expect(fillable).toMatch(/noMemberHistory\(\)/);
		const history = withoutComments(functionBody(src, "noMemberHistory"));
		expect(history).toMatch(/releasedPersonSubquery\(\)/);
		expect(history).toMatch(/isNull\(\s*people\.customerId\s*\)/);
	});
});
