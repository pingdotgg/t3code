import { useAtomValue } from "@effect/atom-react";
import { presentThreadTokenUsage } from "@t3tools/client-runtime/state/thread-token-usage";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatTokens } from "@t3tools/shared/usageFormat";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";

import { useFormattingLocale } from "../../i18n/I18nProvider";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { threadTokenUsageAtom } from "../../state/threadTokenUsage";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow } from "./ThreadDetailsUsage";

/** Tokens the thread and its subagents used, one row per model. The bars show each model's share. */
export function ThreadDetailsTokenUsage({ environmentId, threadId }: ScopedThreadRef) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const result = Option.getOrNull(
    AsyncResult.value(useAtomValue(threadTokenUsageAtom({ environmentId, input: { threadId } }))),
  );
  const usage = result && presentThreadTokenUsage(result, providers);
  if (!usage) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-token-usage-heading"
      title={gt`Token usage`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "token usage row label: all models" })`Tokens`}
          fill={null}
          tone={null}
          value={formatTokens(usage.totalTokens, locale)}
          tooltip={
            <span className="text-foreground">
              {gt`${{ tokens: usage.totalTokens.toLocaleString(locale) }} tokens`}
            </span>
          }
        />
        {usage.rows.map((row) => {
          const label = row.label ?? gt`Unknown model`;
          const cached = row.cachedInputTokens;
          return (
            <UsageRow
              key={row.model ?? ""}
              label={label}
              fill={row.percent}
              tone={null}
              muted
              value={formatTokens(row.totalTokens, locale)}
              description={[
                gt`Input: ${{ tokens: formatTokens(row.inputTokens, locale) }}`,
                ...(cached > 0
                  ? [
                      gt({
                        context: "input tokens read from the cache",
                      })`Cached: ${{ tokens: formatTokens(cached, locale) }}`,
                    ]
                  : []),
                gt`Output: ${{ tokens: formatTokens(row.outputTokens, locale) }}`,
              ]}
              tooltip={
                <>
                  <span className="text-foreground">{label}</span>
                  <span className="text-muted-foreground">
                    {gt`Input: ${{ tokens: row.inputTokens.toLocaleString(locale) }}`}
                  </span>
                  {cached > 0 ? (
                    <span className="text-muted-foreground">
                      {gt({
                        context: "input tokens read from the cache",
                      })`Cached: ${{ tokens: cached.toLocaleString(locale) }}`}
                    </span>
                  ) : null}
                  <span className="text-muted-foreground">
                    {gt`Output: ${{ tokens: row.outputTokens.toLocaleString(locale) }}`}
                  </span>
                </>
              }
            />
          );
        })}
      </div>
    </ThreadDetailsSection>
  );
}
