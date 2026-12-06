import { useNowMinuteMs } from "../../lib/clock";
import { relativeTime } from "../../lib/time";
import {
  collectUsageAccountGroups,
  usagePoolSummary,
  usageRowLimits,
  usageRowStatus,
  usageRowMessage,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { useMessageTimeFormatter } from "../../features/threads/useMessageTimeFormatter";
import { ResetCredits, WindowRow } from "../../features/usage/UsageLimitsSection";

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
  const [errorOpen, setErrorOpen] = useState(false);
  const clockNow = useNowMinuteMs();
  const rowNow = Math.max(now, clockNow);
  const state = row.state;
  const shownStatus = usageRowStatus(row);
  const { message, fullError } = usageRowMessage(
    state,
    shownStatus !== null && shownStatus !== "off",
  );
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const limits = usageRowLimits(row, rowNow);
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
          ? "gap-3 rounded-xl bg-grouped-card p-4 opacity-50"
          : "gap-3 rounded-xl bg-grouped-card p-4"
      }
    >
      <Text selectable className="text-sm font-t3-medium text-foreground">
        {email ?? row.name}
      </Text>
      <View className="flex-row flex-wrap gap-x-2">
        {row.secondaryLabel ? (
          <Text className="text-xs text-foreground-muted">{row.secondaryLabel}</Text>
        ) : null}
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
          {status === "off" ? statusLabel : message || statusLabel}
        </Text>
      ) : null}
      <View className="gap-3">
        {limits.windows.map((window) => (
          <View key={window.id}>
            <WindowRow window={window} color={null} now={rowNow} />
          </View>
        ))}
      </View>
      {limits.resetCredits && row.account?.redeem && !state?.disabled ? (
        <ResetCredits
          environmentId={row.account.redeem.environmentId}
          input={row.account.redeem.input}
          credits={limits.resetCredits}
          now={rowNow}
        />
      ) : null}
      <Text className="text-3xs text-foreground-muted">
        {row.sourceLabel} · <ReadingAge checkedAt={limits.checkedAt} />
      </Text>
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow ? (
        <Text className="text-xs text-danger-foreground">{gt`Cooling down until ${{ time: formatTime(state.cooldownUntil, rowNow) }}`}</Text>
      ) : null}
      {fullError ? (
        <Button
          tone="text"
          label={gt`Full error`}
          accessibilityLabel={gt`Full error`}
          accessibilityState={{ expanded: errorOpen }}
          onPress={() => setErrorOpen(!errorOpen)}
        />
      ) : null}
      {errorOpen && fullError ? (
        <Text selectable className="font-mono text-xs text-danger-foreground">
          {fullError}
        </Text>
      ) : null}
    </View>
  );
}
export function UsageAccountRows({
  presentations,
  now,
  wide = false,
}: {
  readonly presentations: Parameters<typeof collectUsageAccountGroups>[0];
  readonly now: number;
  readonly wide?: boolean;
}) {
  const groups = collectUsageAccountGroups(presentations, now);
  const m = useMessages();
  return groups.map(({ driver, rows, totals }) => (
    <View key={driver} className="gap-3">
      <Text className="text-base font-t3-medium text-foreground">{PROVIDER_NAMES[driver]}</Text>
      {totals.length ? (
        <View className="gap-1">
          {totals.map((window) => (
            <Text
              key={`${window.kind}:${window.id}`}
              className="text-xs tabular-nums text-foreground-muted"
            >
              {usagePoolSummary(window, now, m)}
            </Text>
          ))}
        </View>
      ) : null}
      <View className={wide ? "flex-row flex-wrap gap-3" : "gap-3"}>
        {rows.map((row) => (
          <View key={row.key} className={wide ? "min-w-[320px] flex-1 basis-[45%]" : undefined}>
            <AccountRow row={row} now={now} />
          </View>
        ))}
      </View>
    </View>
  ));
}
