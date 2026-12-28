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
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";
import { botsEnvironment, teamRelayEnvironment } from "../messaging/messagingState.ts";
import { Note, SettingsPage } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

export function IntegrationsScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  return (
    <SettingsPage>
      <Note>
        {m(
          msg(
            "Connect your Slack through TruSphere so your personal bots can read your DMs, group DMs, channels, threads, and mentions, and send replies when you ask in a live chat.",
          ),
        )}
      </Note>
      {targets.length === 0 ? (
        <Note>{m(msg("Connect to an environment to manage Slack access."))}</Note>
      ) : (
        targets.map((target) => (
          <EnvironmentIntegrations
            key={target.environmentId}
            target={target}
            named={targets.length > 1}
          />
        ))
      )}
    </SettingsPage>
  );
}

function EnvironmentIntegrations(props: {
  readonly target: SettingsTarget;
  readonly named: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const environmentId: EnvironmentId = props.target.environmentId;
  const writable = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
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
      .then((result) => {
        setError(null);
        if (result._tag !== "Success") {
          if (input.action !== "setRoutineAccess") setStatus(null);
          setError(
            teamRelayFailure(squashAtomCommandFailure(result)) ??
              m(msg("Couldn't check Slack access.")),
          );
          return;
        }
        const value = result.value;
        if (isPersonalSlackAuthorizeResult(value)) {
          const safeUrl = parseSafePersonalSlackAuthorizeUrl(value.authorizeUrl);
          if (!safeUrl) {
            setError(m(msg("Couldn't check Slack access.")));
            return;
          }
          setWaiting(true);
          openUrl(safeUrl);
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

  const confirmDisconnect = async () => {
    const choice = await showAlert(
      m(msg("Disconnect Slack?")),
      m(msg("Your personal bots will stop reading Slack and all routine switches will turn off.")),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Disconnect")), style: "destructive" },
      ],
    );
    if (choice === 1) act("disconnect");
  };

  const toggleRoutine = (botId: BotId, enabled: boolean) => {
    if (pending.current) return;
    setTogglingBotId(botId);
    run({ action: "setRoutineAccess", botId, enabled });
  };

  const refresh = useEffectEvent(() => run({ action: "status" }));
  useEffect(() => {
    if (!writable) return;
    refresh();
  }, [writable]);

  const canSearch = hasPersonalSlackSearchScope(status);
  const canSend = hasPersonalSlackSendScope(status);
  const needsReconnect = needsPersonalSlackScopeReconnect(status);
  const sectionTitle = props.named
    ? m(msg`Slack (${{ label: props.target.label }})`)
    : m(msg("Slack"));

  const statusSubtitle = !writable
    ? m(msg("You need permission to manage this environment's settings."))
    : error
      ? error
      : status?.connected
        ? [
            status.slackUserId && status.slackTeamId
              ? m(
                  msg`Connected as ${{ user: status.slackUserId }} in workspace ${{ team: status.slackTeamId }}.`,
                )
              : m(msg("Connected.")),
            needsReconnect
              ? m(msg("Reconnect to grant channel, group DM, search, and live send permissions."))
              : canSearch && canSend
                ? m(msg("Reads, search & mentions, and confirmed live sends enabled."))
                : canSearch
                  ? m(msg("Reads and search & mentions enabled."))
                  : canSend
                    ? m(msg("Reads and confirmed live sends enabled."))
                    : m(msg("Reads enabled.")),
          ].join(" ")
        : waiting
          ? m(msg("Finish connecting Slack in your browser, then tap Check status."))
          : status === null
            ? m(msg("Checking Slack access…"))
            : m(msg("Not connected."));

  return (
    <>
      <GroupedSection title={sectionTitle} separated>
        <GroupedRow title={m(msg("Personal Slack"))} subtitle={statusSubtitle} subtitleLines={0} />
        {writable &&
          (status?.connected ? (
            <>
              {needsReconnect && (
                <GroupedRow
                  title={m(msg("Reconnect Slack"))}
                  disabled={busy}
                  onPress={() => act("connect")}
                />
              )}
              <GroupedRow
                title={m(msg("Disconnect Slack"))}
                tint={theme.danger}
                disabled={busy}
                onPress={() => void confirmDisconnect()}
              />
            </>
          ) : (
            <>
              <GroupedRow
                title={m(msg("Connect Slack"))}
                tint={theme.primary}
                disabled={busy}
                onPress={() => act("connect")}
              />
              {waiting && (
                <GroupedRow
                  title={m(msg("Check status"))}
                  disabled={busy}
                  onPress={() => act("status")}
                />
              )}
            </>
          ))}
      </GroupedSection>

      {writable && status?.connected && (
        <GroupedSection
          title={m(msg("Routine Slack access"))}
          footer={m(
            msg(
              "Routines can only read Slack, never send messages. Team bots and shared threads never have access.",
            ),
          )}
          separated
        >
          {personalBots.length === 0 ? (
            <GroupedRow title={m(msg("No personal bots yet."))} disabled />
          ) : (
            personalBots.map((bot) => {
              const enabled = isPersonalSlackRoutineEnabled(status, bot.id);
              const disabled = busy || togglingBotId !== null;
              return (
                <GroupedRow
                  key={bot.id}
                  title={bot.name}
                  subtitle={m(msg("Allow scheduled routines to read your Slack"))}
                  disabled={disabled}
                  onPress={() => toggleRoutine(bot.id, !enabled)}
                  accessory={
                    <Switch
                      value={enabled}
                      disabled={disabled}
                      inRow
                      accessibilityTitle={bot.name}
                      onChange={(checked) => toggleRoutine(bot.id, checked)}
                    />
                  }
                />
              );
            })
          )}
        </GroupedSection>
      )}
    </>
  );
}
