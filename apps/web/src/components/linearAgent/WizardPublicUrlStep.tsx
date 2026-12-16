import { LINEAR_AGENT_SLOW_LATENCY_MS } from "@t3tools/client-runtime/linear-agent/presentation";
import {
  publicAccessDraftFromSettings,
  publicAccessTunnelIsEphemeral,
  publicAccessTunnelStatusText,
} from "@t3tools/client-runtime/state/public-access";
import {
  type EnvironmentId,
  type LinearAgentPublicUrlCheckResult,
  type LinearAgentStatus,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { linearAgentEnvironment } from "../../state/linearAgent";
import { usePublicAccess, usePublicAccessSettings } from "../../state/publicAccess";
import { PublicAccessInstallButton } from "../settings/PublicAccessSection";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Field, linearAgentFailureText, OpenPublicAccessButton } from "./linearAgentShared";

export function WizardPublicUrlStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const checkUrl = useAtomCommand(linearAgentEnvironment.checkPublicUrl, { reportFailure: false });
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<LinearAgentPublicUrlCheckResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const shown = result ?? status.publicUrlCheck;
  const shownMatches = shown !== null && shown.url === status.publicUrl;

  const check = async () => {
    setChecking(true);
    setFailure(null);
    const checked = await checkUrl({ environmentId, input: {} });
    if (checked._tag === "Success") setResult(checked.value);
    else setFailure(linearAgentFailureText(checked, gt`The check failed.`));
    setChecking(false);
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Linear sends events to this host, so it needs an https public URL Linear can reach.
          Pairing links use the same public URL. Set it, or start a tunnel, in Public access
          settings.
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
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {shownMatches && shown ? <CheckOutcome check={shown} /> : null}
    </div>
  );
}

/** The tunnel's state in Public access's words, so a stopped or restarting tunnel is not mistaken for a bad public URL. */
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
          restarts, and the Linear app then needs the new one.
        </T>
      </p>
    ) : null;
  }
  return publicUrl === null ? (
    <p className="text-xs text-muted-foreground">
      <T>No public URL is set and no tunnel is running.</T>
    </p>
  ) : null;
}

function CheckOutcome({ check }: { readonly check: LinearAgentPublicUrlCheckResult }) {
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
          <T>
            This is slow. Linear expects an answer within a few seconds and may retry or disable the
            webhook.
          </T>
        </p>
      ) : null}
      {check.warning ? <p className="text-warning-foreground">{check.warning}</p> : null}
    </div>
  );
}
