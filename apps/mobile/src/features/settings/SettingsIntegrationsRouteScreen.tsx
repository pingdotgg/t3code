import { useAtomValue } from "@effect/atom-react";
import {
  eligiblePersonalSlackBots,
  hasPersonalSlackSearchScope,
  hasPersonalSlackSendScope,
  isPersonalSlackAuthorizeResult,
  isPersonalSlackRoutineEnabled,
  isPersonalSlackStatus,
  needsPersonalSlackScopeReconnect,
  parseSafePersonalSlackAuthorizeUrl,
  withPersonalSlackRoutineBotIds,
} from "@t3tools/client-runtime/personal-slack";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PersonalSlackAction, PersonalSlackStatus } from "@t3tools/contracts/teamRelay";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Alert, AppState, Linking, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { EmptyState } from "../../components/ui/EmptyState";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentsWithScope } from "../../state/session";
import { botsEnvironment } from "../bots/botsState";
import { teamRelayEnvironment } from "../messaging/messagingState";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { type SettingsTarget, useSettingsEnvironmentFilter } from "./settings-environment-filter";

export function SettingsIntegrationsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const environmentMenu = useSettingsEnvironmentMenu({ projects: false });
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);

  return (
    <SettingsScreen title={gt`Integrations`} menus={[environmentMenu]}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <EmptyState
            variant="plain"
            title={gt`No connected environments`}
            detail={gt`Connect to an environment to manage Slack access.`}
          />
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentSlackSettings
              key={target.environmentId}
              target={target}
              named={selectedTargets.length > 1}
              writable={writable.has(target.environmentId)}
            />
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentSlackSettings({
  target,
  named,
  writable,
}: {
  readonly target: SettingsTarget;
  readonly named: boolean;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const environmentId: EnvironmentId = target.environmentId;
  const botsResult = useAtomValue(botsEnvironment.list({ environmentId, input: {} }));
  const personalBots = eligiblePersonalSlackBots(
    AsyncResult.getOrElse(botsResult, () => null)?.bots ?? [],
  );

  const [status, setStatus] = useState<PersonalSlackStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [togglingBotId, setTogglingBotId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const pending = useRef(false);

  const run = (input: PersonalSlackAction) => {
    if (!writable || pending.current) return;
    pending.current = true;
    void runAtomCommand(appAtomRegistry, teamRelayEnvironment.personalSlack, {
      environmentId,
      input,
    })
      .then(async (result) => {
        setError(null);
        if (result._tag !== "Success") {
          if (input.action !== "setRoutineAccess") setStatus(null);
          setError(
            teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Couldn't check Slack access.`,
          );
          return;
        }
        const value = result.value;
        if (isPersonalSlackAuthorizeResult(value)) {
          const safeUrl = parseSafePersonalSlackAuthorizeUrl(value.authorizeUrl);
          if (!safeUrl) {
            setError(gt`Couldn't check Slack access.`);
            return;
          }
          setWaiting(true);
          await Linking.openURL(safeUrl);
        } else if (isPersonalSlackStatus(value)) {
          setStatus(value);
          if (value.connected || input.action === "disconnect") setWaiting(false);
        } else {
          setStatus((current) => withPersonalSlackRoutineBotIds(current, value.routineBotIds));
        }
      })
      .finally(() => {
        pending.current = false;
        setBusy(false);
        setTogglingBotId(null);
      });
  };

  const act = (action: "status" | "connect" | "disconnect") => {
    if (pending.current) return;
    setBusy(true);
    run({ action });
  };

  const confirmDisconnect = () => {
    Alert.alert(
      gt`Disconnect Slack?`,
      gt`Your personal bots will stop reading Slack and all routine switches will turn off.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        { text: gt`Disconnect`, style: "destructive", onPress: () => act("disconnect") },
      ],
    );
  };

  const toggleRoutine = (botId: BotId, enabled: boolean) => {
    if (pending.current) return;
    setTogglingBotId(botId);
    run({ action: "setRoutineAccess", botId, enabled });
  };

  const refresh = useEffectEvent(() => run({ action: "status" }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Slack authorization completes in the browser, so recheck when returning to the app.
  useEffect(() => {
    if (!writable) return;
    refresh();
    const sub = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    return () => sub.remove();
  }, [writable]);

  const canSearch = hasPersonalSlackSearchScope(status);
  const canSend = hasPersonalSlackSendScope(status);
  const needsReconnect = needsPersonalSlackScopeReconnect(status);
  const title = named ? gt`Slack (${{ label: target.label }})` : gt`Slack`;

  const statusText = !writable
    ? gt`You need permission to manage this environment's settings.`
    : error
      ? error
      : status?.connected
        ? [
            status.slackUserId && status.slackTeamId
              ? gt`Connected as ${{ user: status.slackUserId }} in workspace ${{ team: status.slackTeamId }}.`
              : gt`Connected.`,
            needsReconnect
              ? gt`Reconnect to grant channel, group DM, search, and live send permissions.`
              : canSearch && canSend
                ? gt`Reads, search & mentions, and confirmed live sends enabled.`
                : canSearch
                  ? gt`Reads and search & mentions enabled.`
                  : canSend
                    ? gt`Reads and confirmed live sends enabled.`
                    : gt`Reads enabled.`,
          ].join(" ")
        : waiting
          ? gt`Finish connecting Slack in your browser, then return here.`
          : status === null
            ? gt`Checking Slack access…`
            : gt`Not connected.`;

  return (
    <View className="gap-4">
      <SettingsSection
        title={title}
        footer={gt`Connect your Slack through TruSphere so your personal bots can read your DMs, group DMs, channels, threads, and mentions, and send replies when you ask in a live chat.`}
      >
        <View className="gap-3 px-4 py-3">
          <Text className="text-sm text-foreground">{statusText}</Text>
          {writable && (
            <View className="flex-row flex-wrap gap-2">
              {status?.connected ? (
                <>
                  {needsReconnect && (
                    <Button
                      label={gt`Reconnect`}
                      size="compact"
                      tone="secondary"
                      disabled={busy}
                      onPress={() => act("connect")}
                    />
                  )}
                  <Button
                    label={gt`Disconnect`}
                    size="compact"
                    tone="danger"
                    disabled={busy}
                    onPress={confirmDisconnect}
                  />
                </>
              ) : (
                <>
                  <Button
                    label={gt`Connect Slack`}
                    size="compact"
                    tone="primary"
                    disabled={busy}
                    onPress={() => act("connect")}
                  />
                  {waiting && (
                    <Button
                      label={gt`Check status`}
                      size="compact"
                      tone="secondary"
                      disabled={busy}
                      onPress={() => act("status")}
                    />
                  )}
                </>
              )}
            </View>
          )}
        </View>
      </SettingsSection>

      {writable && status?.connected && (
        <SettingsSection
          title={gt`Routine Slack access`}
          footer={gt`Routines can only read Slack, never send messages. Team bots and shared threads never have access.`}
        >
          {personalBots.length === 0 ? (
            <View className="px-4 py-3">
              <Text className="text-sm text-muted">{gt`No personal bots yet.`}</Text>
            </View>
          ) : (
            personalBots.map((bot) => (
              <SettingsSwitchRow
                key={bot.id}
                label={bot.name}
                subtitle={gt`Allow scheduled routines to read your Slack`}
                value={isPersonalSlackRoutineEnabled(status, bot.id)}
                disabled={busy || togglingBotId !== null}
                onValueChange={(checked) => toggleRoutine(bot.id, checked)}
              />
            ))
          )}
        </SettingsSection>
      )}
    </View>
  );
}
