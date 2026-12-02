import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";

export function CloudComputeControls({
  managerId,
  managerLabel,
  onStarted,
}: {
  managerId: EnvironmentId;
  managerLabel: string;
  onStarted: (id: EnvironmentId) => boolean;
}) {
  const gt = useGT();
  const supported =
    useAtomValue(serverEnvironment.configValueAtom(managerId))?.environmentControl === true;
  const query = useEnvironmentQuery(
    supported
      ? serverEnvironment.managedEnvironments({ environmentId: managerId, input: {} })
      : null,
  );
  const start = useAtomCommand(serverEnvironment.startManagedEnvironment, { reportFailure: false });
  const stop = useAtomCommand(serverEnvironment.stopManagedEnvironment, { reportFailure: false });
  const [pending, setPending] = useState<EnvironmentId | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function act(environmentId: EnvironmentId, action: "start" | "stop") {
    setPending(environmentId);
    setMessage(null);
    // An atom command settles into a result, so the cleanup can follow the await.
    const result = await (action === "start" ? start : stop)({
      environmentId: managerId,
      input: { environmentId },
    });
    setPending(null);
    if (AsyncResult.isFailure(result))
      setMessage(gt`Compute command failed. Refresh to check the provider state.`);
    else if (result.value.kind === "refused") setMessage(result.value.message);
    else if (action === "start" && !onStarted(environmentId))
      setMessage(
        gt`Started. Choose this environment in T3 Connect or pair with it to connect this device.`,
      );
  }
  if (!query.error && !query.data?.length) return null;
  return (
    <div className="space-y-3 border-t border-border px-4 py-3">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          <T>
            Cloud compute managed by <Var>{managerLabel}</Var>
          </T>
        </p>
        <Button
          size="xs"
          variant="outline"
          disabled={query.isPending || pending !== null}
          onClick={query.refresh}
        >
          <T>Refresh</T>
        </Button>
      </div>
      {query.error ? (
        <p className="text-xs text-destructive">
          <T>Cloud controls unavailable. The manager must be connected and configured.</T>
        </p>
      ) : null}
      {query.data?.map((environment) => (
        <div key={environment.environmentId} className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm">{environment.label}</p>
            <p className="text-xs text-muted-foreground">
              <T>
                Compute:{" "}
                <Var>
                  {environment.state.kind === "unavailable"
                    ? environment.state.message
                    : environment.state.kind}
                </Var>
              </T>
            </p>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={pending !== null || environment.state.kind === "unavailable"}
            onClick={() =>
              void act(
                environment.environmentId,
                environment.state.kind === "running" ? "stop" : "start",
              )
            }
          >
            {pending === environment.environmentId
              ? gt`Working…`
              : environment.state.kind === "running"
                ? gt({ context: "verb, stops cloud compute" })`Stop`
                : gt({ context: "verb, starts cloud compute" })`Start`}
          </Button>
        </div>
      ))}
      {message ? (
        <p role="status" className="text-xs text-muted-foreground">
          {message}
        </p>
      ) : null}
    </div>
  );
}
