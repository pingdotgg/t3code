import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useGT } from "gt-react";
import { use, useSyncExternalStore } from "react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { isPageInView, subscribePageInView } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useThreadProjection } from "../../state/entities";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  deriveThreadTokenRate,
  formatElapsedDuration,
  formatTokenRate,
  tokenRateBarPercent,
} from "./ThreadDetailsTokenRate.logic";
import { UsageRow } from "./ThreadDetailsUsage";

/** Live or last-turn token generation throughput for the active thread. */
export function ThreadDetailsTokenRate({
  environmentId,
  threadId,
  isServerThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly isServerThread: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const hiddenThread = use(HiddenThreadContext);
  const view = useOwnerWindow();
  const inView = useSyncExternalStore(
    (listener) => subscribePageInView(listener, view),
    () => isPageInView(view),
  );
  const active = isServerThread && !hiddenThread && inView;
  const thread = useThreadProjection(active ? { environmentId, threadId } : null);
  const reading = deriveThreadTokenRate(thread?.projection);
  if (reading === null) return null;

  const formattedRate = formatTokenRate(reading.tokensPerSecond, reading.estimated);
  const formattedTokens = reading.outputTokens.toLocaleString(locale);
  const formattedDuration = formatElapsedDuration(reading.durationMs);
  const formattedTotalDuration =
    reading.totalDurationMs !== null ? formatElapsedDuration(reading.totalDurationMs) : null;

  const description = [
    reading.estimated
      ? gt`Estimated ${{ tokens: formattedTokens }} output tokens`
      : gt`${{ tokens: formattedTokens }} output tokens`,
    gt`Duration: ${{ duration: formattedDuration }}`,
  ];

  return (
    <ThreadDetailsSection
      headingId="thread-details-token-rate-heading"
      title={gt`Token speed`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "token speed row label" })`Speed`}
          fill={tokenRateBarPercent(reading.tokensPerSecond)}
          tone={null}
          muted={!reading.streaming}
          value={formattedRate}
          ariaValue={formattedRate}
          description={description}
          tooltip={
            <>
              <span className="text-foreground">
                {reading.streaming
                  ? gt`Live speed: ${{ rate: formattedRate }}`
                  : gt`Last turn speed: ${{ rate: formattedRate }}`}
              </span>
              <span className="text-muted-foreground">
                {reading.estimated
                  ? gt`Output: ~${{ tokens: formattedTokens }} tokens (estimated)`
                  : gt`Output: ${{ tokens: formattedTokens }} tokens`}
              </span>
              {reading.reasoningTokens !== null ? (
                <span className="text-muted-foreground">
                  {gt`Reasoning: ${{ tokens: reading.reasoningTokens.toLocaleString(locale) }} tokens`}
                </span>
              ) : null}
              <span className="text-muted-foreground">
                {formattedTotalDuration !== null
                  ? gt`Generation: ${{ duration: formattedDuration }} (${{ total: formattedTotalDuration }} total)`
                  : gt`Duration: ${{ duration: formattedDuration }}`}
              </span>
            </>
          }
        />
      </div>
    </ThreadDetailsSection>
  );
}
