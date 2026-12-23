import {
  commandProgressFailed,
  commandProgressMeta,
  commandProgressPercent,
  commandProgressRate,
  commandProgressSource,
  commandQuietHint,
  commandTimeLeft,
  hasCommandProgress,
} from "@t3tools/client-runtime/state/command-progress-display";
import type { EnvironmentId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import { useGT, useMessages } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useServerConfigs } from "../../state/entities";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useVisibleSecondClock } from "./use-visible-second-clock";

export function useCommandProgressStreaming(environmentId: EnvironmentId): boolean {
  return useServerConfigs().get(environmentId)?.environment.capabilities.commandProgress === true;
}

function TimeLeft({ etaAt }: { readonly etaAt: number }) {
  const text = commandTimeLeft(etaAt, useVisibleSecondClock(true), useMessages());
  return text ? <Text className="text-xs tabular-nums text-foreground-muted">{text}</Text> : null;
}

function QuietHint({ lastOutputAt }: { readonly lastOutputAt: number }) {
  const text = commandQuietHint(lastOutputAt, useVisibleSecondClock(true), useMessages());
  return text ? <Text className="text-xs text-warning-foreground">{text}</Text> : null;
}

/** Mount only while useCommandProgressStreaming holds; unmounting ends the subscription. */
export function ThreadCommandProgress(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly itemId: TurnItemId;
  readonly mayStall: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const view = useEnvironmentQuery(
    orchestrationEnvironment.v2.commandProgress({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, itemId: props.itemId, mode: "progress" },
    }),
  ).data;
  const progress = view?.progress;
  const quiet =
    props.mayStall && view?.lastOutputAt !== undefined ? (
      <QuietHint lastOutputAt={view.lastOutputAt} />
    ) : null;
  if (!progress || !hasCommandProgress(progress)) return quiet;
  const meta = commandProgressMeta(progress, m, locale);
  const rate = commandProgressRate(progress, m, locale);
  const failed = commandProgressFailed(progress, m);
  const source = commandProgressSource(progress, m);
  const percent =
    progress.fraction === undefined ? undefined : commandProgressPercent(progress.fraction);
  return (
    <View className="gap-1">
      {percent === undefined ? null : (
        <View
          accessible
          accessibilityRole="progressbar"
          accessibilityLabel={gt`Command progress`}
          accessibilityValue={{ min: 0, max: 100, now: percent }}
          className="h-1 overflow-hidden rounded-full bg-subtle"
        >
          <View className="h-1 rounded-full bg-primary" style={{ width: `${percent}%` }} />
        </View>
      )}
      <View className="flex-row flex-wrap items-baseline gap-x-2">
        {meta ? (
          <Text numberOfLines={1} className="shrink text-xs tabular-nums text-foreground-muted">
            {meta}
          </Text>
        ) : null}
        {rate ? <Text className="text-xs tabular-nums text-foreground-muted">{rate}</Text> : null}
        {failed ? <Text className="text-xs text-danger-foreground">{failed}</Text> : null}
        {view.etaAt === undefined ? null : <TimeLeft etaAt={view.etaAt} />}
        {quiet}
        {source ? <Text className="text-xs text-foreground-muted">{source}</Text> : null}
      </View>
    </View>
  );
}
