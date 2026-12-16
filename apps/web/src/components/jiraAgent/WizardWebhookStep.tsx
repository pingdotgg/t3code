import { LINEAR_AGENT_SLOW_LATENCY_MS } from "@t3tools/client-runtime/linear-agent/presentation";
import { jiraAgentWebhookModeLabel } from "@t3tools/client-runtime/jira-agent/presentation";
import {
  publicAccessDraftFromSettings,
  publicAccessTunnelIsEphemeral,
  publicAccessTunnelStatusText,
} from "@t3tools/client-runtime/state/public-access";
import type {
  EnvironmentId,
  JiraAgentPublicUrlCheckResult,
  JiraAgentStatus,
  JiraAgentWebhookValues,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { jiraAgentEnvironment } from "../../state/jiraAgent";
import { usePublicAccess, usePublicAccessSettings } from "../../state/publicAccess";
import { useAtomCommand } from "../../state/use-atom-command";
import { PublicAccessInstallButton } from "../settings/PublicAccessSection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import {
  CopyRow,
  Field,
  findJiraAgentAccount,
  jiraAgentFailureText,
  type JiraAgentCommandResult,
  OpenPublicAccessButton,
  type JiraAgentAccountRef,
} from "./jiraAgentShared";

export function WizardWebhookStep({
  environmentId,
  status,
  accountRef,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
  readonly accountRef: JiraAgentAccountRef | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const checkUrl = useAtomCommand(jiraAgentEnvironment.checkPublicUrl, { reportFailure: false });
  const registerWebhook = useAtomCommand(jiraAgentEnvironment.registerWebhook, {
    reportFailure: false,
  });
  const showWebhook = useAtomCommand(jiraAgentEnvironment.showWebhook, { reportFailure: false });
  const chooseWebhook = useAtomCommand(jiraAgentEnvironment.chooseWebhook, {
    reportFailure: false,
  });
  const removeWebhook = useAtomCommand(jiraAgentEnvironment.removeWebhook, {
    reportFailure: false,
  });
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<JiraAgentPublicUrlCheckResult | null>(null);
  const [values, setValues] = useState<JiraAgentWebhookValues | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const account = accountRef === undefined ? undefined : findJiraAgentAccount(status, accountRef);
  const shown = result ?? status.publicUrlCheck;
  const shownMatches = shown !== null && shown.url === status.publicUrl;

  const check = async () => {
    setChecking(true);
    setFailure(null);
    const checked = await checkUrl({ environmentId, input: {} });
    if (checked._tag === "Success") setResult(checked.value);
    else setFailure(jiraAgentFailureText(checked, gt`The check failed.`));
    setChecking(false);
  };

  const run = async (action: () => Promise<JiraAgentCommandResult>, fallback: string) => {
    setBusy(true);
    setFailure(null);
    const outcome = await action();
    setBusy(false);
    if (outcome._tag !== "Success") {
      setFailure(jiraAgentFailureText(outcome, fallback));
      return false;
    }
    return true;
  };

  const show = async () => {
    if (!account) return;
    setBusy(true);
    setFailure(null);
    const shownValues = await showWebhook({
      environmentId,
      input: { accountId: account.accountId },
    });
    setBusy(false);
    if (shownValues._tag === "Success") setValues(shownValues.value.values);
    else setFailure(jiraAgentFailureText(shownValues, gt`Could not load the webhook values.`));
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          The agent always polls Jira. A webhook makes it react within seconds and is the only way
          it sees a /j4 comment on an issue it has not worked on yet. Without a webhook, start work
          by assigning the issue or adding a label.
        </T>
      </p>
      <Field label={gt`Public URL`}>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 basis-full truncate font-mono text-xs sm:basis-0">
            {status.publicUrl ?? gt`Not set`}
          </code>
          <OpenPublicAccessButton environmentId={environmentId} size="sm" />
          <Button
            size="sm"
            variant="outline"
            disabled={status.publicUrl === null || checking}
            onClick={() => void check()}
          >
            {checking ? <Spinner className="size-3.5" /> : null}
            <T>Check</T>
          </Button>
        </div>
      </Field>
      <TunnelNote environmentId={environmentId} publicUrl={status.publicUrl} />
      {shownMatches && shown ? <CheckOutcome check={shown} /> : null}
      <div className="space-y-3 rounded-xl border border-border/60 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium">
            <T>Webhook</T>
          </span>
          {account ? (
            <Badge variant={account.webhook.mode === "none" ? "outline" : "success"} size="sm">
              {jiraAgentWebhookModeLabel(account.webhook.mode, m)}
            </Badge>
          ) : null}
        </div>
        {account === undefined ? (
          <p className="text-xs text-muted-foreground">
            <T>Choose an account first.</T>
          </p>
        ) : (
          <>
            {account.webhook.canRegister === false ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  This account cannot create webhooks (Jira administrator permission is missing).
                  Show the values to a Jira administrator, or skip and use polling only.
                </T>
              </p>
            ) : null}
            <div className="flex flex-wrap gap-2">
              {account.webhook.canRegister === true ? (
                <Button
                  size="sm"
                  disabled={busy || status.publicUrl === null}
                  onClick={() =>
                    void run(
                      () =>
                        registerWebhook({
                          environmentId,
                          input: { accountId: account.accountId },
                        }),
                      gt`Could not register the webhook.`,
                    )
                  }
                >
                  {busy ? <Spinner className="size-3.5" /> : null}
                  <T>Register webhook</T>
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={busy || status.publicUrl === null}
                onClick={() => void show()}
              >
                <T>Show values to paste</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void run(
                    () =>
                      chooseWebhook({
                        environmentId,
                        input: { accountId: account.accountId, choice: "skip" },
                      }),
                    gt`Could not save the choice.`,
                  ).then((ok) => (ok ? setValues(null) : undefined))
                }
              >
                <T>Skip, polling only</T>
              </Button>
              {account.webhook.mode === "registered" ? (
                <Button
                  size="sm"
                  variant="ghost-destructive"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () =>
                        removeWebhook({
                          environmentId,
                          input: { accountId: account.accountId },
                        }),
                      gt`Could not remove the webhook.`,
                    )
                  }
                >
                  <T>Remove webhook</T>
                </Button>
              ) : null}
            </div>
            {status.publicUrl === null ? (
              <p className="text-xs text-warning-foreground">
                <T>A webhook needs a public URL. Set one above, or skip.</T>
              </p>
            ) : null}
            {values ? (
              <div className="space-y-2">
                <p className="text-xs text-muted-foreground">
                  <T>
                    In Jira, open System → WebHooks (Jira administrator) and create a webhook with
                    these values. Older Jira Data Center versions may not sign deliveries; then the
                    secret is not checked and the secret URL alone protects the webhook.
                  </T>
                </p>
                <CopyRow label={gt`Name`} value={values.name} />
                <CopyRow label={gt`URL`} value={values.url} />
                <CopyRow label={gt`Secret`} value={values.secret} />
                <CopyRow label={gt`Events`} value={values.events.join("\n")} multiline />
                <CopyRow label={gt`JQL filter`} value={values.jql} multiline />
                <div>
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          chooseWebhook({
                            environmentId,
                            input: { accountId: account.accountId, choice: "manual" },
                          }),
                        gt`Could not save the choice.`,
                      ).then((ok) => (ok ? setValues(null) : undefined))
                    }
                  >
                    <T>I added the webhook in Jira</T>
                  </Button>
                </div>
              </div>
            ) : null}
          </>
        )}
        {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      </div>
    </div>
  );
}

