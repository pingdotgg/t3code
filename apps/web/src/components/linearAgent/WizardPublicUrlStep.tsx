import { LINEAR_AGENT_SLOW_LATENCY_MS } from "@t3tools/client-runtime/linear-agent/presentation";
import {
  normalizePublicUrl,
  type LinearAgentPublicUrlCheckResult,
  type LinearAgentStatus,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { useAtomCommand } from "../../state/use-atom-command";
import { linearAgentEnvironment } from "../../state/linearAgent";
import type { EnvironmentId } from "@t3tools/contracts";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { PublicUrlInstructions } from "./PublicUrlInstructions";
import { Field, linearAgentFailureText } from "./linearAgentShared";

export function WizardPublicUrlStep({
  environmentId,
  status,
}: {
  readonly environmentId: EnvironmentId;
  readonly status: LinearAgentStatus;
}) {
  const gt = useGT();
  const saveApp = useAtomCommand(linearAgentEnvironment.saveApp, { reportFailure: false });
  const checkUrl = useAtomCommand(linearAgentEnvironment.checkPublicUrl, { reportFailure: false });
  const [draft, setDraft] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<LinearAgentPublicUrlCheckResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const value = draft ?? status.publicUrl ?? "";
  const parsed = normalizePublicUrl(value);
  const inlineError = value.trim() !== "" && !parsed.ok ? parsed.error : null;
  const shown = result ?? status.publicUrlCheck;
  const shownMatches = shown !== null && parsed.ok && shown.url === parsed.url;

  const check = async () => {
    if (!parsed.ok) return;
    setChecking(true);
    setFailure(null);
    const saved = await saveApp({ environmentId, input: { publicUrl: parsed.url } });
    if (saved._tag !== "Success") {
      setFailure(linearAgentFailureText(saved, gt`Could not save the URL.`));
      setChecking(false);
      return;
    }
    const checked = await checkUrl({ environmentId, input: { url: parsed.url } });
    if (checked._tag === "Success") setResult(checked.value);
    else setFailure(linearAgentFailureText(checked, gt`The check failed.`));
    setChecking(false);
  };

  return (
    <div className="space-y-4 text-sm">
      <p className="text-muted-foreground">
        <T>
          Linear sends events to this host, so it needs an https address Linear can reach. Pick a
          way to publish it, then enter the address and check it.
        </T>
      </p>
      <PublicUrlInstructions listenPort={status.listenPort} />
      <Field label={gt`Public URL`} htmlFor="linear-agent-public-url">
        <div className="flex items-start gap-2">
          <Input
            id="linear-agent-public-url"
            className="min-w-0 flex-1"
            size="sm"
            value={value}
            placeholder="https://j4.example.com"
            aria-invalid={inlineError !== null}
            onChange={(event) => {
              setDraft(event.target.value);
              setResult(null);
            }}
            spellCheck={false}
            autoCapitalize="off"
          />
          <Button
            size="sm"
            variant="outline"
            disabled={!parsed.ok || checking}
            onClick={() => void check()}
          >
            {checking ? <Spinner className="size-3.5" /> : null}
            <T>Check</T>
          </Button>
        </div>
        {inlineError ? <p className="text-xs text-destructive">{inlineError}</p> : null}
        {parsed.ok && parsed.warning && !(shownMatches && shown?.ok) ? (
          <p className="text-xs text-warning-foreground">{parsed.warning}</p>
        ) : null}
      </Field>
      {failure ? <p className="text-xs text-destructive">{failure}</p> : null}
      {shownMatches && shown ? <CheckOutcome check={shown} /> : null}
    </div>
  );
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
          ? gt`Reachable from the internet.`
          : gt`Reachable from the internet · ${{ ms: check.latencyMs }} ms`}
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
