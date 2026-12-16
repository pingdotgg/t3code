import {
  jiraAgentPublicUrlState,
  jiraAgentWebhookNeedsUpdate,
} from "@t3tools/client-runtime/jira-agent/presentation";
import { publicAccessTunnelStatusText } from "@t3tools/client-runtime/state/public-access";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, IssueTrackerAccountId, JiraAgentStatus } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useMessages } from "gt-react";

import { usePublicAccess } from "../../state/publicAccess";
import { PublicAccessInstallButton } from "../settings/PublicAccessSection";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { CopyRow } from "../linearAgent/linearAgentShared";
import { useJiraAgentWizardStore } from "./jiraAgentWizardStore";

export { CopyRow, Field } from "../linearAgent/linearAgentShared";

/** A tracker's first account has no id, so `null` is a valid account reference. */
export type JiraAgentAccountRef = IssueTrackerAccountId | null;

/** The server's own words for a failed Jira agent request, else the fallback. */
export type JiraAgentCommandResult = AtomCommandResult<unknown, unknown>;

export function jiraAgentFailureText(result: JiraAgentCommandResult, fallback: string): string {
  if (result._tag === "Success") return fallback;
  const error = squashAtomCommandFailure(result);
  return typeof error === "object" && error !== null && "message" in error
    ? String((error as { message: unknown }).message) || fallback
    : fallback;
}

export function findJiraAgentAccount(status: JiraAgentStatus, ref: JiraAgentAccountRef) {
  return status.accounts.find((account) => account.accountId === ref);
}

/**
 * Opens Settings → Sharing & access → Public access on this host. A link, not a button, so a
 * read-only (disabled) fieldset around it leaves it working.
 */
export function OpenPublicAccessButton({
  environmentId,
  size = "xs",
}: {
  readonly environmentId: EnvironmentId;
  readonly size?: "xs" | "sm";
}) {
  const closeWizard = useJiraAgentWizardStore((state) => state.closeWizard);
  return (
    <Button
      size={size}
      variant="outline"
      render={
        <Link
          to="/settings/access"
          search={{ machine: environmentId }}
          hash="public-access"
          onClick={closeWizard}
        />
      }
    >
      <T>Open Public access settings</T>
    </Button>
  );
}

/**
 * Shown when Jira may not reach the webhook: the tunnel is starting or failed, there is no public
 * URL, or it differs from the one a webhook was set up with. Polling keeps working meanwhile.
 */
export function JiraPublicUrlNotice({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: JiraAgentStatus;
}) {
  const m = useMessages();
  const publicAccess = usePublicAccess(environmentId);
  const state = jiraAgentPublicUrlState(status, publicAccess);
  if (state === null) return null;
  if (state === "starting") {
    return (
      <p className="text-xs text-muted-foreground">
        <T>The tunnel is starting. The Jira agent receives webhooks again once it is up.</T>
      </p>
    );
  }
  if (state === "changed") {
    const stale = status.accounts.filter(jiraAgentWebhookNeedsUpdate);
    return (
      <Alert variant="warning" size="compact">
        <AlertTitle>
          <T>The public URL changed.</T>
        </AlertTitle>
        <AlertDescription>
          <p>
            <T>
              Jira still sends webhooks to the old address. Replace the URL in the Jira webhook with
              the one shown here. The agent keeps polling in the meantime.
            </T>
          </p>
          {stale.map((account) =>
            account.webhook.hookUrl === null ? null : (
              <CopyRow
                key={account.accountId ?? ""}
                label={account.displayName}
                value={account.webhook.hookUrl}
              />
            ),
          )}
        </AlertDescription>
      </Alert>
    );
  }
  const tunnel = publicAccess.tunnel;
  return (
    <Alert variant="warning" size="compact">
      <AlertTitle>
        <T>This host has no public URL right now.</T>
      </AlertTitle>
      <AlertDescription>
        {state === "failed" ? (
          <>
            <p>{publicAccessTunnelStatusText(tunnel, m)}</p>
            <p>
              <T>
                Jira cannot reach this host, so webhooks do not arrive. The agent still polls. Fix
                the tunnel in Settings → Sharing & access.
              </T>
            </p>
          </>
        ) : (
          <p>
            <T>
              Jira cannot reach this host, so webhooks do not arrive. The agent still polls. Set a
              public URL or start a tunnel in Settings → Sharing & access.
            </T>
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          <OpenPublicAccessButton environmentId={environmentId} />
          {tunnel.state === "cli-missing" ? (
            <PublicAccessInstallButton provider={tunnel.provider} size="xs" />
          ) : null}
        </div>
      </AlertDescription>
    </Alert>
  );
}