/** The tunnel's state in Public access's words, so a stopped tunnel is not mistaken for a bad URL. */
function TunnelNote({
  environmentId,
  publicUrl,
}: {
  readonly environmentId: EnvironmentId;
  readonly publicUrl: string | null;
}) {
  const m = useMessages();
  const { tunnel } = usePublicAccess(environmentId);
  const settings = usePublicAccessSettings(environmentId);
  const statusText = publicAccessTunnelStatusText(tunnel, m);
  if (statusText !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <p
          className={
            tunnel.state === "starting" ? "text-muted-foreground" : "text-warning-foreground"
          }
        >
          {statusText}
        </p>
        {tunnel.state === "cli-missing" ? (
          <PublicAccessInstallButton provider={tunnel.provider} size="xs" />
        ) : null}
      </div>
    );
  }
  if (tunnel.state === "running") {
    return publicAccessTunnelIsEphemeral(publicAccessDraftFromSettings(settings)) ? (
      <p className="text-xs text-warning-foreground">
        <T>
          A tunnel without a fixed name provides this public URL. It changes when the tunnel
          restarts, and the Jira webhook then needs the new one.
        </T>
      </p>
    ) : null;
  }
  return publicUrl === null ? (
    <p className="text-xs text-muted-foreground">
      <T>No public URL is set and no tunnel is running. The agent will only poll.</T>
    </p>
  ) : null;
}

function CheckOutcome({ check }: { readonly check: JiraAgentPublicUrlCheckResult }) {
  const gt = useGT();
  if (!check.ok) {
    const what = (() => {
      switch (check.failure) {
        case "invalid":
          return gt`The public URL is not valid.`;
        case "dns":
          return gt`The name does not resolve.`;
        case "tls":
          return gt`The TLS certificate is not valid.`;
        case "timeout":
          return gt`The host did not answer in time.`;
        case "unreachable":
          return gt`The host could not be reached.`;
        case "other-host":
          return gt`The public URL answers, but not from this host.`;
        case null:
          return gt`The check failed.`;
      }
    })();
    return (
      <p role="alert" className="text-xs text-destructive">
        {check.failure === null ? (check.message ?? what) : what}
      </p>
    );
  }
  const slow = check.latencyMs !== null && check.latencyMs > LINEAR_AGENT_SLOW_LATENCY_MS;
  return (
    <div className="space-y-1 text-xs">
      <p className="text-success-foreground">
        {check.latencyMs === null
          ? gt`This host answers at the public URL.`
          : gt`This host answers at the public URL · ${{ ms: check.latencyMs }} ms`}
      </p>
      {slow ? (
        <p className="text-warning-foreground">
          <T>This is slow. Jira may time out and retry or disable the webhook.</T>
        </p>
      ) : null}
      {check.warning ? <p className="text-warning-foreground">{check.warning}</p> : null}
    </div>
  );
}
