import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  deriveLatestContextWindowSnapshot,
  keptProviderTurns,
  latestProviderTurnTokenUsage,
  type ContextWindowSnapshot,
} from "@t3tools/client-runtime/state/context-window";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react-native";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

export function useComposerContext(thread: EnvironmentThreadShell) {
  const projection = useQuietThreadStructure(
    scopeThreadRef(thread.environmentId, thread.id),
  )?.projection;
  if (
    !projection ||
    projection.thread.modelSelection.instanceId !== thread.modelSelection.instanceId
  ) {
    return null;
  }
  const id = projection.thread.activeProviderThreadId;
  const provider = projection.providerThreads.find((entry) => entry.id === id);
  if (provider && provider.providerInstanceId !== thread.modelSelection.instanceId) return null;
  const usage = latestProviderTurnTokenUsage(
    keptProviderTurns(projection).filter((turn) => turn.providerThreadId === id),
    projection,
    provider,
  );
  return deriveLatestContextWindowSnapshot(
    provider ? projection.visibleTurnItems : [],
    usage,
    provider,
  );
}

export function ComposerContextMeter({
  usage,
  expanded,
}: {
  readonly usage: ContextWindowSnapshot;
  readonly expanded: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const percent = usage.usedPercentage;
  const used = formatTokens(usage.usedTokens, locale);
  const counts =
    percent !== null && usage.maxTokens != null
      ? `${used}/${formatTokens(usage.maxTokens, locale)}`
      : used;
  const label = percent === null ? used : `${Math.floor(percent)}%`;
  const color =
    percent !== null && percent >= 90
      ? "bg-danger-foreground"
      : percent !== null && percent >= 80
        ? "bg-warning-foreground"
        : "bg-foreground-muted";
  const title = gt`Context window`;
  const summary =
    percent !== null && usage.maxTokens != null
      ? gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: usage.maxTokens.toLocaleString(locale) }} tokens`
      : gt`${{ used: usage.usedTokens.toLocaleString(locale) }} tokens used`;

  function showDetails() {
    const lines = [
      summary,
      percent !== null && usage.remainingTokens !== null
        ? gt`${{ remaining: usage.remainingTokens.toLocaleString(locale) }} tokens left`
        : gt`Limit unavailable`,
    ];
    for (const [name, value] of [
      [gt`Input`, usage.inputTokens],
      [gt`Cached input`, usage.cachedInputTokens],
      [gt`Output`, usage.outputTokens],
      [gt`Reasoning`, usage.reasoningOutputTokens],
    ] as const) {
      if (value != null) lines.push(`${name}  ${value.toLocaleString(locale)}`);
    }
    Dialog.alert(title, lines.join("\n"));
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[title, percent === null ? null : label, summary]
        .filter(Boolean)
        .join(", ")}
      className="min-h-[44px] min-w-[44px] shrink-0 items-center justify-center gap-0.5 rounded-xl px-1 active:bg-subtle"
      onPress={showDetails}
    >
      <Text className="font-t3-medium text-xs tabular-nums">{label}</Text>
      {percent !== null ? (
        <View className="h-[3px] w-full overflow-hidden rounded-full bg-subtle-strong">
          <View className={color} style={{ height: "100%", width: `${percent}%` }} />
        </View>
      ) : null}
      {expanded && percent !== null ? (
        <Text className="text-2xs text-foreground-muted tabular-nums">{counts}</Text>
      ) : null}
    </Pressable>
  );
}
