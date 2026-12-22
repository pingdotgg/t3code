import type { EnvironmentId, OrchestratorMcpFailure, ProjectId } from "@t3tools/contracts";
import { chooseLoadBalancedEnvironment } from "@t3tools/shared/loadBalancing";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { EnvironmentToolkit } from "../mcp/toolkits/environment/tools.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";

/** A machine too slow to answer in this time is no place for more work. */
const ANSWER_TIMEOUT = Duration.seconds(8);
/** Until a subagent sent off shows among the threads its machine reports. */
const UNSEEN_MS = 60_000;

/** An absolute or home path, or an address only this machine answers. */
const LOCAL_REFERENCE =
  /(?:^|[\s"'`(<[=:])(?:~\/|\/(?:Users|home|root|tmp|private|var|opt|mnt|Volumes)\/|[A-Za-z]:\\)|\blocalhost\b|\b127\.0\.0\.1\b/;
const MAC_WORK = /\b(?:xcode|xcodebuild|xcrun|simctl|simulators?|ios|ipados|macos)\b/i;

/** The agent that wrote `task` was not told it could run elsewhere, so what it names decides. */
export const taskNamesThisMachine = (task: string) => LOCAL_REFERENCE.test(task);
export const taskNeedsMac = (task: string) => MAC_WORK.test(task);

/** Picks the machine a subagent starts on, by the rule Auto uses for new threads. */
export const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const links = yield* PeerLinks.PeerLinks;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const hostResources = yield* HostResources.HostResources;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const platform = yield* HostProcess.Platform;
  // Several subagents often start together, before any of them shows in a machine's load.
  let unseen: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly at: number }> = [];

  /** Undefined when this machine is the best one, or no other can take the task. */
  return Effect.fn("LeastBusyMachine.choose")(function* (
    scope: McpInvocationContext.McpInvocationScope,
    task: string,
    /** The project the task runs in there; fails when that machine cannot run it. */
    projectThere: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ProjectId, OrchestratorMcpFailure>,
  ) {
    const { enabled, weights } = yield* settings.getSettings.pipe(
      Effect.map((current) => current.autoPlacement),
      Effect.orElseSucceed(() => ({ enabled: false, weights: {} as Record<string, number> })),
    );
    if (!enabled || links.disabled !== undefined || taskNamesThisMachine(task)) return undefined;
    const weightOf = (environmentId: EnvironmentId) => weights[environmentId] ?? 50;
    const linked = (yield* links.names.pipe(Effect.orElseSucceed(() => []))).filter(
      ({ environmentId }) => weightOf(environmentId) > 0,
    );
    if (linked.length === 0) return undefined;

    const readHere = Effect.all({
      resources: hostResources.read,
      workingThreads: threads.countWorkingThreads().pipe(Effect.orElseSucceed(() => 0)),
    }).pipe(
      // The task stops with this machine wherever it runs, so being off often does not count here.
      Effect.map((read) => ({ ...read, environmentId: scope.environmentId, alwaysOn: true })),
    );
    const readThere = Effect.fn("LeastBusyMachine.readThere")(
      function* (environmentId: EnvironmentId) {
        const [{ machine, platform: there }, projectId] = yield* Effect.all(
          [
            forwarding.call(scope, EnvironmentToolkit.tools.t3_environment_read, environmentId, {}),
            projectThere(environmentId),
          ],
          { concurrency: "unbounded" },
        );
        // An older server does not count its threads, so its share cannot be judged.
        if (machine?.workingThreads === undefined) return [];
        if (platform === "darwin" && taskNeedsMac(task) && there.os !== "darwin") return [];
        return [
          {
            environmentId,
            projectId,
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

    // No yield from here on, so subagents starting together see each other's choice.
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    unseen = unseen.filter(({ at }) => now - at < UNSEEN_MS);
    const machines = there.flat();
    const chosen = chooseLoadBalancedEnvironment(
      [here, ...machines].map((machine) => ({
        ...machine,
        receivedAt: now,
        weight: weightOf(machine.environmentId),
        workingThreads:
          machine.workingThreads +
          unseen.filter(({ environmentId }) => environmentId === machine.environmentId).length,
      })),
      now,
    );
    if (chosen === null) return undefined;
    const target = machines.find(({ environmentId }) => environmentId === chosen);
    unseen = [...unseen, { environmentId: target?.environmentId ?? scope.environmentId, at: now }];
    return target === undefined
      ? undefined
      : { environmentId: target.environmentId, projectId: target.projectId };
  });
});
