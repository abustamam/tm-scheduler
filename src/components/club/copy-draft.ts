// Clipboard helpers shared by the draft sheets (Lineup blast #1024, Meeting
// recap #1760). The app DRAFTS; a human sends: these copy text, nothing more.

import { toast } from "sonner";

export async function copyText(text: string, what: string) {
	try {
		await navigator.clipboard.writeText(text);
		toast.success(`${what} copied — paste it to share`);
	} catch {
		toast.error("Couldn't copy — your browser blocked clipboard access");
	}
}

/** Copy as rich text where the browser supports it, so a paste into Gmail or
 *  Outlook keeps the draft's formatting (the lineup blast's red open-roles
 *  line, the recap's headings); plain text otherwise. */
export async function copyRich(html: string, text: string, what: string) {
	try {
		if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write) {
			await navigator.clipboard.write([
				new ClipboardItem({
					"text/html": new Blob([html], { type: "text/html" }),
					"text/plain": new Blob([text], { type: "text/plain" }),
				}),
			]);
			toast.success(`${what} copied — paste it into your email`);
			return;
		}
	} catch {
		// fall through to plain text
	}
	await copyText(text, what);
}
