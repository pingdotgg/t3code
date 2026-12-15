import { useAtomValue } from "@effect/atom-react";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  EnvironmentId,
  ServerProviderUsageWindow,
  ThreadId,
  UsageLimitsReport,
} from "@t3tools/contracts";
import {
  collectProviderUsageLimits,
  type LimitPace,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { useMessages } from "../../i18n/messages.ts";
import { preferencesAtom } from "../../state/preferences.ts";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useTheme } from "../../ui/theme.ts";
import { paceTickFraction, resetLabels } from "../usage/limitLabels.ts";
import { ResetCredits } from "../usage/UsageAccountScreen.tsx";
import { useProviderColors } from "../usage/usageColors.ts";
import { usageProviderKind } from "../usage/usageProviders.ts";

type Account = UsageLimitsReport["accounts"][number];

/**
 * apps/mobile's ComposerUsageLimits: the composer's `/usage` card with the limits of the accounts
 * the thread's current provider and model draw on, read when it opens.
 */
export function ComposerUsageLimits(props: {
  readonly threadRef: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  readonly openedAt: number;
  readonly maxHeight: number;
  readonly onClose: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const picks = useThreadPicks(props.threadRef);
  const report =
    picks.selection && picks.config
      ? collectProviderUsageLimits(
          picks.selection.instanceId,
          picks.config.providers,
          picks.config.usageLimitSources ?? [],
          props.openedAt,
          picks.selection.model,
        )
      : null;
  const now = report ? Date.parse(report.createdAt) : props.openedAt;
  const close = (
    <Pressable onPress={props.onClose} layout={{ padding: 4 }}>
      <Icon name="xmark" size={14} color={theme.muted} />
    </Pressable>
  );
  const accounts = report?.accounts ?? [];
  return (
    <View
      layout={{ marginLeft: 12, marginRight: 12, overflow: "hidden" }}
      style={{ background: theme.groupedCard, cornerRadius: 20, cornerCurve: "continuous" }}
    >
      <ScrollView layout={{ flex: undefined, maxHeight: props.maxHeight }}>
        <ScrollViewContent layout={{ flexDirection: "column" }}>
          {accounts.length === 0 ? (
            <View
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingLeft: 16,
                paddingRight: 12,
                paddingTop: 12,
              }}
            >
              <Text fontSize={16} color={theme.foreground} layout={{ flex: 1 }}>
                {m(msg("Usage limits"))}
              </Text>
              {close}
            </View>
          ) : null}
          {report === null || (accounts.length === 0 && report.notices.length === 0) ? (
            <Text
              fontSize={13}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ padding: 16, paddingTop: 8 }}
            >
              {m(msg("This provider does not currently report limits."))}
            </Text>
          ) : null}
          {accounts.map((account, index) => (
            <AccountLimits
              key={account.id}
              account={account}
              environmentId={props.threadRef.environmentId}
              now={now}
              trailing={index === 0 ? close : null}
            />
          ))}
          {report?.notices.map((notice) => (
            <Text
              key={notice}
              fontSize={12}
              color={theme.secondary}
              numberOfLines={0}
              layout={{ paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}
            >
              {notice}
            </Text>
          ))}
        </ScrollViewContent>
      </ScrollView>
    </View>
  );
}

