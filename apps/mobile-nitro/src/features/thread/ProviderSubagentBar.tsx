import { toServerClock } from "@t3tools/client-runtime/clock";
import {
  formatProviderSubagentStatus,
  type ProviderSubagentStatus,
} from "@t3tools/client-runtime/state/thread-execution";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { isOrchestrationV2WorkActive } from "@t3tools/contracts/orchestrationV2";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { MaskedView, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useSecondClock } from "../../lib/useSecondClock.ts";
import type { DetailRoutes } from "../../routes.ts";
import { TABULAR_FONT } from "../../ui/fonts.ts";
import { Button } from "../../ui/Button.tsx";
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
  readonly environmentId: EnvironmentId;
  readonly detailLive: boolean;
  readonly status: ProviderSubagentStatus | null;
  readonly onOpenParent: (() => void) | null;
  /** Set for providers whose children T3 reads on demand instead of streaming. */
  readonly inspect: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const { status } = props;
  const active = status !== null && isOrchestrationV2WorkActive(status.status);
  const live = props.detailLive && active;
  const nowMs = toServerClock(props.environmentId, useSecondClock(live));
  const visibleStatus =
    !props.detailLive && (active || status === null)
      ? m(msg("Syncing messages…"))
      : formatProviderSubagentStatus(status, nowMs, m);
  const statusLabel = live
    ? formatProviderSubagentStatus({ ...status, startedAt: null }, 0, m)
    : visibleStatus;

  return (
    <ReadOnlyComposerBar>
      <View layout={{ flex: 1, minWidth: 0, gap: 2 }}>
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
        </View>
        {/* Nitro Text has no accessibilityLabel. The mask keeps the clock outside VoiceOver's tree. */}
        <MaskedView
          // Android applies the mask only to a view that has a background.
          style={{ background: "#00000000" }}
          maskElement={
            <Text font={TABULAR_FONT} fontSize={12} numberOfLines={1} iosRenderer="label">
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
      </View>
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
