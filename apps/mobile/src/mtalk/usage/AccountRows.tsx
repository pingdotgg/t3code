import { useNowMinuteMs } from "../../lib/clock";
import { relativeTime } from "../../lib/time";
import {
  collectUsageAccountRows,
  usageRowWindowGroups,
  usageRowStatus,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import { WindowRow } from "../../features/usage/UsageLimitsSection";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };
function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const now = useNowMinuteMs();
  const age = relativeTime(checkedAt, now, m);
  return gt`Checked ${{ age }} ago`;
}
function AccountRow({ row, now }: { readonly row: UsageAccountRow; readonly now: number }) {
  const gt = useGT();
  const locale = useLocale();
  const formatTime = useMessageTimeFormatter();
  const [revealed, setRevealed] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const clockNow = useNowMinuteMs();
  const rowNow = Math.max(now, clockNow);
  const state = row.state;
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const { accountWindows, modelWindows } = usageRowWindowGroups(row, rowNow);
  const status = usageRowStatus(row);
  const statusLabel =
    status === "off"
      ? gt`Off`
      : status === "error"
        ? gt`Error`
        : status === "unavailable"
          ? gt`Unavailable`
          : status === "attention"
            ? gt`Needs attention`
            : null;
  return (
    <View
      className={
        state?.disabled
          ? "gap-2 border-b border-border-subtle px-3 py-2 opacity-50"
          : "gap-2 border-b border-border-subtle px-3 py-2"
      }
    >
      {email ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={revealed ? gt`Hide account email` : gt`Reveal account email`}
          onPress={() => setRevealed(!revealed)}
        >
          <Text className="text-sm font-t3-medium text-foreground">
            {revealed ? email : "••••••@••••••"}
          </Text>
        </Pressable>
      ) : (
        <Text className="text-sm font-t3-medium text-foreground">{row.name}</Text>
      )}
      <View className="flex-row flex-wrap gap-x-2">
        {plan ? <Text className="text-xs text-foreground-muted">{plan}</Text> : null}
        {state?.creditBalance ? (
          <Text className="text-xs text-foreground-muted">{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</Text>
        ) : null}
      </View>
      {state && (state.success !== undefined || state.failed !== undefined) ? (
        <Text className="text-xs tabular-nums text-foreground-muted">{gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests · ${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}</Text>
      ) : null}
      {statusLabel ? (
        <Text
          selectable
          className={
            status === "off" ? "text-xs text-foreground-muted" : "text-xs text-danger-foreground"
          }
        >
          {state?.statusMessage || statusLabel}
        </Text>
      ) : null}
      <View className="gap-3">
        {accountWindows.map((window) => (
          <View key={window.id}>
            <WindowRow window={window} color={null} now={rowNow} />
          </View>
        ))}
      </View>
      <Text className="text-3xs text-foreground-muted">
        {row.sourceLabel} ·{" "}
        <ReadingAge
          checkedAt={row.account?.limits.checkedAt ?? state?.observedAt ?? row.checkedAt}
        />
      </Text>
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow ? (
        <Text className="text-xs text-danger-foreground">{gt`Cooling down until ${{ time: formatTime(state.cooldownUntil, rowNow) }}`}</Text>
      ) : null}
      {modelWindows.length || state?.errorText ? (
        <Button
          tone="text"
          label={
            modelWindows.length && state?.errorText
              ? gt`Details`
              : modelWindows.length
                ? gt`Model limits`
                : gt`Full error`
          }
          accessibilityLabel={
            modelWindows.length && state?.errorText
              ? gt`Model limits and full error`
              : modelWindows.length
                ? gt`Model limits`
                : gt`Full error`
          }
          accessibilityState={{ expanded: detailsOpen }}
          onPress={() => setDetailsOpen(!detailsOpen)}
        />
      ) : null}
      {detailsOpen
        ? modelWindows.map((window) => (
            <WindowRow key={window.id} window={window} color={null} now={rowNow} />
          ))
        : null}
      {detailsOpen && state?.errorText ? (
        <Text selectable className="font-mono text-xs text-danger-foreground">
          {state.errorText}
        </Text>
      ) : null}
    </View>
  );
}
export function UsageAccountRows({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectUsageAccountRows>[0];
  readonly now: number;
}) {
  const rows = collectUsageAccountRows(presentations);
  return (["claudeAgent", "codex", "antigravity"] as const).map((driver) => {
    const group = rows.filter((row) => row.driver === driver);
    return group.length ? (
      <View key={driver} className="gap-2">
        <Text className="text-base font-t3-medium text-foreground">{PROVIDER_NAMES[driver]}</Text>
        <View className="overflow-hidden rounded-xl bg-grouped-card">
          {group.map((row) => (
            <AccountRow key={row.key} row={row} now={now} />
          ))}
        </View>
      </View>
    ) : null;
  });
}
