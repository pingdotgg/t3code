import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { chooseLoadBalancedEnvironment, taskNeedsMac } from "@t3tools/shared/loadBalancing";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Tool from "effect/ai/Tool";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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
/** An outside client launches its thread itself, once it knows where. */
const UNSEEN_CLIENT_MS = 15_000;

/** The agent that wrote `task` was not told it could run elsewhere, so what it names decides. */
const taskNamesThisMachine = (task: string) => LOCAL_REFERENCE.test(task);

/** Where a machine clones repositories to. */
export type Clones = NonNullable<
  Tool.Success<typeof EnvironmentToolkit.tools.t3_environment_read>["clones"]
>;

/** Picks the machine an agent's or an outside client's work starts on, by the rule Auto uses in the app. */
export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hostResources = yield* HostResources.HostResources;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  // Several subagents often start together, before any of them shows in a machine's load.
  let unseen: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly until: number }> = [];

  /**
   * Undefined when this machine is the best one, or no other can take the task, and null when Auto
   * has no say in where it runs. `release` takes the choice back when it does not start there.
   */
  return Effect.fn("LeastBusyMachine.choose")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    task: string,
    /** The project the task runs in there, null when it is missing; fails when it cannot run there. */
    projectThere: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ProjectId | null, OrchestratorMcpFailure>,
    /** Starts bringing the project to a machine that lacks it, for later tasks. */
    bringProject: (environmentId: EnvironmentId, clones: Clones) => Effect.Effect<void>,
  ) {
    const { enabled, weights } = yield* settings.getSettings.pipe(
      Effect.map((current) => current.autoPlacement),
      Effect.orElseSucceed(() => ({ enabled: false, weights: {} as Record<string, number> })),
    );
    // A client's thread is not tied to the machine it asked, as an agent's work is to its own.
    const fromClient = scope.thread === undefined;
    if (!enabled || links.disabled !== undefined) return null;
    if (!fromClient && taskNamesThisMachine(task)) return null;
    const weightOf = (environmentId: EnvironmentId) => weights[environmentId] ?? 50;
    const linked = (yield* links.names.pipe(Effect.orElseSucceed(() => []))).filter(
      ({ environmentId }) => weightOf(environmentId) > 0,
    );
    if (linked.length === 0) return null;
    const { alwaysOn, platform } = yield* environment.getDescriptor;

    const readHere = Effect.all({
      resources: hostResources.read,
      workingThreads: threads.countWorkingThreads().pipe(Effect.orElseSucceed(() => 0)),
    }).pipe(
      Effect.map((read) => ({
        ...read,
        environmentId: scope.environmentId,
        // An agent's task stops with this machine wherever it runs, so being off often does not count.
        alwaysOn: fromClient ? alwaysOn : true,
      })),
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
      const macsOnly =
        fromClient && platform.os !== "darwin" && among.length > 0 && taskNeedsMac(task);
      const chosen = chooseLoadBalancedEnvironment(
        [...(macsOnly ? [] : [{ ...here, projectId: undefined }]), ...among].map((machine) => ({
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
      until:
        now +
        (fromClient ? UNSEEN_CLIENT_MS : target === undefined ? UNSEEN_HERE_MS : UNSEEN_THERE_MS),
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
});
