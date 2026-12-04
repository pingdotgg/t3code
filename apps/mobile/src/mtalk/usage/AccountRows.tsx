import { useNowMinuteMs } from "../../lib/clock";
import {
  collectUsageAccountRows,
  usageRowWindows,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { WindowRow } from "../../features/usage/UsageLimitsSection";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };

function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const now = useNowMinuteMs();
  const minutes = Math.max(0, Math.floor((now - Date.parse(checkedAt)) / 60000));
  return gt`Checked ${{ minutes }} min ago`;
}

function AccountRow({ row, now }: { readonly row: UsageAccountRow; readonly now: number }) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const state = row.state;
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = state?.plan ?? row.account?.plan;
  const failed = state?.status === "error" || state?.unavailable || !!state?.errorText;
  return (
    <View
      className={
        state?.disabled
          ? "gap-3 rounded-[24px] bg-grouped-card p-4 opacity-50"
          : "gap-3 rounded-[24px] bg-grouped-card p-4"
      }
    >
      {email ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={revealed ? gt`Hide account email` : gt`Reveal account email`}
          onPress={() => setRevealed(!revealed)}
        >
          <Text className="text-base font-t3-medium text-foreground">
            {revealed ? row.name : "••••••@••••••"}
          </Text>
        </Pressable>
      ) : (
        <Text className="text-base font-t3-medium text-foreground">{row.name}</Text>
      )}
      {plan ? <Text className="text-xs text-foreground-muted">{plan}</Text> : null}
      {state?.creditBalance ? (
        <Text className="text-xs text-foreground-muted">{gt`${{ balance: state.creditBalance }} credits`}</Text>
      ) : null}
      {state && (state.success !== undefined || state.failed !== undefined) ? (
        <Text className="text-xs tabular-nums text-foreground-muted">{gt`${{ requests: (state.success ?? 0) + (state.failed ?? 0) }} requests · ${{ failures: state.failed ?? 0 }} failed`}</Text>
      ) : null}
      <Text className="text-xs text-foreground-muted">
        {row.sourceLabel} ·{" "}
        <ReadingAge
          checkedAt={row.account?.limits.checkedAt ?? state?.observedAt ?? row.checkedAt}
        />
      </Text>
      {state?.disabled ? (
        <Text className="text-xs text-foreground-muted">
          <T>Off</T>
        </Text>
      ) : state?.statusMessage || state?.status ? (
        <Text
          selectable
          className={failed ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"}
        >
          {state.statusMessage || state.status}
        </Text>
      ) : null}
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > now ? (
        <Text className="text-xs text-danger-foreground">{gt`Cooling down until ${{ time: new Date(state.cooldownUntil).toLocaleString() }}`}</Text>
      ) : null}
      {state?.errorText ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-medium text-danger-foreground">
            <T>Full error</T>
          </Text>
          <Text selectable className="font-mono text-xs text-danger-foreground">
            {state.errorText}
          </Text>
        </View>
      ) : null}
      {usageRowWindows(row).map((window) => (
        <WindowRow key={window.id} window={window} color={null} now={now} />
      ))}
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
      <View key={driver} className="gap-3">
        <Text className="text-base font-t3-medium text-foreground">{PROVIDER_NAMES[driver]}</Text>
        {group.map((row) => (
          <AccountRow key={row.key} row={row} now={now} />
        ))}
      </View>
    ) : null;
  });
}
