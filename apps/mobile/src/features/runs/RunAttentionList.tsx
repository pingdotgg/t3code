import { runAttentionItems } from "@t3tools/client-runtime/runs/presentation";
import type { PluginLiveState, PluginRun, PluginRunFlag } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import type { ReactElement } from "react";
import { View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { relativeTime } from "../../lib/time";

function RunFlagRow({ flag }: { readonly flag: PluginRunFlag }) {
  const gt = useGT();
  const sentence = (() => {
    switch (flag.kind) {
      case "needs-person":
        return gt("The supervisor needs you");
      case "driver-waiting":
        return gt("The driver is waiting for input");
      case "status-stale":
        return gt("The run's status hasn't updated recently");
      case "heartbeat-late":
        return gt("The supervisor's check-in is late");
      case "spend-near-ceiling":
        return gt("Spend is close to the ceiling");
      case "arm-missing":
        return gt("The supervisor's next check-in isn't scheduled");
      case "watch-missing":
        return gt("Nothing is watching the driver");
      case "run-done":
        return gt("The run is done");
      case "other":
        return gt("Dispatch raised a flag");
    }
  })();
  return (
    <View className="flex-row items-start gap-2 rounded-2xl border border-warning-border bg-warning px-3 py-2.5">
      <View className="pt-0.5">
        <SymbolView
          name="exclamationmark.triangle"
          size={14}
          tintColorClassName="accent-warning-foreground"
        />
      </View>
      <View className="min-w-0 flex-1 gap-0.5">
        <Text selectable className="text-xs text-warning-foreground">
          {sentence}
        </Text>
        {flag.kind === "other" && flag.raw.length > 0 ? (
          <Text selectable className="font-mono text-2xs text-foreground-muted">
            {flag.raw}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

export function RunAttentionList(props: {
  readonly run: PluginRun;
  readonly live: PluginLiveState;
  readonly now: number;
  readonly disabled: boolean;
  readonly onReply: (question: string) => void;
}): ReactElement | null {
  const gt = useGT();
  const items = runAttentionItems(props.run, props.live);
  if (items.length === 0) return null;
  return (
    <View className="gap-2">
      {items.map((item) =>
        item.kind === "flag" ? (
          <RunFlagRow key={`flag:${item.flag.kind}:${item.flag.raw}`} flag={item.flag} />
        ) : (
          <View
            key={`decision:${item.cardId}`}
            className="gap-2 rounded-2xl border border-border bg-card p-3"
          >
            <View className="flex-row items-center gap-1.5">
              <SymbolView
                name="questionmark.bubble"
                size={14}
                tintColorClassName="accent-warning-foreground"
              />
              <Text className="min-w-0 flex-1 text-2xs text-foreground-muted" numberOfLines={1}>
                <Text className="font-t3-medium text-2xs text-foreground">
                  {gt("Waiting on you")}
                </Text>
                {` · ${gt("Supervisor")} · ${relativeTime(item.raisedAt, props.now)}`}
              </Text>
            </View>
            <Text selectable className="text-sm">
              {item.question}
            </Text>
            <View className="flex-row justify-end">
              <Button
                label={gt("Reply")}
                accessibilityLabel={gt("Reply to the supervisor")}
                icon="arrow.uturn.backward"
                tone="contrast"
                size="compact"
                disabled={props.disabled}
                onPress={() => props.onReply(item.question)}
              />
            </View>
          </View>
        ),
      )}
    </View>
  );
}
