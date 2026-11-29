import { useGT, useLocale } from "gt-react-native";
import type { ReactElement } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";
import { relativeTime } from "../../lib/time";
import type { RunStatusLineView } from "./runPage.logic";

const DOT_CLASS_NAMES: Record<RunStatusLineView["tone"], string> = {
  info: "bg-update-foreground",
  warning: "bg-warning-foreground",
  muted: "bg-foreground-tertiary",
};

function formatUsd(locale: string, usd: number): string {
  const fractionDigits = usd < 10 ? 2 : 0;
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(usd);
}

function formatClockTime(locale: string, iso: string): string | null {
  const at = new Date(iso);
  return Number.isFinite(at.getTime())
    ? at.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" })
    : null;
}

export function RunStatusLine(props: {
  readonly view: RunStatusLineView;
  readonly environmentLabel: string;
  readonly now: number;
}): ReactElement {
  const gt = useGT();
  const locale = useLocale();
  const { status, wave, spend, tone } = props.view;
  const env = props.environmentLabel;

  const label = (() => {
    switch (status.kind) {
      case "running":
        return gt("Running");
      case "needs-you":
        return gt("Waiting on you");
      case "degraded":
        return gt("Degraded");
      case "maintenance":
        return gt("Maintenance");
      case "rate-limited":
        return gt("Rate-limited");
      case "reconnecting":
        return gt("Reconnecting to {env}…", { env });
      case "offline":
        return gt("{env} offline", { env });
      case "done":
        return gt("Done");
      case "closed":
        return gt("Closed");
    }
  })();

  const details: string[] = [];
  if (status.kind === "offline") {
    if (status.lastSeenAt !== null) {
      details.push(gt("last seen {time}", { time: relativeTime(status.lastSeenAt, props.now) }));
    }
  } else if (status.kind !== "reconnecting") {
    if (status.flagCount === 1) details.push(gt("1 flag"));
    else if (status.flagCount > 1) details.push(gt("{count} flags", { count: status.flagCount }));
    const resumesAt = status.resumesAt === null ? null : formatClockTime(locale, status.resumesAt);
    if (status.kind === "rate-limited" && resumesAt !== null) {
      details.push(gt("resumes {time}", { time: resumesAt }));
    }
    if (wave !== null && wave.total > 0) {
      details.push(gt("wave {current} of {total}", { current: wave.current, total: wave.total }));
    }
    if (spend !== null && spend.usd !== null) {
      const usd = `${spend.approximate ? "~" : ""}${formatUsd(locale, spend.usd)}`;
      // The ceiling is advisory: the pair can run past it, so it always reads as approximate.
      details.push(
        spend.ceilingUsd === null
          ? usd
          : gt("{usd} of ~{ceiling}", { usd, ceiling: formatUsd(locale, spend.ceilingUsd) }),
      );
    }
  }

  return (
    <View
      accessible
      accessibilityRole="summary"
      className="flex-row items-center gap-2 border-b border-separator px-4 py-2"
    >
      {status.kind === "offline" ? (
        <SymbolView name="wifi.slash" size={14} tintColorClassName="accent-foreground-tertiary" />
      ) : (
        <View
          className={cn("rounded-full", DOT_CLASS_NAMES[tone])}
          style={{ width: 7, height: 7 }}
        />
      )}
      <Text className="min-w-0 flex-1 text-xs tabular-nums text-foreground-muted" numberOfLines={2}>
        <Text className="font-t3-medium text-xs text-foreground">{label}</Text>
        {details.map((detail) => ` · ${detail}`).join("")}
      </Text>
    </View>
  );
}
