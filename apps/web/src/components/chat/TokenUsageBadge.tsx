import { CoinsIcon } from "lucide-react";
import { type ContextWindowSnapshot, formatContextWindowTokens } from "~/lib/contextWindow";
import { HeaderStatBadge } from "./HeaderStatBadge";
import { TokenUsageDetails } from "./TokenUsageDetails";
import { useFormattingLocale } from "../../i18n/I18nProvider";

export function TokenUsageBadge(props: { usage: ContextWindowSnapshot }) {
  const { usage } = props;
  const formattingLocale = useFormattingLocale();
  const tokens = formatContextWindowTokens(usage.threadTotalTokens, formattingLocale);

  return (
    <HeaderStatBadge
      ariaLabel={`Thread token usage ${tokens} tokens`}
      trigger={
        <>
          <CoinsIcon className="size-3" />
          <span>{tokens}</span>
        </>
      }
    >
      <TokenUsageDetails usage={usage} heading="Token usage" />
    </HeaderStatBadge>
  );
}
