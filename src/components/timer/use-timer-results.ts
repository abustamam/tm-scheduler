// src/components/timer/use-timer-results.ts
//
// The saved-results list of `/timer` (#1695), kept on this device. Nothing is
// read during render: the server and the first client render are both
// "loading", and storage is read after mount.
//
// Every write re-reads storage first, so two open tabs add to one list instead
// of each overwriting the other with its own in-memory copy; a `storage` event
// refreshes the other tab's view.
import { useCallback, useEffect, useState } from "react";
import {
	appendResult,
	editResult,
	MAX_RESULTS,
	RESULTS_KEY,
	readResults,
	saveResults,
	type TimerResult,
} from "#/components/timer/timer-presets";

export const SAVE_FAILED = "Couldn't save on this device";
export const EVICTED = `Oldest result removed (${MAX_RESULTS} max).`;

export type ResultsStatus = "loading" | "ready" | "error";

export function useTimerResults() {
	const [results, setResults] = useState<TimerResult[]>([]);
	const [status, setStatus] = useState<ResultsStatus>("loading");
	const [notice, setNotice] = useState<string | null>(null);

	const refresh = useCallback(() => {
		const r = readResults();
		setResults(r.list);
		setStatus(r.ok ? "ready" : "error");
	}, []);

	useEffect(() => {
		refresh();
		const onStorage = (e: StorageEvent) => {
			if (e.key === null || e.key === RESULTS_KEY) refresh();
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [refresh]);

	const publish = (list: TimerResult[]) => {
		setResults(list);
		setStatus("ready");
	};

	/** Appends and writes. The error to show, or null; nothing on screen or in
	 *  storage changes unless the write took. */
	const add = (entry: TimerResult): string | null => {
		const { list, evicted } = appendResult(readResults().list, entry);
		if (!saveResults(list)) return SAVE_FAILED;
		publish(list);
		setNotice(evicted ? EVICTED : null);
		return null;
	};

	/** Renames and re-times one result, on a fresh read so another tab's writes
	 *  survive. The error to show, or null; nothing on screen or in storage
	 *  changes unless the write took. */
	const update = (
		id: string,
		input: { name: string; seconds: number | null },
	): string | null => {
		const edited = editResult(readResults().list, id, input);
		if (edited.error !== null) return edited.error;
		if (!saveResults(edited.list)) return SAVE_FAILED;
		publish(edited.list);
		setNotice(null);
		return null;
	};

	const remove = (id: string) => {
		const next = readResults().list.filter((r) => r.id !== id);
		if (!saveResults(next)) {
			setNotice(SAVE_FAILED);
			return;
		}
		publish(next);
		setNotice(null);
	};

	const clearAll = () => {
		if (!saveResults([])) {
			setNotice(SAVE_FAILED);
			return;
		}
		publish([]);
		setNotice(null);
	};

	return { results, status, notice, add, update, remove, clearAll };
}
