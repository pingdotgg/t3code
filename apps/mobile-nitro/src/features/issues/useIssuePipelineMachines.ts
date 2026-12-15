import { useAtomValue } from "@effect/atom-react";
import {
  autoBalanceCandidates,
  eligiblePipelineMachines,
  logicalProjectCounterparts,
  pipelineInstanceIds,
  pipelineProvidersReady,
  resolveAutoMachineState,
  resolvePipelineMachineChoice,
  type PipelineMachine,
  type PipelineMachineChoice,
} from "@t3tools/client-runtime/issue-launch/pipeline-machines";
import {
  createHostResourcesAtom,
  DEFAULT_LOAD_BALANCING_WEIGHT,
  selectLoadBalancedFromHostResources,
} from "@t3tools/client-runtime/state/host-resources-balancing";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, PipelineDefinition } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useEffect, useState } from "react";

import { preferencesAtom } from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentServerConfigsAtom } from "../../state/threadList.ts";
import { environmentProjects } from "../../state/threads.ts";
import { newChatTargetsAtom } from "../newChat/newChatContext.ts";

const hostResourcesAtom = createHostResourcesAtom(
  serverEnvironment.hostResources,
  serverEnvironment.configValueAtom,
);

// A primitive key, so config pushes that leave the answer alone do not re-render the sheet.
const startableEnvironmentsAtom = Atom.make((get) =>
  [...get(environmentServerConfigsAtom)]
    .filter(
      ([environmentId, config]) =>
        config.environment.capabilities.pipelines === true &&
        get(serverEnvironment.startPipelineRun.permissionAtom(environmentId)),
    )
    .map(([environmentId]) => environmentId)
    .join("\n"),
).pipe(Atom.withLabel("nitro:issue-pipeline-startable-environments"));

/**
 * apps/mobile's useIssuePipelineMachines: machines that can run the pipeline for the issue's
 * project. Auto balance is offered with two or more, but the primary stays the default.
 */
export function useIssuePipelineMachines(
  primaryEnvironmentId: EnvironmentId,
  project: EnvironmentProject | null,
) {
  const environments = useAtomValue(newChatTargetsAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const groupingMode = useAtomValue(preferencesAtom, (p) => p.projectGroupingMode);
  const startable = new Set(useAtomValue(startableEnvironmentsAtom).split("\n"));
  const [choice, setChoice] = useState<PipelineMachineChoice>(null);
  const [latched, setLatched] = useState<EnvironmentId | null>(null);

  const counterparts =
    project === null
      ? null
      : logicalProjectCounterparts(project, projects, {
          sidebarProjectGroupingMode: groupingMode,
          sidebarProjectGroupingOverrides: {},
        });
  const machines = eligiblePipelineMachines(
    environments.map((environment) => ({
      environmentId: environment.environmentId,
      label: environment.label,
      isPrimary: environment.environmentId === primaryEnvironmentId,
      connected: environment.connected,
      supportsPipelines: startable.has(environment.environmentId),
      canStart: startable.has(environment.environmentId),
      projectId: counterparts?.get(environment.environmentId) ?? null,
    })),
  );
  const effective = resolvePipelineMachineChoice({
    choice,
    machines,
    autoOffered: true,
    autoByDefault: false,
  });
  const live =
    latched !== null && machines.some((machine) => machine.environmentId === latched)
      ? latched
      : null;
  // The pipeline list follows the picked machine; until Auto picks one it shows the primary's.
  const listEnvironmentId =
    effective === "auto" ? (live ?? primaryEnvironmentId) : (effective ?? primaryEnvironmentId);
  return {
    machines,
    effective,
    live,
    listEnvironmentId,
    choose: (next: "auto" | EnvironmentId) => {
      setLatched(null);
      setChoice(next);
    },
    latch: setLatched,
  };
}

const NO_WEIGHTS: Readonly<Record<string, number>> = {};

/**
 * Auto balance with equal weights: polls host resources only while Auto is unresolved, then keeps
 * the pick until the person chooses Auto again.
 */
export function useIssueAutoMachine(input: {
  readonly machines: ReadonlyArray<PipelineMachine>;
  readonly active: boolean;
  readonly live: EnvironmentId | null;
  /** False until the listed machine's pipelines load. */
  readonly pipelineKnown: boolean;
  readonly pipeline: Pick<PipelineDefinition, "steps"> | null;
  readonly latch: (environmentId: EnvironmentId) => void;
}) {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const needsPick = input.active && input.live === null && input.pipelineKnown;
  const instanceIds = pipelineInstanceIds(input.pipeline);
  const candidates = needsPick
    ? autoBalanceCandidates({
        machines: input.machines,
        weights: NO_WEIGHTS,
        defaultWeight: DEFAULT_LOAD_BALANCING_WEIGHT,
        providersReady: (machine) => {
          const config = configs.get(machine.environmentId);
          return pipelineProvidersReady({
            instanceIds,
            providers: config?.providers,
            settings: config?.settings ?? null,
            projectId: machine.projectId,
          });
        },
      })
    : [];
  const snapshot = useAtomValue(hostResourcesAtom(candidates.join("\n")));
  const balanced = selectLoadBalancedFromHostResources(snapshot, NO_WEIGHTS);
  const { latch } = input;
  useEffect(() => {
    if (needsPick && !balanced.pending && balanced.environmentId !== null) {
      latch(balanced.environmentId);
    }
  }, [needsPick, balanced.pending, balanced.environmentId, latch]);
  return {
    state: resolveAutoMachineState({
      latched: input.live,
      pipelineKnown: input.pipelineKnown,
      pending: balanced.pending,
      picked: balanced.environmentId,
      candidateCount: candidates.length,
    }),
    recheck: () => {
      for (const machine of input.machines) {
        appAtomRegistry.refresh(
          serverEnvironment.hostResources({ environmentId: machine.environmentId, input: {} }),
        );
      }
    },
  };
}
