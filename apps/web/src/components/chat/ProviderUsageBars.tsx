import { type ServerProvider } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import {
  providerUsageBars,
  type ProviderUsageBar,
  type ProviderUsageBars as Bars,
} from "./ProviderUsageBars.logic";

export function useProviderUsageBars(snapshot: ServerProvider | undefined): Bars | null {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const limits = snapshot?.usageLimits;
  return providerUsageBars(limits, showUsed);
}

/** One line per bar: its label and reading, plus when it resets. */
export function useUsageBarsTooltipLines(
  bars: Bars | null,
): readonly { readonly key: string; readonly text: string }[] {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  if (!bars) return [];
  return [bars.session, bars.weekly].flatMap((bar) => {
    if (!bar) return [];
    const label = bar.label;
    const percent = bar.percent;
    const reading = showUsed
      ? gt`${{ label }}: ${{ used: percent }}% used`
      : gt`${{ label }}: ${{ remaining: percent }}% left`;
    if (!bar.resetsAt) return [{ key: bar.kind, text: reading }];
    const resetsAt = formatUpcomingTimestamp(
      bar.resetsAt,
      timestampFormat,
      undefined,
      undefined,
      m,
    );
    return [{ key: bar.kind, text: gt`${{ reading }} · resets ${{ resetsAt }}` }];
  });
}

function Track(props: { readonly bar: ProviderUsageBar; readonly weekly?: boolean }) {
  return (
    <span className="h-[3px] overflow-hidden rounded-full bg-foreground/12 forced-colors:outline">
      <span
        className={cn(
          "block h-full rounded-full bg-primary forced-colors:bg-[Highlight]",
          props.weekly && "opacity-45",
        )}
        // A nonzero reading stays visible on a short track.
        style={{ width: `${props.bar.percent}%`, minWidth: props.bar.percent > 0 ? 1 : 0 }}
      />
    </span>
  );
}

export function ProviderUsageBarsMeter(props: {
  readonly bars: Bars | null;
  readonly className?: string;
}) {
  const { bars } = props;
  if (!bars) return null;
  return (
    <span
      aria-hidden="true"
      data-provider-usage-bars="true"
      className={cn("grid shrink-0 gap-0.5", props.className)}
    >
      {bars.session ? <Track bar={bars.session} /> : null}
      {bars.weekly ? <Track bar={bars.weekly} weekly /> : null}
    </span>
  );
}
