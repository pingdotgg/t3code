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
import { useNavigation } from "@react-navigation/native";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { AppState, Linking, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { teamRelayEnvironment, useMessagingEnvironmentId } from "../messaging/messagingState";

const mobilePromptDismissal = createPersonalSlackPromptDismissal();

/**
 * Prompts signed-in TruSphere users on mobile to connect (or reconnect) personal Slack when
 * their account isn't connected yet. Stays quiet when Ping isn't bound or personal Slack is off.
 */
export function PersonalSlackPromptCard({ className }: { readonly className?: string }) {
  const environmentId = useMessagingEnvironmentId();
  const relayQuery = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
  );
  const relayStatus = relayQuery.data;
  if (environmentId === null || !relayStatus || !isPersonalSlackRelayReady(relayStatus)) {
    return null;
  }
  return (
    <PersonalSlackPromptCardBound
      key={environmentId}
      environmentId={environmentId}
      relayStatus={relayStatus}
      className={className}
    />
  );
}

function PersonalSlackPromptCardBound({
  environmentId,
  relayStatus,
  className,
}: {
  readonly environmentId: EnvironmentId;
  readonly relayStatus: TeamRelayStatus;
  readonly className?: string | undefined;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const allowed = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const dismissed = useSyncExternalStore(
    mobilePromptDismissal.subscribe,
    mobilePromptDismissal.get,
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
      .then(async (result) => {
        if (result._tag !== "Success") {
          if (input.action === "status") {
            setStatus(null);
            return;
          }
          setError(
            teamRelayFailure(squashAtomCommandFailure(result)) ?? gt`Couldn't start Slack sign-in.`,
          );
          return;
        }
        setError(null);
        const value = result.value;
        if (isPersonalSlackAuthorizeResult(value)) {
          const safeUrl = parseSafePersonalSlackAuthorizeUrl(value.authorizeUrl);
          if (!safeUrl) {
            setError(gt`Couldn't start Slack sign-in.`);
            return;
          }
          setWaiting(true);
          await Linking.openURL(safeUrl);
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Slack authorization completes outside the app, so recheck status on mount and when returning to the foreground.
  useEffect(() => {
    if (!allowed) return;
    refresh();
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") refresh();
    });
    return () => subscription.remove();
  }, [allowed]);

  const prompt = personalSlackPrompt({
    environmentId,
    allowed,
    relayStatus,
    slackStatus: status,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears session dismissal once Slack connects so a later disconnect prompts again.
  useEffect(() => {
    if (status?.connected && prompt.kind === "hidden") mobilePromptDismissal.clear();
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
      className={className ?? "mx-4 mb-2 rounded-2xl border border-border bg-surface px-4 py-3.5"}
    >
      <View className="gap-1.5">
        <Text className="text-sm font-semibold text-foreground">
          {isReconnect ? gt`Reconnect Slack` : gt`Connect Slack`}
        </Text>
        <Text className="text-xs leading-5 text-foreground-muted">
          {isReconnect
            ? gt`Reconnect your Slack account so your personal bots have every required read, search, send, and user lookup permission.`
            : gt`Connect your Slack account through TruSphere so your personal bots can read your DMs, channels, and mentions, and send replies when you confirm.`}
        </Text>
        {error ? <Text className="text-xs text-danger-foreground">{error}</Text> : null}
        {waiting ? (
          <Text className="text-xs text-foreground-muted">
            {gt`Finish connecting Slack in your browser, then return here.`}
          </Text>
        ) : null}
        <View className="mt-1.5 flex-row flex-wrap items-center gap-2">
          <Button
            size="compact"
            tone="primary"
            label={isReconnect ? gt`Reconnect Slack` : gt`Connect Slack`}
            disabled={busy}
            onPress={startConnect}
          />
          {waiting ? (
            <Button
              size="compact"
              tone="secondary"
              label={gt`Check status`}
              disabled={busy}
              onPress={checkStatus}
            />
          ) : (
            <Button
              size="compact"
              tone="secondary"
              label={gt`Settings`}
              onPress={() => navigation.navigate("SettingsIntegrations")}
            />
          )}
          <Button
            size="compact"
            tone="text"
            label={gt`Not now`}
            onPress={mobilePromptDismissal.dismiss}
          />
        </View>
      </View>
    </View>
  );
}
