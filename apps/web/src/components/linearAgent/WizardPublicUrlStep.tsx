import { LINEAR_AGENT_SLOW_LATENCY_MS } from "@t3tools/client-runtime/linear-agent/presentation";
import { type LinearAgentPublicUrlCheckResult, type LinearAgentStatus } from "@t3tools/contracts";
import { useRouter } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { linearAgentEnvironment } from "../../state/linearAgent";
import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { Field, linearAgentFailureText } from "./linearAgentShared";
import { useLinearAgentWizardStore } from "./linearAgentWizardStore";

export function WizardPublicUrlStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const router = useRouter();
  const closeWizard = useLinearAgentWizardStore((state) => state.closeWizard);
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
          Linear sends events to this host, so it needs an https address Linear can reach. This is
          the same public address pairing links use. Set it, or start a tunnel, in Public access
          settings.
        </T>
      </p>
      <Field label={gt`Public URL`}>
        <div className="flex flex-wrap items-center gap-2">
          <code className="min-w-0 flex-1 basis-full truncate font-mono text-xs sm:basis-0">
            {status.publicUrl ?? gt`Not set`}
          </code>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              closeWizard();
              void router.navigate({ to: "/settings/access" });
            }}
          >
            <T>Open Public access settings</T>
          </Button>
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
      <TunnelNote tunnel={status.tunnel} publicUrl={status.publicUrl} />
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {shownMatches && shown ? <CheckOutcome check={shown} /> : null}
    </div>
  );
}

/** The tunnel's state, so a stopped or restarting tunnel is not mistaken for a bad address. */
function TunnelNote({
  tunnel,
  publicUrl,
}: {
  readonly tunnel: LinearAgentStatus["tunnel"];
  readonly publicUrl: string | null;
}) {
  const gt = useGT();
  if (tunnel.state === "off") {
    return publicUrl === null ? (
      <p className="text-xs text-muted-foreground">
        <T>No public URL is set and no tunnel is running.</T>
      </p>
    ) : null;
  }
  if (tunnel.state === "running") {
    return (
      <p className="text-xs text-muted-foreground">
        <T>A tunnel provides this address. It can change when the tunnel restarts.</T>
      </p>
    );
  }
  const text =
    tunnel.state === "starting"
      ? gt`The tunnel is starting. The address appears here when it is up.`
      : tunnel.state === "cli-missing"
        ? gt`The tunnel command is not installed on this machine.`
        : gt`The tunnel stopped: ${{ error: tunnel.error }}`;
  return <p className="text-xs text-warning-foreground">{text}</p>;
}

function CheckOutcome({ check }: { readonly check: LinearAgentPublicUrlCheckResult }) {
  const gt = useGT();
  if (!check.ok) {
    const what = (() => {
      switch (check.failure) {
        case "invalid":
          return gt`The address is not valid.`;
        case "dns":
          return gt`The name does not resolve.`;
        case "tls":
          return gt`The TLS certificate is not valid.`;
        case "timeout":
          return gt`The host did not answer in time.`;
        case "unreachable":
          return gt`The host could not be reached.`;
        case "other-host":
          return gt`The address answers, but not from this host.`;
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
          ? gt`This host answers at that address.`
          : gt`This host answers at that address · ${{ ms: check.latencyMs }} ms`}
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
