import { formatUsd } from "@t3tools/shared/usageFormat";
import { useGT, useLocale, useMessages } from "gt-react";
import { useId } from "react";

import { Badge } from "~/components/ui/badge";
import { useNowAfter } from "~/hooks/useDeadline";
import { usePrimarySettings } from "~/hooks/useSettings";
import { formatRelativeTimeLabel, formatShortTimestamp } from "~/timestampFormat";

import { toneClassName } from "../../cards/dispatchCards.logic";
import { CardStatusLabel } from "../../cards/shared/CardStatusLabel";
import { withUniqueKeys } from "../../cards/shared/cardFormat.logic";
import { summaryStaleAt, summaryView, type SummarySelection } from "./summary.logic";

export function DispatchSummarySection({
  selection,
  nowMs,
}: {
  readonly selection: SummarySelection;
  readonly nowMs: number;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const headingId = useId();
  const allowanceId = useId();
  const pauseId = useId();
  const { summary, cached, label } = selection;
  const now = Math.max(nowMs, useNowAfter(summaryStaleAt(summary.generatedAt)));
  const { attention, allowance, pauseCandidates, counts, outOfDate } = summaryView(summary, now);
  const age = formatRelativeTimeLabel(summary.generatedAt, now, resolve);
  const percentFormat = new Intl.NumberFormat(locale, {
    style: "percent",
    maximumFractionDigits: 1,
  });

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 flex-col gap-2 px-2.5">
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs">
        <h2 id={headingId} className="font-medium text-foreground/80">
          {gt("Dispatch summary")}
        </h2>
        <time dateTime={summary.generatedAt} className="text-muted-foreground">
          {gt("Updated {age}", { age })}
        </time>
        {cached ? (
          <span className="wrap-anywhere text-muted-foreground">
            {gt("Cached copy from {environment}", { environment: label })}
          </span>
        ) : null}
        {outOfDate ? (
          <Badge variant="warning" size="sm">
            {gt("Out of date")}
          </Badge>
        ) : null}
      </header>
      {attention.length === 0 ? (
        <p className="text-sm text-muted-foreground">{gt("Nothing needs you")}</p>
      ) : (
        <ul aria-label={gt("Attention")} className="space-y-1 text-sm">
          {withUniqueKeys(attention, ({ text }) => JSON.stringify(text)).map(({ key, item }) => (
            <li key={key} className="wrap-anywhere">
              <CardStatusLabel icon={item.icon} tone={item.tone} label={item.text} />
            </li>
          ))}
        </ul>
      )}
      {allowance.length > 0 ? (
        <div className="space-y-1">
          <h3 id={allowanceId} className="text-xs font-medium text-foreground/80">
            {gt("Weekly allowance")}
          </h3>
          <ul aria-labelledby={allowanceId} className="space-y-1 text-xs tabular-nums">
            {withUniqueKeys(allowance, ({ account }) => JSON.stringify(account)).map(
              ({ key, item: { account, usedPercentage, runOut, tone, icon } }) => {
                const usage =
                  usedPercentage === null
                    ? gt("{account} · Usage unknown", { account })
                    : gt("{account} · {percent} used", {
                        account,
                        percent: percentFormat.format(usedPercentage / 100),
                      });
                const time =
                  runOut === null ? null : formatShortTimestamp(runOut.at, timestampFormat);
                return (
                  <li key={key} className="flex flex-wrap gap-x-2 wrap-anywhere">
                    <CardStatusLabel icon={icon} tone={tone} label={usage} />
                    {runOut !== null && time !== null ? (
                      <time dateTime={runOut.at} className={toneClassName(tone)}>
                        {runOut.hoursLeft === null
                          ? gt("Runs out {time}", { time })
                          : gt("Runs out {time} ({hours, number} h left)", {
                              time,
                              hours: runOut.hoursLeft,
                            })}
                      </time>
                    ) : null}
                  </li>
                );
              },
            )}
          </ul>
        </div>
      ) : null}
      {pauseCandidates.length > 0 ? (
        <div className="space-y-1">
          <h3 id={pauseId} className="text-xs font-medium text-foreground/80">
            {gt("What to pause")}
          </h3>
          <ul aria-labelledby={pauseId} className="space-y-1 text-xs">
            {withUniqueKeys(pauseCandidates, ({ machine, account, initiative }) =>
              JSON.stringify([machine, account, initiative]),
            ).map(({ key, item: { initiative, usdPerHour, command } }) => (
              <li key={key} className="flex flex-wrap items-baseline gap-x-2 wrap-anywhere">
                <span className="text-secondary-label tabular-nums">
                  {gt("{initiative} · {rate}/h", {
                    initiative,
                    rate: formatUsd(usdPerHour, locale),
                  })}
                </span>
                {command !== null ? (
                  <code className="min-w-0 select-text font-mono whitespace-pre-wrap text-foreground">
                    {command}
                  </code>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <p className="text-xs text-muted-foreground tabular-nums">
        {gt(
          "{needsYou} waiting on you · {openPairs, plural, one {{openPairs} open pair} other {{openPairs} open pairs}} · {running} running · {queued} queued",
          counts,
        )}
      </p>
    </section>
  );
}
