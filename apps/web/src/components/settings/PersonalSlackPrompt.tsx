import { useAtomValue } from "@effect/atom-react";
import {
  createPersonalSlackPromptDismissal,
  isPersonalSlackAuthorizeResult,
  isPersonalSlackRelayReady,
  isPersonalSlackStatus,
  parseSafePersonalSlackAuthorizeUrl,
  personalSlackPrompt,
} from "@t3tools/client-runtime/personal-slack";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PersonalSlackAction,
  PersonalSlackStatus,
  TeamRelayStatus,
} from "@t3tools/contracts/teamRelay";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { XIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";

import { cn } from "~/lib/utils";
import { ensureLocalApi } from "~/localApi";
import { useEnvironmentQuery } from "~/state/query";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { Button } from "../ui/button";

const webPromptDismissal = createPersonalSlackPromptDismissal(() =>
  typeof window === "undefined" ? null : window.sessionStorage,
);

/**
 * Prompts signed-in TruSphere users to connect (or reconnect) personal Slack when their account
 * isn't connected yet. Stays hidden while Ping isn't bound or when personal Slack isn't enabled
 * on the TruSphere server.
 */
export function PersonalSlackPrompt({
  variant,
  dismissible = true,
  className,
  onNavigate,
}: {
  readonly variant: "card" | "panel";
  readonly dismissible?: boolean;
  readonly className?: string;
  readonly onNavigate?: () => void;
}) {
  const messages = useMessages();
  const environmentId = useTeamRelayChatEnvironmentId();
  const relayQuery = useEnvironmentQuery(
    environmentId === null ? null : teamRelayEnvironment.status({ environmentId, input: {} }),
    messages,
  );
  const relayStatus = relayQuery.data;
  if (environmentId === null || !relayStatus || !isPersonalSlackRelayReady(relayStatus)) {
    return null;
  }
  return (
    <PersonalSlackPromptBound
      key={environmentId}
      environmentId={environmentId}
      relayStatus={relayStatus}
      variant={variant}
      dismissible={dismissible}
      className={className}
      onNavigate={onNavigate}
    />
  );
}

function PersonalSlackPromptBound({
  environmentId,
  relayStatus,
  variant,
  dismissible,
  className,
  onNavigate,
}: {
  readonly environmentId: EnvironmentId;
  readonly relayStatus: TeamRelayStatus;
  readonly variant: "card" | "panel";
  readonly dismissible: boolean;
  readonly className?: string | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const gt = useGT();
  const allowed = useAtomValue(teamRelayEnvironment.personalSlack.permissionAtom(environmentId));
  const execute = useAtomCommand(teamRelayEnvironment.personalSlack, { reportFailure: false });
  const dismissed = useSyncExternalStore(
    webPromptDismissal.subscribe,
    webPromptDismissal.get,
    () => false,
  );

  const [status, setStatus] = useState<PersonalSlackStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = useRef(false);

  const run = (input: PersonalSlackAction) => {
    if (!allowed || pending.current) return;
    pending.current = true;
    void execute({ environmentId, input })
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
          if (value.connected) {
            setWaiting(false);
            setLink(null);
          }
        }
      })
      .finally(() => {
        pending.current = false;
        setBusy(false);
      });
  };

  const refresh = useEffectEvent(() => run({ action: "status" }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Slack authorization completes outside the app, so poll status on mount and window focus.
  useEffect(() => {
    if (!allowed) return;
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [allowed]);

  const prompt = personalSlackPrompt({
    environmentId,
    allowed,
    relayStatus,
    slackStatus: status,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears session dismissal once Slack connects so a later disconnect prompts again.
  useEffect(() => {
    if (status?.connected && prompt.kind === "hidden") webPromptDismissal.clear();
  }, [status?.connected, prompt.kind]);

  if (prompt.kind === "hidden" || (dismissible && dismissed)) return null;

  const isReconnect = prompt.kind === "reconnect";
  const card = variant === "card";
  const startConnect = () => {
    if (pending.current) return;
    setLink(null);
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
    <section
      aria-label={isReconnect ? gt`Reconnect Slack` : gt`Connect Slack`}
      className={cn(
        "relative flex flex-col gap-2",
        card
          ? "mx-2 rounded-md border border-sidebar-border/60 p-3 text-sidebar-muted-foreground text-xs"
          : "w-full max-w-lg rounded-md border border-border bg-messaging-elevated p-4 text-left text-messaging-muted text-sm",
        className,
      )}
    >
      {dismissible ? (
        <div className="absolute top-1.5 right-1.5">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Hide until next time`}
            title={gt`Hide until next time`}
            onClick={webPromptDismissal.dismiss}
          >
            <XIcon />
          </Button>
        </div>
      ) : null}
      <p
        className={cn(
          "font-medium text-foreground",
          dismissible && "pe-6",
          card ? "text-xs" : "text-sm",
        )}
      >
        {isReconnect ? <T>Reconnect Slack</T> : <T>Connect Slack</T>}
      </p>
      <p>
        {isReconnect ? (
          <T>
            Reconnect your Slack account so your personal bots have every required read, search,
            send, and user lookup permission.
          </T>
        ) : (
          <T>
            Connect your Slack account through TruSphere so your personal bots can read your DMs,
            channels, and mentions, and send replies when you confirm.
          </T>
        )}
      </p>
      {error ? <p className="text-destructive">{error}</p> : null}
      {link ? (
        <p>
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
        </p>
      ) : waiting ? (
        <p>
          <T>Finish connecting Slack in your browser, then return here.</T>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button size={card ? "xs" : "sm"} disabled={busy} onClick={startConnect}>
          {isReconnect ? <T>Reconnect Slack</T> : <T>Connect Slack</T>}
        </Button>
        {waiting || link ? (
          <Button size={card ? "xs" : "sm"} variant="outline" disabled={busy} onClick={checkStatus}>
            <T>Check status</T>
          </Button>
        ) : (
          <Button
            size={card ? "xs" : "sm"}
            variant="ghost"
            render={<Link to="/settings/integrations" onClick={onNavigate} />}
          >
            <T>Settings</T>
          </Button>
        )}
      </div>
    </section>
  );
}
