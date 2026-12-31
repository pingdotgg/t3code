import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatProviderSubagentStatus,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Button } from "../../components/ui/Button";
import { NativeChildWorkSheet } from "./NativeChildWorkSheet";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar";
import { useVisibleSecondClock } from "./use-visible-second-clock";

export function ProviderSubagentBar(props: {
  readonly provider: { readonly driver: string; readonly iconUrl?: string | undefined } | null;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly environmentId: EnvironmentId;
  readonly detailLive: boolean;
  readonly status: ProviderSubagentStatus | null;
  readonly onOpenParent: (() => void) | null;
  /** Set for providers whose children T3 reads on demand instead of streaming. */
  readonly inspect: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [inspecting, setInspecting] = useState(false);
  const { status } = props;
  const active = status !== null && isOrchestrationV2WorkActive(status.status);
  const live = props.detailLive && active;
  const nowMs = toServerClock(props.environmentId, useVisibleSecondClock(live));
  const visibleStatus =
    !props.detailLive && (active || status === null)
      ? gt`Syncing messages…`
      : formatProviderSubagentStatus(status, nowMs, messages);
  const statusLabel = live
    ? formatProviderSubagentStatus({ ...status, startedAt: null }, 0, messages)
    : visibleStatus;
  const modelDescription =
    props.effortLabel === null ? props.modelLabel : `${props.modelLabel}, ${props.effortLabel}`;

  return (
    <ReadOnlyComposerBar>
      <View
        accessible
        accessibilityLabel={gt`${{ modelDescription }} subagent, ${{ statusLabel }}. It runs on its own and cannot take messages.`}
        className="min-w-0 flex-1 gap-0.5"
      >
        <View className="min-w-0 flex-row items-center gap-1.5">
          {props.provider ? (
            <ProviderIcon
              iconUrl={props.provider.iconUrl}
              provider={props.provider.driver}
              size={16}
            />
          ) : null}
          <Text numberOfLines={1} className="min-w-0 shrink font-t3-bold text-sm text-foreground">
            {props.modelLabel}
          </Text>
          {props.effortLabel === null ? null : (
            <Text
              numberOfLines={1}
              className="shrink-0 font-sans text-sm text-foreground-secondary"
            >
              {props.effortLabel}
            </Text>
          )}
        </View>
        <Text
          numberOfLines={1}
          className="font-sans text-xs text-foreground-secondary"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {visibleStatus}
        </Text>
      </View>
      {props.inspect ? (
        <Button
          label={gt({ context: "noun, opens the subagent's work log" })`Work`}
          tone="secondary"
          onPress={() => setInspecting(true)}
        />
      ) : null}
      {props.onOpenParent ? (
        <Button label={gt`Open parent`} tone="secondary" onPress={props.onOpenParent} />
      ) : null}
      {props.inspect && inspecting ? (
        <NativeChildWorkSheet {...props.inspect} onClose={() => setInspecting(false)} />
      ) : null}
    </ReadOnlyComposerBar>
  );
}
