import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `./setup-env` (imported by the setup for side effects) fills TEST_DATABASE_URL
// from the worktree's own file when it is unset, which would defeat the
// "no test database" case, so it is mocked out; its job is not under test here.
// The tests save and restore every env var they touch.

const TEST_URL = "postgresql://test-user@127.0.0.1:1/global_setup_unit";
const KEYS = ["TEST_DATABASE_URL", "DATABASE_URL"] as const;

const saved = new Map<string, string | undefined>();
const had = new Map<string, boolean>();

const state = vi.hoisted(() => ({
	context: undefined as Promise<unknown> | undefined,
	seenDuringInit: undefined as string | undefined,
	authLoaded: 0,
	dbLoaded: 0,
	end: undefined as undefined | (() => Promise<void>),
}));

vi.mock("./setup-env", () => ({}));
vi.mock("#/lib/auth", () => {
	state.authLoaded++;
	return {
		auth: {
			get $context() {
				state.seenDuringInit = process.env.DATABASE_URL;
				return state.context;
			},
		},
	};
});
vi.mock("#/db", () => {
	state.dbLoaded++;
	return { pool: { end: () => state.end?.() } };
});

beforeEach(() => {
	for (const k of KEYS) {
		had.set(k, Object.hasOwn(process.env, k));
		saved.set(k, process.env[k]);
	}
	vi.resetModules();
	state.authLoaded = 0;
	state.dbLoaded = 0;
	state.seenDuringInit = undefined;
	state.context = Promise.resolve({});
	state.end = async () => {};
});

afterEach(() => {
	for (const k of KEYS) {
		if (had.get(k)) process.env[k] = saved.get(k);
		else delete process.env[k];
	}
});

async function run(): Promise<void> {
	const { default: setup } = await import("./global-setup");
	await setup();
}

describe("global setup (#1762)", () => {
	it("does nothing without TEST_DATABASE_URL: imports neither module, env untouched", async () => {
		delete process.env.TEST_DATABASE_URL;
		process.env.DATABASE_URL = "keep-me";
		await run();
		expect(state.authLoaded).toBe(0);
		expect(state.dbLoaded).toBe(0);
		expect(process.env.DATABASE_URL).toBe("keep-me");
		expect(Object.hasOwn(process.env, "TEST_DATABASE_URL")).toBe(false);
	});

	it("points DATABASE_URL at the test URL during init and restores the previous value", async () => {
		process.env.TEST_DATABASE_URL = TEST_URL;
		process.env.DATABASE_URL = "previous-value";
		const end = vi.fn(async () => {});
		state.end = end;
		await run();
		expect(state.seenDuringInit).toBe(TEST_URL);
		expect(process.env.DATABASE_URL).toBe("previous-value");
		expect(end).toHaveBeenCalledTimes(1);
	});

	it("leaves DATABASE_URL unset (not the string 'undefined') when it was unset", async () => {
		process.env.TEST_DATABASE_URL = TEST_URL;
		delete process.env.DATABASE_URL;
		await run();
		expect(state.seenDuringInit).toBe(TEST_URL);
		expect(Object.hasOwn(process.env, "DATABASE_URL")).toBe(false);
	});

	it("rejects with the init error, still closes the pool and restores env", async () => {
		process.env.TEST_DATABASE_URL = TEST_URL;
		process.env.DATABASE_URL = "previous-value";
		const boom = new Error("init failed");
		state.context = Promise.reject(boom);
		state.context.catch(() => {});
		const end = vi.fn(async () => {});
		state.end = end;
		await expect(run()).rejects.toBe(boom);
		expect(end).toHaveBeenCalledTimes(1);
		expect(process.env.DATABASE_URL).toBe("previous-value");
	});

	it("a pool.end failure does not mask the init error", async () => {
		process.env.TEST_DATABASE_URL = TEST_URL;
		const boom = new Error("init failed");
		state.context = Promise.reject(boom);
		state.context.catch(() => {});
		state.end = async () => {
			throw new Error("end failed");
		};
		await expect(run()).rejects.toBe(boom);
	});
});
