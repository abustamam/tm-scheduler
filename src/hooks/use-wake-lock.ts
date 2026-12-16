import { useEffect, useRef } from "react";

/**
 * Hold the screen awake while `active` is true: a running clock (#729) or an
 * open slideshow (#1877).
 *
 * Feature-detected and silent on failure: `navigator.wakeLock` is partial on
 * Safari, and a surface whose browser does not support it must still work
 * rather than show an error. RELEASED when `active` goes false and on unmount —
 * a lock left held drains the phone for the rest of the evening, and these
 * surfaces are open for the whole meeting.
 *
 * The sentinel is kept in a ref rather than in state because releasing it must
 * not depend on a render happening: the unmount path runs in a cleanup, and by
 * then there is no render left.
 */
export function useWakeLock(active: boolean): void {
	const sentinel = useRef<{ release: () => Promise<void> } | null>(null);
	useEffect(() => {
		// Narrowed here rather than via a global type augmentation: the API is not
		// in this project's lib and a `declare global` for one optional field is a
		// larger claim than the one call site needs.
		const nav = navigator as Navigator & {
			wakeLock?: { request: (type: "screen") => Promise<WakeLockLike> };
		};
		let cancelled = false;
		const release = () => {
			const held = sentinel.current;
			sentinel.current = null;
			// `.catch` and not `await`: a release that rejects (the lock was already
			// dropped when the tab was hidden) is not an error any caller (the slideshow or the Timer) can act on.
			held?.release().catch(() => {});
		};
		if (!active || !nav.wakeLock) {
			release();
			return;
		}
		const wakeLock = nav.wakeLock;
		// At most one request in flight: a visible event that lands while one is
		// pending would otherwise take a second lock and orphan the first.
		let pending = false;
		const acquire = () => {
			if (pending) return;
			pending = true;
			wakeLock
				.request("screen")
				.then((lock) => {
					pending = false;
					// The request is async, so `active` may already have gone false — and
					// on a fast pause it does. Without this the lock is acquired AFTER the
					// cleanup ran and is never released.
					if (cancelled) {
						lock.release().catch(() => {});
						return;
					}
					sentinel.current = lock;
				})
				.catch(() => {
					pending = false;
				});
		};
		// The browser drops a screen lock when the page is hidden and does not
		// give it back, and `active` does not change, so this effect would not run
		// again: ask for it on every return to visible (#1784). The old sentinel is
		// released first because two visible events in a row (no hidden between
		// them) leave the first lock held, and overwriting `sentinel.current` with
		// a second one would orphan it. A no-op if the browser already dropped it.
		const onVisibility = () => {
			if (document.visibilityState !== "visible") return;
			release();
			acquire();
		};
		document.addEventListener("visibilitychange", onVisibility);
		acquire();
		return () => {
			cancelled = true;
			document.removeEventListener("visibilitychange", onVisibility);
			release();
		};
	}, [active]);
}

type WakeLockLike = { release: () => Promise<void> };
