import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { formatContextWindowTokens } from "@t3tools/shared/usageFormat";
import { useGT, useLocale } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Progress } from "../../components/ui/Progress";
import { ComposerToolbarRow } from "../../components/ComposerToolbar";
import { useQuietThreadStructure } from "../../state/use-thread-detail";

export function ComposerContextWindow({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const locale = useLocale();
  const projection = useQuietThreadStructure(threadRef)?.projection;
  const providerThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const usage = deriveLatestContextWindowSnapshot(
    projection?.visibleTurnItems ?? [],
    latestProviderTurnTokenUsage(projection?.providerTurns ?? [], projection, providerThread),
    providerThread,
  );
  if (usage === null) return null;

  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used = maxTokens !== null ? usage.usedPercentage : null;
  const label =
    maxTokens !== null
      ? gt("Context: {used} of {max} tokens", {
          used: usage.usedTokens.toLocaleString(locale),
          max: maxTokens.toLocaleString(locale),
        })
      : gt("Context: {usedTokens} tokens used", {
          usedTokens: usage.usedTokens.toLocaleString(locale),
        });

  return (
    <View accessible accessibilityLabel={label} className="gap-1.5 px-3 pt-2">
      <ComposerToolbarRow
        paddingTop={0}
        paddingBottom={0}
        paddingHorizontal={0}
        style={{ flexWrap: "wrap", justifyContent: "space-between" }}
      >
        <Text className="text-xs text-foreground-muted">{gt("Context window")}</Text>
        <Text className="text-xs text-foreground-muted" style={{ fontVariant: ["tabular-nums"] }}>
          {maxTokens !== null
            ? `${formatContextWindowTokens(usage.usedTokens)} / ${formatContextWindowTokens(maxTokens)}`
            : formatContextWindowTokens(usage.usedTokens)}
          {used !== null ? ` · ${Math.round(used)}%` : null}
        </Text>
      </ComposerToolbarRow>
      {used !== null ? <Progress percent={used} label={label} /> : null}
    </View>
  );
}
