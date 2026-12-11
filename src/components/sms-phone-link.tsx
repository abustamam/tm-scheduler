import { MessageSquareText } from "lucide-react";
import { smsHref } from "#/lib/preferred-contact";

/**
 * An icon-only `sms:` link that sits beside a `WhatsAppPhoneLink` (#1758).
 *
 * The visible phone number stays the WhatsApp link; this is the small second
 * door for a member who does not use WhatsApp. The draft opens BLANK, like
 * `WhatsAppPhoneLink`'s chat: these surfaces carry no role or meeting context.
 * No new tab: `sms:` hands off to the OS. Renders nothing for a digit-less
 * phone ("ask at church"), where `smsHref` returns null.
 */
export function SmsPhoneLink({
	phone,
	name,
}: {
	phone: string | null | undefined;
	name: string;
}) {
	const href = smsHref(phone);
	if (!href) return null;
	const label = `Text ${name} by SMS`;
	return (
		<a
			href={href}
			data-slot="sms-phone"
			title={label}
			aria-label={label}
			className="inline-flex items-center text-primary hover:underline"
		>
			<MessageSquareText className="size-3.5 shrink-0" aria-hidden />
		</a>
	);
}
