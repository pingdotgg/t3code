import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { resetLabels } from "./UsageLimitsSection";
import { quotaReadingOutdated, quotaReserve, quotaResetExpired } from "./quotaPace";

export function QuotaWindow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly label?: string | null;
  readonly color: string;
  readonly checkedAt: string;
  readonly now: number;
  readonly failed: boolean;
}) {
  const { window, color, checkedAt, now, failed } = props;
  const gt = useGT();
  const m = useMessages();
  const [width, setWidth] = useState(0);
  const remaining = remainingPercent(window);
  const reserve = quotaReserve(window, checkedAt, now, failed);
  const evenPace = reserve === null ? null : paceRemainingPercent(window, now);
  const outdated = quotaReadingOutdated(window, checkedAt, now, failed);
  const reset = quotaResetExpired(window, now) ? null : resetLabels(window, now, m)?.full;
  const status =
    reserve === null
      ? null
      : reserve > 0
        ? gt("{percent}% in reserve", { percent: reserve })
        : reserve < 0
          ? gt("{percent}% deficit", { percent: Math.abs(reserve) })
          : gt("On pace");
  const statusColor =
    reserve === null ? undefined : reserve > 0 ? "#34b85a" : reserve < 0 ? "#e39a38" : undefined;

  return (
    <View className="gap-2">
      <View className="flex-row items-baseline justify-between gap-3">
        <Text className="min-w-0 shrink text-sm font-t3-medium text-foreground">
          {props.label === null ? "" : (props.label ?? window.label)}
        </Text>
        <Text
          className="text-xl font-t3-bold tabular-nums"
          style={{ color: remaining <= 10 ? "#e05757" : remaining <= 30 ? "#d68d31" : color }}
        >
          <T>
            <Var>{remaining}</Var>% left
          </T>
        </Text>
      </View>
      <View
        className="h-2 overflow-hidden rounded-full bg-subtle-strong"
        onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
        accessible
        accessibilityLabel={gt("{remaining}% left", { remaining })}
      >
        <View
          className="h-full rounded-full"
          style={{
            width: `${remaining}%`,
            backgroundColor: remaining <= 10 ? "#e05757" : remaining <= 30 ? "#d68d31" : color,
          }}
        />
        {evenPace !== null && width > 0 ? (
          <View
            className="absolute top-0 bottom-0 w-0.5 bg-foreground"
            style={{ left: Math.max(0, Math.min(width - 2, (width * evenPace) / 100)) }}
          />
        ) : null}
      </View>
      {reset ? (
        <View className="flex-row items-center gap-1.5">
          <SymbolView
            name="arrow.clockwise"
            size={12}
            tintColorClassName="accent-foreground-muted"
          />
          <Text className="text-xs tabular-nums text-foreground-muted">{reset}</Text>
        </View>
      ) : null}
      {outdated ? (
        <Text className="text-xs font-t3-medium text-warning-foreground">{gt("Outdated")}</Text>
      ) : null}
      {status ? (
        <Text
          className="text-xs font-t3-medium"
          style={statusColor ? { color: statusColor } : undefined}
        >
          {status}
        </Text>
      ) : null}
    </View>
  );
}
