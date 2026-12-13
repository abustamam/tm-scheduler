import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

/**
 * protects=the club officer's connector runbook (`docs/claude-connector.md`)
 * naming every tool the server registers, and its "Reads or writes" cell for
 * the two values the registry alone decides;
 * fails_when=a tool is registered with no row in the "What you can ask" table
 * (removing `assign_roles`' row is the mutation check), a row names a tool that
 * is not registered, a tool has two rows, a row says `reads` while the tool's
 * `readOnlyHint` is not true (or the reverse), or a row not marked
 * `gives a confirm link` says `preview, then apply` while the tool's input
 * schema has no `planHash` key (or the reverse);
 * no_claim=the "Who" and "Good for" cells, nor the split between
 * `gives a confirm link` and `writes immediately`: review keeps those true. A
 * mention of a tool elsewhere in the doc does not count as a row.
 */
vi.mock("#/db", () => ({ db: {} }));

const { MCP_TOOLS } = await import("#/server/mcp/tools");

const DOC = readFileSync(
	new URL("../../../docs/claude-connector.md", import.meta.url),
	"utf8",
);

interface Row {
	name: string;
	writes: string;
}

function tableRows(): Row[] {
	const from = DOC.indexOf("\n## What you can ask");
	expect(from, "heading 'What you can ask' is missing").toBeGreaterThan(-1);
	const rest = DOC.slice(from + 1);
	const next = rest.indexOf("\n## ", 1);
	const section = next === -1 ? rest : rest.slice(0, next);
	const rows: Row[] = [];
	for (const line of section.split("\n")) {
		if (!line.startsWith("|")) continue;
		const cells = line
			.slice(1)
			.split(" | ")
			.map((c) => c.trim());
		const m = /^`([a-z_]+)`$/.exec(cells[0] ?? "");
		if (!m) continue;
		rows.push({
			name: m[1],
			writes: (cells[2] ?? "").replaceAll("*", "").trim(),
		});
	}
	return rows;
}

describe("docs/claude-connector.md tool table", () => {
	const rows = tableRows();

	it("has exactly one row for each registered tool", () => {
		const registered = MCP_TOOLS.map((t) => t.name);
		const named = rows.map((r) => r.name);
		const missing = registered.filter((n) => !named.includes(n)).sort();
		const unknown = named.filter((n) => !registered.includes(n)).sort();
		const duplicated = [
			...new Set(named.filter((n, i) => named.indexOf(n) !== i)),
		].sort();
		expect(
			{ missing, unknown, duplicated },
			"the table's Tool column must equal the registry",
		).toEqual({ missing: [], unknown: [], duplicated: [] });
		expect([...named].sort()).toEqual([...registered].sort());
	});

	it("a row says `reads` exactly when the tool is read-only", () => {
		const wrong = MCP_TOOLS.filter((t) => {
			const row = rows.find((r) => r.name === t.name);
			return (
				(row?.writes === "reads") !== (t.annotations.readOnlyHint === true)
			);
		}).map((t) => t.name);
		expect(wrong).toEqual([]);
	});

	it("a row not marked `gives a confirm link` says `preview, then apply` exactly when the input has planHash", () => {
		const wrong = MCP_TOOLS.filter((t) => {
			const row = rows.find((r) => r.name === t.name);
			if (!row || row.writes === "gives a confirm link") return false;
			const hasPlanHash = Object.hasOwn(t.config.inputSchema ?? {}, "planHash");
			return (row.writes === "preview, then apply") !== hasPlanHash;
		}).map((t) => t.name);
		expect(wrong).toEqual([]);
	});
});