function AccountLimits(props: {
  readonly account: Account;
  readonly environmentId: EnvironmentId;
  readonly now: number;
  readonly trailing: ReactNode;
}) {
  const { account, now } = props;
  const theme = useTheme();
  const m = useMessages();
  const colors = useProviderColors();
  const kind = usageProviderKind(account.driver);
  const color =
    normalizeProviderAccentColor(account.accentColor) ?? (kind ? colors[kind] : theme.foreground);
  const driverLabel = providerClients.get(account.driver)?.label ?? account.driver;
  const instanceLabel = account.instanceId
    ? account.displayName?.trim() ||
      (String(account.instanceId) !== String(account.driver) ? account.instanceId : driverLabel)
    : account.label;
  const notice = limitsNotice(account.limits, m);
  const resetCreditInput =
    account.resetCreditInput ??
    (account.instanceId ? { instanceId: account.instanceId } : undefined);
  return (
    <View layout={{ gap: 8, padding: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <ProviderIcon driver={account.driver} size={16} />
        <Text fontSize={16} fontWeight="medium" color={theme.foreground}>
          {driverLabel}
        </Text>
        {instanceLabel !== driverLabel ? <InstanceLabel value={instanceLabel} /> : null}
        {account.plan ? (
          <Text
            fontSize={14}
            color={theme.secondary}
            numberOfLines={1}
            iosRenderer="label"
            layout={{ flexShrink: 1 }}
          >
            {`· ${account.plan}`}
          </Text>
        ) : null}
        <View layout={{ flex: 1 }} />
        {props.trailing}
      </View>
      {notice ? (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {notice}
        </Text>
      ) : (
        account.limits.windows.map((window) => (
          <WindowRow key={window.id} window={window} color={color} now={now} />
        ))
      )}
      {account.limits.externalUsage ? (
        <OpenLink url={account.limits.externalUsage.url} label={m(msg("Manage usage"))} />
      ) : null}
      {resetCreditInput && account.limits.resetCredits ? (
        <ResetCredits
          environmentId={props.environmentId}
          input={resetCreditInput}
          credits={account.limits.resetCredits}
          now={now}
        />
      ) : null}
    </View>
  );
}

/** An email stays masked until pressed, like apps/mobile's AccountInstanceLabel. */
function InstanceLabel(props: { readonly value: string }) {
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const label = (
    <Text fontSize={12} color={theme.tertiary} numberOfLines={1} iosRenderer="label">
      {`· ${!props.value.includes("@") || revealed ? props.value : "••••••@••••••"}`}
    </Text>
  );
  if (!props.value.includes("@")) return label;
  return (
    <Pressable onPress={() => setRevealed((current) => !current)} layout={{ flexShrink: 1 }}>
      {label}
    </Pressable>
  );
}

function PaceBadge(props: { readonly remaining: number; readonly pace: LimitPace | null }) {
  const theme = useTheme();
  const m = useMessages();
  if (props.remaining === 0) {
    return (
      <View
        layout={{ paddingLeft: 5, paddingRight: 5, paddingTop: 1, paddingBottom: 1 }}
        style={{ background: theme.dangerBackground, cornerRadius: 4 }}
      >
        <Text fontSize={10} fontWeight="medium" color={theme.danger}>
          {m(msg({ context: "usage limit window pace badge when 0% remains" })`Exhausted`)}
        </Text>
      </View>
    );
  }
  if (props.remaining <= 10) {
    return (
      <View
        layout={{ paddingLeft: 5, paddingRight: 5, paddingTop: 1, paddingBottom: 1 }}
        style={{ background: theme.dangerBackground, cornerRadius: 4 }}
      >
        <Text fontSize={10} fontWeight="medium" color={theme.danger}>
          {m(msg({ context: "usage limit window pace badge when <= 10% remains" })`Low`)}
        </Text>
      </View>
    );
  }
  if (props.pace === "ahead") {
    return (
      <View
        layout={{ paddingLeft: 5, paddingRight: 5, paddingTop: 1, paddingBottom: 1 }}
        style={{ background: theme.warningBackground, cornerRadius: 4 }}
      >
        <Text fontSize={10} fontWeight="medium" color={theme.warningForeground}>
          {m(msg({ context: "usage limit window pace badge when spending ahead of pace" })`Fast`)}
        </Text>
      </View>
    );
  }
  if (props.pace === "under") {
    return (
      <Text fontSize={10} fontWeight="medium" color={theme.done}>
        {m(msg({ context: "usage limit window pace badge when spending under pace" })`Plentiful`)}
      </Text>
    );
  }
  return null;
}

function WindowRow(props: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const { window, now } = props;
  const showUsed = useAtomValue(preferencesAtom, (preferences) => preferences.usageLimitsShowUsed);
  const theme = useTheme();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(remaining, showUsed);
  const timeLeft = paceRemainingPercent(window, now);
  const tick = paceTickFraction(
    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed),
  );
  const pace = paceOf(window, now);
  const resetsCompact = resetLabels(window, now, m)?.compact;
  const fill = remaining <= 10 ? theme.danger : remaining <= 25 ? theme.warning : props.color;
  const valueColor =
    remaining <= 10 ? theme.danger : remaining <= 25 ? theme.warningForeground : theme.foreground;
  return (
    <View layout={{ gap: 4 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Text
            fontSize={13}
            fontWeight="medium"
            color={theme.foreground}
            layout={{ flexShrink: 1 }}
            numberOfLines={1}
          >
            {window.label}
          </Text>
          <PaceBadge remaining={remaining} pace={pace} />
        </View>
        <Text fontSize={13} fontWeight="semibold" color={valueColor}>
          {showUsed ? m(msg`${{ used: displayed }}% used`) : m(msg`${{ remaining }}% left`)}
        </Text>
      </View>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        <View layout={{ height: 12, justifyContent: "center", flex: 1 }}>
          <View
            layout={{ height: 5, flexDirection: "row", overflow: "hidden" }}
            style={{ background: theme.subtle, cornerRadius: 3 }}
          >
            <View layout={{ flex: displayed }} style={{ background: fill, cornerRadius: 3 }} />
            <View layout={{ flex: 100 - displayed }} />
          </View>
          {tick === null ? null : (
            <View
              layout={{
                position: "absolute",
                top: 1,
                bottom: 1,
                left: 0,
                right: 0,
                flexDirection: "row",
              }}
              isUserInteractionEnabled={false}
            >
              <View layout={{ flex: tick }} />
              <View
                layout={{ width: 2 }}
                style={{ background: theme.foreground, cornerRadius: 1 }}
              />
              <View layout={{ flex: 1 - tick }} />
            </View>
          )}
        </View>
        {resetsCompact ? (
          <Text fontSize={11} color={theme.tertiary}>
            {resetsCompact}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
