import { useAtomValue } from "@effect/atom-react";
import {
  createPersonalSlackPromptDismissal,
  isPersonalSlackAuthorizeResult,
  isPersonalSlackRelayReady,
  isPersonalSlackStatus,
  parseSafePersonalSlackAuthorizeUrl,
  personalSlackPrompt,
} from "@t3tools/client-runtime/personal-slack";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PersonalSlackAction,
  PersonalSlackStatus,
  TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground } from "../../lib/screenState.ts";
import { openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "../messaging/messagingState.ts";

const nitroPromptDismissal = createPersonalSlackPromptDismissal();
const NO_RELAY_STATUS = Atom.make(AsyncResult.initial<TeamRelayStatus, never>(false));

/**
 * Prompts signed-in TruSphere users on Nitro mobile to connect (or reconnect) personal Slack when
 * their account isn't connected yet. Stays hidden when Ping isn't bound or personal Slack is off.
 */
export function PersonalSlackPromptBanner({ inset = false }: { readonly inset?: boolean }) {
  const environmentId = useMessagingEnvironmentId();
  const relayResult = useAtomValue(
    environmentId === null
      ? NO_RELAY_STATUS
      : teamRelayEnvironment.status({ environmentId, input: {} }),
  );
  const relayStatus = AsyncResult.getOrElse(relayResult, () => null);
  if (environmentId === null || !relayStatus || !isPersonalSlackRelayReady(relayStatus)) {
    return null;
  }
  return (
    <PersonalSlackPromptBannerBound
      key={environmentId}
      environmentId={environmentId}
      relayStatus={relayStatus}
      inset={inset}
    />
  );
}

function PersonalSlackPromptBannerBound({
  environmentId,
  relayStatus,
  inset,
}: {
  readonly environmentId: EnvironmentId;
  readonly relayStatus: TeamRelayStatus;
  readonly inset: boolean;
}) {
  const m = useMessages();
  const theme = useTheme();
  const size = useTextRoles();
  const allowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const foreground = useAppForeground();
  const dismissed = useSyncExternalStore(
    nitroPromptDismissal.subscribe,
    nitroPromptDismissal.get,
    () => false,
  );

  const [status, setStatus] = useState<PersonalSlackStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);

  const run = (input: PersonalSlackAction) => {
    if (!allowed || pending.current) return;
    pending.current = true;
    void runAtomCommand(appAtomRegistry, teamRelayEnvironment.personalSlack, {
      environmentId,
      input,
    })
      .then((result) => {
        if (result._tag !== "Success") {
          if (input.action === "status") {
            setStatus(null);
            return;
          }
          setError(
            teamRelayFailure(squashAtomCommandFailure(result)) ??
              m(msg("Couldn't start Slack sign-in.")),
          );
          return;
        }
        setError(null);
        const value = result.value;
        if (isPersonalSlackAuthorizeResult(value)) {
          const safeUrl = parseSafePersonalSlackAuthorizeUrl(value.authorizeUrl);
          if (!safeUrl) {
            setError(m(msg("Couldn't start Slack sign-in.")));
            return;
          }
          setWaiting(true);
          openUrl(safeUrl);
        } else if (isPersonalSlackStatus(value)) {
          setStatus(value);
          if (value.connected) setWaiting(false);
        }
      })
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };

  const refresh = useEffectEvent(() => run({ action: "status" }));
  useEffect(() => {
    if (!allowed || !foreground) return;
    refresh();
  }, [allowed, foreground]);

  const prompt = personalSlackPrompt({
    environmentId,
    allowed,
    relayStatus,
    slackStatus: status,
  });

  useEffect(() => {
    if (status?.connected && prompt.kind === "hidden") nitroPromptDismissal.clear();
  }, [status?.connected, prompt.kind]);

  if (prompt.kind === "hidden" || dismissed) return null;

  const isReconnect = prompt.kind === "reconnect";
  const startConnect = () => {
    if (pending.current) return;
    setError(null);
    setBusy(true);
    run({ action: "connect" });
  };
  const checkStatus = () => {
    if (pending.current) return;
    setBusy(true);
    run({ action: "status" });
  };

  return (
    <View
      layout={{
        marginLeft: inset ? rem(1) : 0,
        marginRight: inset ? rem(1) : 0,
        marginTop: inset ? rem(0.5) : 0,
        marginBottom: inset ? rem(0.5) : 0,
        padding: rem(0.875),
        gap: rem(0.5),
        borderWidth: 1,
      }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: rem(0.875),
      }}
    >
      <Text
        fontSize={size("body")}
        fontWeight="semibold"
        color={theme.foreground}
        numberOfLines={1}
      >
        {isReconnect ? m(msg("Reconnect Slack")) : m(msg("Connect Slack"))}
      </Text>
      <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
        {isReconnect
          ? m(
              msg(
                "Reconnect your Slack account so your personal bots have every required read, search, send, and user lookup permission.",
              ),
            )
          : m(
              msg(
                "Connect your Slack account through TruSphere so your personal bots can read your DMs, channels, and mentions, and send replies when you confirm.",
              ),
            )}
      </Text>
      {error ? (
        <Text fontSize={size("footnote")} color={theme.danger} numberOfLines={0}>
          {error}
        </Text>
      ) : null}
      {waiting ? (
        <Text fontSize={size("footnote")} color={theme.muted} numberOfLines={0}>
          {m(msg("Finish connecting Slack in your browser, then return here."))}
        </Text>
      ) : null}
      <View
        layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: rem(0.5) }}
      >
        <Button
          compact
          tone="primary"
          label={isReconnect ? m(msg("Reconnect Slack")) : m(msg("Connect Slack"))}
          disabled={busy}
          onPress={startConnect}
        />
        {waiting ? (
          <Button
            compact
            tone="secondary"
            label={m(msg("Check status"))}
            disabled={busy}
            onPress={checkStatus}
          />
        ) : null}
        <Button
          compact
          tone="text"
          label={m(msg("Not now"))}
          onPress={nitroPromptDismissal.dismiss}
        />
      </View>
    </View>
  );
}
