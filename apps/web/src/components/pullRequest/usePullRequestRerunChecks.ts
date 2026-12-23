import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { pullRequestCheckCapabilities } from "@t3tools/client-runtime/pull-request-checks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestRef,
} from "@t3tools/contracts";
import { msg, part, plural, useMessages } from "gt-react";
import { useRef, useState } from "react";

import { useServerConfigs } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";

type RerunPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; readonly attemptId: number; readonly key: string };

type RerunByTarget = ReadonlyMap<string, RerunPhase>;

const IDLE_PHASE: RerunPhase = { kind: "idle" };

function startRerun(
  current: RerunByTarget,
  targetKey: string,
  key: string,
  attemptId: number,
): { readonly started: boolean; readonly state: RerunByTarget } {
  if (current.get(targetKey)?.kind === "running") {
    return { started: false, state: current };
  }
  const next = new Map(current);
  next.set(targetKey, { kind: "running", attemptId, key });
  return { started: true, state: next };
}

function settleRerun(current: RerunByTarget, targetKey: string, attemptId: number): RerunByTarget {
  const phase = current.get(targetKey);
  if (phase?.kind !== "running" || phase.attemptId !== attemptId) {
    return current;
  }
  const next = new Map(current);
  next.delete(targetKey);
  return next;
}

export function usePullRequestCheckCapabilities(
  environmentId: EnvironmentId,
  detail: Pick<PullRequestDetail, "capabilities" | "state" | "viewerPermissions"> | null,
) {
  const serverCapabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const canRerunScope = useAtomValue(
    pullRequestEnvironment.rerunChecks.permissionAtom(environmentId),
  );
  return pullRequestCheckCapabilities({ detail, serverCapabilities, canRerunScope });
}

export function usePullRequestRerunChecks({
  environmentId,
  reference,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
}) {
  const m = useMessages();
  const rerunChecks = useAtomCommand(pullRequestEnvironment.rerunChecks, { reportFailure: false });
  const targetKey = JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host ?? null,
    reference.repository,
    reference.number,
  ]);
  const [byTarget, setByTarget] = useState<RerunByTarget>(() => new Map());
  const stateRef = useRef<RerunByTarget>(byTarget);
  const attemptCounterRef = useRef(0);
  const phase = byTarget.get(targetKey) ?? IDLE_PHASE;
  const rerunningKey = phase.kind === "running" ? phase.key : null;

  const rerun = async (check: PullRequestCheck | null, key?: string) => {
    const runTargetKey = targetKey;
    const runKey = key ?? (check ? `${check.name}:${check.url ?? ""}` : "__all__");
    const attemptId = attemptCounterRef.current + 1;
    const transition = startRerun(stateRef.current, runTargetKey, runKey, attemptId);
    if (!transition.started) return;
    attemptCounterRef.current = attemptId;
    stateRef.current = transition.state;
    setByTarget(transition.state);
    const settle = () => {
      const settled = settleRerun(stateRef.current, runTargetKey, attemptId);
      if (settled !== stateRef.current) {
        stateRef.current = settled;
        setByTarget(settled);
      }
    };
    const result = await rerunChecks({
      environmentId,
      input: {
        projectId: reference.projectId,
        repository: reference.repository,
        number: reference.number,
        ...(reference.host === undefined ? {} : { host: reference.host }),
        ...(check === null
          ? {}
          : {
              check: check.name,
              ...(check.url ? { url: check.url } : {}),
            }),
      },
    }).finally(settle);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const description =
        failure instanceof Error ? (errorDisplayMessage(failure, m) ?? failure.message) : undefined;
      toastManager.add({
        type: "error",
        title: m(msg("Could not re-run checks")),
        ...(description ? { description } : {}),
      });
      return;
    }
    const outcomes = result.value.checks;
    const rerunCount = outcomes.filter((entry) => entry.rerun).length;
    const failures = outcomes.filter((entry) => !entry.rerun);
    if (outcomes.length === 0) {
      toastManager.add({
        type: "info",
        title: m(msg("No failing checks to re-run")),
      });
      return;
    }
    if (failures.length === 0) {
      toastManager.add({
        type: "success",
        title:
          check !== null
            ? m(msg`Re-running ${{ name: check.name }}`)
            : m(
                msg`${plural(
                  { count: rerunCount },
                  {
                    one: part`Re-running ${{ count: rerunCount }} check`,
                    other: part`Re-running ${{ count: rerunCount }} checks`,
                  },
                )}`,
              ),
      });
      return;
    }
    const detailMessage = failures
      .map((entry) => (entry.detail ? `${entry.name}: ${entry.detail}` : entry.name))
      .join("\n");
    toastManager.add({
      type: rerunCount > 0 ? "info" : "error",
      title:
        rerunCount > 0
          ? m(
              msg`${plural(
                { count: rerunCount },
                {
                  one: part`Re-ran ${{ count: rerunCount }} check; some could not be re-run`,
                  other: part`Re-ran ${{ count: rerunCount }} checks; some could not be re-run`,
                },
              )}`,
            )
          : m(msg("Could not re-run checks")),
      ...(detailMessage ? { description: detailMessage } : {}),
    });
  };

  return { rerunningKey, rerun };
}
