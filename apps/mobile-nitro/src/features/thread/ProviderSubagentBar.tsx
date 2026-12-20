import {
  formatProviderSubagentStatus,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import { isOrchestrationV2WorkActive, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { MaskedView, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { Button } from "../../ui/Button.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { ReadOnlyComposerBar } from "./ReadOnlyComposerBar.tsx";

/**
 * apps/mobile's ProviderSubagentBar: stands in for the composer on provider-native subagent
 * threads, showing model/status, an optional "Work" inspector sheet, and "Open parent".
 */
export function ProviderSubagentBar(props: {
  readonly provider: { readonly driver: string; readonly iconUrl?: string | undefined } | null;
  readonly modelLabel: string;
  readonly effortLabel: string | null;
  readonly status: ProviderSubagentStatus | null;
  /** Set when the provider lets a person change this subagent's model. */
  readonly onChangeModel: (() => void) | null;
  readonly onOpenParent: (() => void) | null;
  /** Set for providers whose children T3 reads on demand instead of streaming. */
  readonly inspect: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { status } = props;
  const live = status !== null && isOrchestrationV2WorkActive(status.status);
  const nowMs = useSecondClock(live);
  const visibleStatus = formatProviderSubagentStatus(status, nowMs, m);
  const statusLabel = live
    ? formatProviderSubagentStatus({ ...status, startedAt: null }, 0, m)
    : visibleStatus;

  return (
    <ReadOnlyComposerBar>
      <Pressable
        disabled={props.onChangeModel === null}
        onPress={() => props.onChangeModel?.()}
        layout={{ flex: 1, minWidth: 0, gap: 2 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
          {props.provider ? (
            <ProviderIcon
              driver={props.provider.driver}
              iconUrl={props.provider.iconUrl}
              size={16}
            />
          ) : null}
          <Text
            fontSize={14}
            fontWeight="bold"
            color={theme.foreground}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1, minWidth: 0 }}
          >
            {props.modelLabel}
          </Text>
          {props.effortLabel === null ? null : (
            <Text fontSize={14} color={theme.secondary} numberOfLines={1} iosRenderer="label">
              {props.effortLabel}
            </Text>
          )}
          {props.onChangeModel === null ? null : (
            <Icon name="chevron.down" size={10} color={theme.secondary} />
          )}
        </View>
        {/* Nitro Text has no accessibilityLabel. The mask keeps the clock outside VoiceOver's tree. */}
        <MaskedView
          maskElement={
            <Text fontSize={12} numberOfLines={1} iosRenderer="label">
              {visibleStatus}
            </Text>
          }
        >
          <Text
            fontSize={12}
            numberOfLines={1}
            iosRenderer="label"
            color="#00000000"
            style={{ background: theme.secondary }}
          >
            {m(msg`${{ statusLabel }}. It runs on its own and cannot take messages.`)}
          </Text>
        </MaskedView>
      </Pressable>
      {props.inspect ? (
        <Button
          label={m(msg({ context: "noun, opens the subagent's work log" })`Work`)}
          tone="secondary"
          compact
          onPress={() => navigation.push("NativeChildWork", props.inspect!)}
        />
      ) : null}
      {props.onOpenParent ? (
        <Button
          label={m(msg("Open parent"))}
          tone="secondary"
          compact
          onPress={props.onOpenParent}
        />
      ) : null}
    </ReadOnlyComposerBar>
  );
}
