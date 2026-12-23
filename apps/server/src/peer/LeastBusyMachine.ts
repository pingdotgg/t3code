import type { EnvironmentId, OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import { chooseLoadBalancedEnvironment, taskNeedsMac } from "@t3tools/shared/loadBalancing";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type { Tool } from "effect/ai";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import { LOCAL_REFERENCE } from "./handoff/TaskPaths.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** A machine too slow to answer in this time is no place for more work. */
const ANSWER_TIMEOUT = Duration.seconds(8);
/** Until a subagent sent off shows among the threads its machine reports. One here shows at once. */
const UNSEEN_THERE_MS = 60_000;
const UNSEEN_HERE_MS = 5_000;

/** The agent that wrote `task` was not told it could run elsewhere, so what it names decides. */
const taskNamesThisMachine = (task: string) => LOCAL_REFERENCE.test(task);

/** Where a machine clones repositories to. */
export type Clones = NonNullable<
  Tool.Success<typeof EnvironmentToolkit.tools.t3_environment_read>["clones"]
>;

/** Picks the machine a subagent starts on, by the rule Auto uses for new threads. */
export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hostResources = yield* HostResources.HostResources;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Several subagents often start together, before any of them shows in a machine's load.
  let unseen: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly until: number }> = [];

  /** The linked machines Auto may pick for `task`, by weight, or null when it has no say. */
  const candidatesFor = Effect.fnUntraced(function* (task: string) {
    const { enabled, weights } = yield* settings.getSettings.pipe(
      Effect.map((current) => current.autoPlacement),
      Effect.orElseSucceed(() => ({ enabled: false, weights: {} as Record<string, number> })),
    );
    if (!enabled || links.disabled !== undefined || taskNamesThisMachine(task)) return null;
    const weightOf = (environmentId: EnvironmentId) => weights[environmentId] ?? 50;
    const linked = (yield* links.names.pipe(Effect.orElseSucceed(() => []))).filter(
      ({ environmentId }) => weightOf(environmentId) > 0,
    );
    return linked.length === 0 ? null : { linked, weightOf };
  });

  /**
   * Undefined when this machine is the best one, or no other can take the task. `release` takes
   * the choice back when the subagent does not start there.
   */
  const choose = Effect.fn("LeastBusyMachine.choose")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    task: string,
    /** The project the task runs in there, null when it is missing; fails when it cannot run there. */
    projectThere: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ProjectId | null, OrchestratorMcpFailure>,
    /** Starts bringing the project to a machine that lacks it, for later tasks. */
    bringProject: (environmentId: EnvironmentId, clones: Clones) => Effect.Effect<void>,
  ) {
    const candidates = yield* candidatesFor(task);
    if (candidates === null) return undefined;
    const { linked, weightOf } = candidates;

    const readHere = Effect.all({
      resources: hostResources.read,
      workingThreads: threads.countWorkingThreads().pipe(Effect.orElseSucceed(() => 0)),
    }).pipe(
      // The task stops with this machine wherever it runs, so being off often does not count here.
      Effect.map((read) => ({ ...read, environmentId: scope.environmentId, alwaysOn: true })),
    );
    const readThere = Effect.fn("LeastBusyMachine.readThere")(
      function* (environmentId: EnvironmentId) {
        // A narrower link would lower the subagent's modes, and it could then stop for approvals.
        const link = Option.getOrUndefined(yield* links.get(environmentId));
        if (link?.access !== "full-access") return [];
        const [{ machine, platform: there, clones }, projectId] = yield* Effect.all(
          [
            forwarding.call(scope, EnvironmentToolkit.tools.t3_environment_read, environmentId, {}),
            projectThere(environmentId),
          ],
          { concurrency: "unbounded" },
        );
        // An older server does not count its threads, so its share cannot be judged.
        if (machine?.workingThreads === undefined) return [];
        if (taskNeedsMac(task) && there.os !== "darwin") return [];
        if (projectId === null && clones === undefined) return [];
        return [
          {
            environmentId,
            projectId,
            clones,
            alwaysOn: machine.alwaysOn,
            workingThreads: machine.workingThreads,
            resources: {
              cpuCount: machine.cpuCount,
              cpuUtilization: machine.cpuUsedPercent === null ? null : machine.cpuUsedPercent / 100,
              availableMemoryBytes: machine.memoryAvailableGb * 1e9,
              totalMemoryBytes: machine.memoryTotalGb * 1e9,
            },
          },
        ];
      },
      Effect.timeout(ANSWER_TIMEOUT),
      Effect.catch((error) =>
        Effect.logDebug("A linked machine cannot take a subagent", { reason: error.message }).pipe(
          Effect.as([]),
        ),
      ),
    );
    const [here, there] = yield* Effect.all(
      [
        readHere,
        Effect.forEach(linked, (link) => readThere(link.environmentId), {
          concurrency: "unbounded",
        }),
      ],
      { concurrency: "unbounded" },
    );

    // No yield until the choice is kept, so subagents starting together see each other's.
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    unseen = unseen.filter(({ until }) => now < until);
    const machines = there.flat();
    const leastBusy = <M extends (typeof machines)[number]>(among: ReadonlyArray<M>) => {
      const chosen = chooseLoadBalancedEnvironment(
        [{ ...here, projectId: undefined }, ...among].map((machine) => ({
          ...machine,
          needsClone: machine.projectId === null,
          receivedAt: now,
          weight: weightOf(machine.environmentId),
          workingThreads:
            machine.workingThreads +
            unseen.filter(({ environmentId }) => environmentId === machine.environmentId).length,
        })),
        now,
      );
      return among.find(({ environmentId }) => environmentId === chosen);
    };
    const best = leastBusy(machines);
    const target = leastBusy(
      machines.flatMap((machine) =>
        machine.projectId === null ? [] : [{ ...machine, projectId: machine.projectId }],
      ),
    );
    const placed = {
      environmentId: target?.environmentId ?? scope.environmentId,
      until: now + (target === undefined ? UNSEEN_HERE_MS : UNSEEN_THERE_MS),
    };
    unseen = [...unseen, placed];
    if (best?.projectId === null && best.clones !== undefined) {
      yield* bringProject(best.environmentId, best.clones);
    }
    return target === undefined
      ? undefined
      : {
          environmentId: target.environmentId,
          projectId: target.projectId,
          release: Effect.sync(() => {
            unseen = unseen.filter((entry) => entry !== placed);
          }),
        };
  });

  return {
    choose,
    /** Whether Auto has a say in where `task` runs. */
    decides: (task: string) => candidatesFor(task).pipe(Effect.map((found) => found !== null)),
  };
});
