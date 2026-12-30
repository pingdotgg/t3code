import { useAtomValue } from "@effect/atom-react";
import { isPingFeatureOn } from "@t3tools/client-runtime/ping-features";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { teamRelayFailure } from "@t3tools/client-runtime/state/team-relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PingWebhookInput, PingWebhookResult } from "@t3tools/contracts/pingAdmin";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "~/state/server";
import { teamRelayEnvironment } from "~/state/teamRelay";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

interface Props {
  environmentId: EnvironmentId;
  groupId: string;
  canCreate: boolean;
}
export function PingWebhooks(props: Props) {
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  return isPingFeatureOn(config, "webhooks") ? <Permitted {...props} /> : null;
}

function Permitted(props: Props) {
  const allowed = useAtomValue(
    teamRelayEnvironment.pingWebhooks.permissionAtom(props.environmentId),
  );
  return allowed ? <Manage key={props.groupId} {...props} /> : null;
}

function Manage({ environmentId, groupId, canCreate }: Props) {
  const gt = useGT();
  const [result, setResult] = useState<PingWebhookResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = useAtomCommand(teamRelayEnvironment.pingWebhooks, {
    label: "Ping webhooks",
    reportFailure: false,
  });
  const act = async (input: PingWebhookInput) => {
    setBusy(true);
    setFailure(null);
    const exit = await run({ environmentId, input });
    setBusy(false);
    if (exit._tag === "Success") setResult(exit.value);
    else
      setFailure(
        teamRelayFailure(squashAtomCommandFailure(exit)) ?? gt`Could not manage webhooks.`,
      );
  };
  return (
    <section className="grid gap-2 text-sm" aria-label={gt`Incoming webhooks`}>
      {result === null ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void act({ _tag: "list", groupId })}
          >
            <T>Manage incoming webhooks</T>
          </Button>
        </div>
      ) : (
        <>
          <h3 className="font-medium">
            <T>Webhooks made on this computer</T>
          </h3>
          <p className="text-messaging-muted">
            <T>
              Other computers may have their own webhooks for this channel. Anyone with the URL can
              post to this channel through your account. This computer and its tunnel must be on.
            </T>
          </p>
          {result.hookUrl ? (
            <label className="grid gap-1">
              <T>Copy this secret URL now. It won't be shown again.</T>
              <Input
                readOnly
                value={result.hookUrl}
                onFocus={(event) => event.currentTarget.select()}
              />
            </label>
          ) : null}
          <ul className="max-h-44 overflow-y-auto">
            {result.hooks.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-2 py-1">
                <div>
                  <code>{h.id.slice(-8)}</code> · {new Date(h.createdAt).toLocaleString()}
                  <div className="text-messaging-muted text-xs">
                    {h.lastUsed === null
                      ? gt`Never used`
                      : gt`Last used ${{ time: new Date(h.lastUsed).toLocaleString() }}`}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onClick={() => void act({ _tag: "revoke", id: h.id, groupId })}
                >
                  <T>Revoke</T>
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            {canCreate ? (
              <Button
                size="sm"
                disabled={busy}
                onClick={() => void act({ _tag: "create", groupId })}
              >
                <T>Create webhook</T>
              </Button>
            ) : null}
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => {
                setResult(null);
                setFailure(null);
              }}
            >
              <T>Done</T>
            </Button>
          </div>
        </>
      )}
      {failure ? (
        <p role="alert" className="text-destructive">
          {failure}
        </p>
      ) : null}
    </section>
  );
}
