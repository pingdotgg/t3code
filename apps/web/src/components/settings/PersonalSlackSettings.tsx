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
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PersonalSlackAction, PersonalSlackStatus } from "@t3tools/contracts/teamRelay";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ensureLocalApi } from "~/localApi";
import { botsEnvironment } from "~/state/bots";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { useEnvironmentQueryData } from "~/state/query";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { ConfirmActionButton } from "./teamRelayCommon";

export function IntegrationsSettingsPanel() {
  const gt = useGT();
  const { environment } = useSettingsScope();
  return (
    <SettingsPageContainer>
      <SettingsSection id="slack" title={gt`Slack`}>
        {environment?.connection.phase === "connected" ? (
          <SlackConnection
            key={environment.environmentId}
            environmentId={environment.environmentId}
          />
        ) : (
          <SettingsRow title={gt`Connect to an environment first`} />
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function SlackConnection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const allowed = useAtomValue(teamRelayEnvironment.personalSlack.permissionAtom(environmentId));
  const execute = useAtomCommand(teamRelayEnvironment.personalSlack, { reportFailure: false });
  const bots = useEnvironmentQueryData(
    allowed ? botsEnvironment.list({ environmentId, input: {} }) : null,
  );
  const personalBots = eligiblePersonalSlackBots(bots?.bots ?? []);

  const [status, setStatus] = useState<PersonalSlackStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [togglingBotId, setTogglingBotId] = useState<string | null>(null);
  const pending = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);
  const [link, setLink] = useState<string | null>(null);

  const run = (input: PersonalSlackAction) => {
    if (!allowed || pending.current) return;
    pending.current = true;
    void execute({ environmentId, input })
      .then(async (result) => {
        setError(null);
        if (result._tag !== "Success") {
          if (input.action !== "setRoutineAccess") {
            setLink(null);
            setStatus(null);
          }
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
          // A popup or link preview can consume a single-use OAuth ticket before the user arrives.
          if (!window.desktopBridge) {
            window.location.assign(safeUrl);
            return;
          }
          try {
            await ensureLocalApi().shell.openExternal(safeUrl);
            setWaiting(true);
          } catch {
            setLink(safeUrl);
          }
        } else if (isPersonalSlackStatus(value)) {
          setStatus(value);
          if (value.connected || input.action === "disconnect") {
            setLink(null);
            setWaiting(false);
          }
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
    if (action !== "status") setLink(null);
    setBusy(true);
    run({ action });
  };

  const toggleRoutine = (botId: BotId, enabled: boolean) => {
    if (pending.current) return;
    setTogglingBotId(botId);
    run({ action: "setRoutineAccess", botId, enabled });
  };

  const refresh = useEffectEvent(() => run({ action: "status" }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Slack authorization completes outside the app, so recheck on return.
  useEffect(() => {
    if (!allowed) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [allowed]);

  const canSearch = hasPersonalSlackSearchScope(status);
  const canSend = hasPersonalSlackSendScope(status);
  const needsReconnect = needsPersonalSlackScopeReconnect(status);

  return (
    <>
      <SettingsRow
        serverScoped
        title={gt`Personal Slack`}
        description={gt`Connect your Slack through TruSphere so your personal bots can read your DMs, group DMs, channels, threads, and mentions, and send replies when you ask in a live chat.`}
        status={
          <div role="status">
            {!allowed ? (
              gt`You need permission to manage this environment's settings.`
            ) : error ? (
              <>
                {error}{" "}
                <Link to="/settings/messaging" className="underline">
                  <T>Messaging settings</T>
                </Link>
              </>
            ) : status?.connected ? (
              <>
                {status.slackUserId && status.slackTeamId
                  ? gt`Connected as ${{ user: status.slackUserId }} in workspace ${{ team: status.slackTeamId }}.`
                  : gt`Connected.`}{" "}
                {needsReconnect
                  ? gt`Reconnect to grant channel, group DM, search, and live send permissions.`
                  : canSearch && canSend
                    ? gt`Reads, search & mentions, and confirmed live sends enabled.`
                    : canSearch
                      ? gt`Reads and search & mentions enabled.`
                      : canSend
                        ? gt`Reads and confirmed live sends enabled.`
                        : gt`Reads enabled.`}
              </>
            ) : link ? (
              <>
                <T>Open TruSphere to finish connecting Slack:</T>{" "}
                <a
                  href={link}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                  onClick={() => setWaiting(true)}
                >
                  <T>Continue in browser</T>
                </a>
              </>
            ) : waiting ? (
              gt`Finish connecting Slack in your browser, then return here.`
            ) : status === null ? (
              gt`Checking Slack access…`
            ) : (
              gt`Not connected.`
            )}
          </div>
        }
      >
        {allowed && (
          <div className="flex flex-wrap items-center gap-2">
            {status?.connected ? (
              <>
                {needsReconnect && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => act("connect")}
                  >
                    <T>Reconnect</T>
                  </Button>
                )}
                <ConfirmActionButton
                  label={gt`Disconnect`}
                  title={gt`Disconnect Slack?`}
                  description={gt`Your personal bots will stop reading Slack and every routine switch will turn off.`}
                  confirmVariant="destructive"
                  disabled={busy}
                  onConfirm={() => act("disconnect")}
                />
              </>
            ) : (
              <>
                <Button size="sm" disabled={busy} onClick={() => act("connect")}>
                  <T>Connect Slack</T>
                </Button>
                {(waiting || link) && (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => act("status")}>
                    <T>Check status</T>
                  </Button>
                )}
              </>
            )}
          </div>
        )}
      </SettingsRow>

      {allowed && status?.connected && (
        <SettingsRow
          id="slack-routines"
          serverScoped
          title={gt`Routine Slack access`}
          description={gt`Choose which of your personal bots may read your Slack during scheduled routines (such as Inbox Triage). Routines can never send Slack messages, and team bots or shared threads never have access.`}
        >
          {personalBots.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              <T>No personal bots yet.</T>
            </span>
          ) : (
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:min-w-64">
              {personalBots.map((bot) => {
                const enabled = isPersonalSlackRoutineEnabled(status, bot.id);
                const disabled = busy || togglingBotId !== null;
                return (
                  <label
                    key={bot.id}
                    className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2 text-sm"
                  >
                    <span className="truncate font-medium">{bot.name}</span>
                    <Switch
                      checked={enabled}
                      disabled={disabled}
                      aria-label={gt`Allow ${{ name: bot.name }} routines to read Slack`}
                      onCheckedChange={(checked) => toggleRoutine(bot.id, checked)}
                    />
                  </label>
                );
              })}
            </div>
          )}
        </SettingsRow>
      )}
    </>
  );
}
