import type { DecisionItemId } from "@t3tools/contracts/decisionQueue";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, T, Var } from "gt-react";
import { useState } from "react";

import { m } from "~/t4/messages";
import { decisionQueueEnvironment } from "~/state/decisionQueue";
import { useEnvironments } from "~/state/environments";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { useSettingsProjectGroups } from "../settings/useSettingsProjectGroups";
import { toastManager } from "../ui/toast";
import { DecisionQueuePanel, type DecisionResolvePayload } from "./DecisionQueuePanel";

export function LiveDecisionQueueSection() {
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  if (connected.length === 0) return null;

  return (
    <div className="flex flex-col gap-6">
      {connected.map((environment) => (
        <EnvironmentDecisionQueueGuard
          key={environment.environmentId}
          environmentId={environment.environmentId}
          environmentLabel={environment.label}
          showEnvironmentHeading={connected.length > 1}
        />
      ))}
    </div>
  );
}

function EnvironmentDecisionQueueGuard(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentHeading: boolean;
}) {
  const canRead = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  return canRead ? <EnvironmentDecisionQueue {...props} /> : null;
}

function EnvironmentDecisionQueue(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly showEnvironmentHeading: boolean;
}) {
  const result = AsyncResult.getOrElse(
    useAtomValue(
      decisionQueueEnvironment.decisions({
        environmentId: props.environmentId,
        input: {},
      }),
    ),
    () => null,
  );
  const resolveCommand = useAtomCommand(decisionQueueEnvironment.resolve, {
    label: "resolve decision",
    reportFailure: false,
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<DecisionItemId>>(() => new Set());
  const groups = useSettingsProjectGroups();

  const decisions = result?.decisions ?? [];
  if (decisions.length === 0) return null;

  const companyLabels: Record<string, string> = {};
  for (const group of groups) {
    for (const ref of group.memberProjectRefs) {
      if (ref.environmentId === props.environmentId) {
        companyLabels[ref.projectId] = group.displayName;
      }
    }
  }

  async function handleResolve(payload: DecisionResolvePayload) {
    setBusyIds((current) => {
      const next = new Set(current);
      next.add(payload.decisionId);
      return next;
    });
    const result = await resolveCommand({
      environmentId: props.environmentId,
      input: {
        decisionId: payload.decisionId,
        resolution: payload.resolution,
        decisionNote: payload.decisionNote,
        expectedPayloadHash: payload.expectedPayloadHash,
      },
    });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not resolve decision")),
        description: error instanceof Error ? error.message : String(error),
      });
    }
    setBusyIds((current) => {
      const next = new Set(current);
      next.delete(payload.decisionId);
      return next;
    });
  }

  return (
    <div className="flex flex-col gap-2">
      {props.showEnvironmentHeading ? (
        <p className="text-xs font-medium text-muted-foreground">
          <T>
            Environment: <Var>{props.environmentLabel}</Var>
          </T>
        </p>
      ) : null}
      <DecisionQueuePanel
        decisions={decisions}
        companyLabels={companyLabels}
        busyDecisionIds={busyIds}
        onResolve={handleResolve}
      />
    </div>
  );
}
