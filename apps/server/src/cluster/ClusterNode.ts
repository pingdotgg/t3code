import {
  CLUSTER_REPORT_KIND,
  CLUSTER_REPORT_VERSION,
  type ClusterHostReport,
  type ClusterMove,
  CommandId,
  MessageId,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as FleetActivity from "../fleet/FleetActivity.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import { forkParked } from "../serverActivation.ts";
import * as ClusterRegistry from "./ClusterRegistry.ts";
import {
  addMove,
  type ClusterHost,
  clusterHosts,
  fleetReachesHost,
  MAX_TICK_BACKOFF_MS,
  nextPlacement,
  registryHostKey,
  type ResumeCandidate,
  resumeCandidates,
  resumedElsewhere,
  resumedOnOtherEnvironment,
  resumeLeaseName,
  resumeMessageId,
  resumePrompt,
  scoreHost,
  stoppedResumeCandidates,
  threadReports,
} from "./clusterModel.ts";

/**
 * This server's part in the multi-host cluster (gils-studio/home#290): a heartbeat to the shared
 * registry carrying its load and threads, resuming working threads of hosts that went silent, and
 * stopping its own threads that another host resumed while this one was gone.
 */
export class ClusterNode extends Context.Service<ClusterNode, { readonly enabled: boolean }>()(
  "t3/cluster/ClusterNode",
) {}

/**
 * Every tick costs three registry requests (heartbeat, hosts, leases), and the registry's request
 * budget is shared by every host (gils-studio/home#644). Liveness is `CLUSTER_ALIVE_MS`.
 */
const HEARTBEAT_INTERVAL = Duration.minutes(2);
const MAX_BACKOFF = Duration.millis(MAX_TICK_BACKOFF_MS);

/** The pause after a tick: the interval, doubled per consecutive failure up to `MAX_BACKOFF`. */
const tickPause = (failures: number) =>
  Duration.millis(
    Math.min(
      Duration.toMillis(MAX_BACKOFF),
      Duration.toMillis(HEARTBEAT_INTERVAL) * 2 ** Math.min(failures, 10),
    ),
  );
const RESUME_LEASE_TTL_SEC = 3_600;
const FLEET_PROBE_REUSE_MS = 10 * 60_000;
const TASK_SOURCE_CHARS = 8_000;

interface ResumeRecord {
  readonly toEnvironmentId: string;
  readonly toThreadId: string;
  readonly at: number;
}

const make = Effect.gen(function* () {
  const registry = yield* ClusterRegistry.ClusterRegistry;
  const config = yield* ServerConfig.ServerConfig;
  // Dev servers run on copies of real threads; they must never resume or stop anything.
  if (Option.isNone(registry.client) || config.devUrl !== undefined) {
    return ClusterNode.of({ enabled: false });
  }
  const client = registry.client.value;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const hostResources = yield* HostResources.HostResources;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launcher = yield* ThreadLaunch.ThreadLaunchService;
  const projects = yield* ProjectService.ProjectService;
  const runner = yield* ProcessRunner.ProcessRunner;
  const fleetCli = yield* FleetActivity.fleetCliPath;

  const moves = yield* Ref.make<ReadonlyArray<ClusterMove>>([]);
  const cluster = yield* Ref.make<ReadonlyArray<ClusterHost>>([]);
  const handled = yield* Ref.make<ReadonlySet<string>>(new Set());
  const checkedStopped = yield* Ref.make<ReadonlySet<string>>(new Set());
  /** When the current run of failed heartbeats began, so an outage is logged once, not per tick. */
  const failingSince = yield* Ref.make<number | null>(null);
  const failures = yield* Ref.make(0);
  const registryBackAt = yield* Ref.make<number | null>(null);
  const tasks = yield* Ref.make<ReadonlyMap<string, { key: string; text: string | null }>>(
    new Map(),
  );
  const markHandled = (threadId: string) =>
    Ref.update(handled, (set) => new Set([...set, threadId]));

  const taskText = Effect.fn("ClusterNode.taskText")(function* (
    projectId: ProjectId,
    threadId: ThreadId,
  ) {
    const records = yield* threads.getProjectThreadRecords({ projectId, threadId }, ["messages"]);
    const asked = records.messages.filter((message) => message.role === "user");
    const first = asked[0]?.text.slice(0, TASK_SOURCE_CHARS);
    const last = asked.at(-1);
    if (first === undefined) return null;
    return last && last !== asked[0]
      ? `${first}\n\nLatest request:\n\n${last.text.slice(0, TASK_SOURCE_CHARS)}`
      : first;
  });

  const buildReport = Effect.fn("ClusterNode.buildReport")(function* () {
    const descriptor = yield* environment.getDescriptor;
    const now = yield* Clock.currentTimeMillis;
    const resources = yield* hostResources.read;
    const snapshot = yield* threads.getShellSnapshot({ unsettledOnly: true });
    const projectShells = yield* projects.listShells();
    const known = yield* Ref.get(tasks);
    const nextTasks = new Map<string, { key: string; text: string | null }>();
    for (const thread of snapshot.threads) {
      if (thread.activeRunId === null) continue;
      const key = `${thread.activeRunId}:${thread.latestUserMessageAt === null ? "" : DateTime.formatIso(thread.latestUserMessageAt)}`;
      const cached = known.get(thread.id);
      nextTasks.set(
        thread.id,
        cached?.key === key
          ? cached
          : {
              key,
              text: yield* taskText(thread.projectId, thread.id).pipe(
                Effect.orElseSucceed(() => null),
              ),
            },
      );
    }
    yield* Ref.set(tasks, nextTasks);
    const others = yield* Ref.get(cluster);
    const samples = [
      resources,
      ...others
        .filter((host) => host.alive && host.report.environmentId !== descriptor.environmentId)
        .map((host) => host.report.resources),
    ];
    const { score, skip } = scoreHost(resources, samples, now);
    const report: ClusterHostReport = {
      kind: CLUSTER_REPORT_KIND,
      version: CLUSTER_REPORT_VERSION,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      serverVersion: descriptor.serverVersion,
      resources,
      score,
      skip,
      repositories: [
        ...new Set(
          projectShells.flatMap((project) =>
            project.archivedAt === null && project.repositoryIdentity
              ? [project.repositoryIdentity.canonicalKey]
              : [],
          ),
        ),
      ],
      threads: threadReports({
        threads: snapshot.threads,
        projects: projectShells,
        taskOf: (threadId) => nextTasks.get(threadId)?.text ?? null,
      }),
      moves: yield* Ref.get(moves),
      next: nextPlacement(others, now),
    };
    return { report, projects: projectShells, workingThreads: snapshot.threads };
  });

  const git = (cwd: string, args: ReadonlyArray<string>) =>
    runner
      .run({
        command: "git",
        args: [...args],
        cwd,
        timeout: Duration.seconds(30),
        timeoutBehavior: "timedOutResult",
        maxOutputBytes: 64 * 1024,
        outputMode: "truncate",
      })
      .pipe(
        Effect.map((result) => !result.timedOut && result.code === 0),
        Effect.orElseSucceed(() => false),
      );

  /** `fleet ls --fresh --json`, which probes every machine; null without a fleet or when it fails. */
  const probeFleet = runner
    .run({
      command: "node",
      args: ["--no-warnings", fleetCli, "ls", "--fresh", "--json"],
      timeout: Duration.seconds(90),
      timeoutBehavior: "timedOutResult",
      maxOutputBytes: 256 * 1024,
      outputMode: "truncate",
    })
    .pipe(
      Effect.map((result) => (!result.timedOut && result.code === 0 ? result.stdout : null)),
      Effect.orElseSucceed(() => null),
    );
  // A silent host that still answers the fleet stays a candidate; asking every tick is not needed.
  const fleetCache = yield* Ref.make<{
    readonly at: number;
    readonly status: string | null;
  } | null>(null);
  const fleetStatus = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(fleetCache);
    if (cached !== null && now - cached.at < FLEET_PROBE_REUSE_MS) return cached.status;
    const status = yield* probeFleet;
    yield* Ref.set(fleetCache, { at: now, status });
    return status;
  });
  const keptHosts = yield* Ref.make("");

  const resumeOne = Effect.fn("ClusterNode.resumeOne")(function* (
    candidate: ResumeCandidate,
    self: { readonly environmentId: string; readonly label: string; readonly holder: string },
    projectShells: ReadonlyArray<OrchestrationProjectShell>,
  ) {
    const { from, thread } = candidate;
    yield* markHandled(thread.threadId);
    const name = resumeLeaseName(thread.threadId);
    const lease = yield* client.acquire(name, self.holder, RESUME_LEASE_TTL_SEC);
    if (!lease.ok) return;
    if (Option.isSome(yield* client.readState(name))) return;
    const project = projectShells.find(
      (shell) =>
        shell.archivedAt === null && shell.repositoryIdentity?.canonicalKey === thread.repository,
    );
    const modelSelection = thread.modelSelection ?? project?.defaultModelSelection ?? null;
    if (project === undefined || modelSelection === null) {
      yield* Effect.logWarning("cluster: cannot resume a lost thread here", {
        threadId: thread.threadId,
        reason: project === undefined ? "no project" : "no model",
      });
      return;
    }
    const branch = thread.branch;
    const branchOnRemote =
      branch !== null &&
      (yield* git(project.workspaceRoot, [
        "ls-remote",
        "--exit-code",
        "--heads",
        "origin",
        branch,
      ]));
    const localBranchTaken =
      branch !== null &&
      (yield* git(project.workspaceRoot, [
        "rev-parse",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]));
    const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy = !thread.inWorktree
      ? { type: "root" }
      : {
          type: "worktree",
          baseRef: branchOnRemote ? branch! : "HEAD",
          startFromOrigin: true,
          ...(branch !== null && !localBranchTaken ? { branch } : {}),
        };
    const prompt = [
      resumePrompt({ from, thread, branchOnRemote }),
      ...(branch !== null && localBranchTaken
        ? ["", `Push your work to the original branch: \`git push origin HEAD:${branch}\`.`]
        : []),
    ].join("\n");
    const launched = yield* launcher.launch({
      commandId: CommandId.make(`cluster-resume:${thread.threadId}`),
      projectId: project.id,
      title: thread.title,
      modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      workspaceStrategy,
      initialMessage: {
        messageId: MessageId.make(resumeMessageId(from.report.environmentId, thread.threadId)),
        text: prompt,
        attachments: [],
      },
      createdBy: "system",
      creationSource: "server",
      ...(thread.delegatedFrom ? { delegatedFrom: thread.delegatedFrom } : {}),
    });
    const at = yield* Clock.currentTimeMillis;
    const record: ResumeRecord = {
      toEnvironmentId: self.environmentId,
      toThreadId: launched.threadId,
      at,
    };
    yield* client.writeState(name, self.holder, lease.fence, record);
    yield* Ref.update(moves, (current) =>
      addMove(current, {
        kind: "failover",
        threadId: thread.threadId,
        title: thread.title,
        fromEnvironmentId: from.report.environmentId,
        fromLabel: from.report.label,
        toEnvironmentId: self.environmentId,
        toLabel: self.label,
        toThreadId: launched.threadId,
        at,
      }),
    );
    yield* Effect.logInfo("cluster: resumed a thread of a lost host", {
      threadId: thread.threadId,
      from: from.report.label,
      resumedAs: launched.threadId,
    });
  });

  const stopOne = Effect.fn("ClusterNode.stopOne")(function* (
    target: { readonly threadId: string; readonly holder: string },
    projectId: ProjectId,
  ) {
    yield* markHandled(target.threadId);
    yield* Ref.update(checkedStopped, (set) => {
      const next = new Set(set);
      next.delete(target.threadId);
      return next;
    });
    const resumed = yield* client.readState(resumeLeaseName(target.threadId));
    if (Option.isNone(resumed)) return;
    yield* threads.interruptThread({
      projectId,
      commandId: CommandId.make(`cluster-fence:${target.threadId}`),
      threadId: ThreadId.make(target.threadId),
      reason: `Resumed on ${target.holder} while this host was unreachable.`,
    });
    yield* Effect.logWarning("cluster: stopped a thread another host resumed", target);
  });

  // Fenced threads stay Stopped in the list although their work goes on elsewhere; settle them.
  // Auto-settle, so a thread the user took back (unsettled, new message) is left alone.
  const settleOne = Effect.fn("ClusterNode.settleOne")(function* (
    thread: OrchestrationV2ThreadShell,
    selfEnvironmentId: string,
  ) {
    const record = yield* client.readState(resumeLeaseName(thread.id));
    const markChecked = Ref.update(checkedStopped, (set) => new Set([...set, thread.id]));
    if (
      Option.isNone(record) ||
      !resumedOnOtherEnvironment({
        record: record.value,
        selfEnvironmentId,
        latestUserMessageAt: thread.latestUserMessageAt,
      })
    ) {
      return yield* markChecked;
    }
    const at = yield* Clock.currentTimeMillis;
    yield* threads.dispatch({
      type: "thread.auto-settle",
      commandId: CommandId.make(`cluster-settle:${thread.id}:${at}`),
      threadId: thread.id,
      snapshotAt: thread.updatedAt,
    });
    yield* markChecked;
    yield* Effect.logInfo("cluster: settled a thread another host resumed", {
      threadId: thread.id,
    });
  });

  const tick = Effect.gen(function* () {
    const { report, projects: projectShells, workingThreads } = yield* buildReport();
    const holder = registryHostKey(report.environmentId);
    yield* client.heartbeat(holder, report);
    const listed = yield* client.hosts;
    const hosts = clusterHosts(listed.hosts, listed.now);
    yield* Ref.set(cluster, hosts);
    const leases = yield* client.leases;
    const now = yield* Clock.currentTimeMillis;
    const done = yield* Ref.get(handled);

    const ownWorking = workingThreads.filter(
      (thread) => thread.activeRunId !== null && !done.has(thread.id),
    );
    const projectOf = new Map(ownWorking.map((thread) => [thread.id as string, thread.projectId]));
    for (const target of resumedElsewhere({
      ownWorkingThreadIds: ownWorking.map((thread) => thread.id),
      leases,
      selfHolder: holder,
    })) {
      yield* stopOne(target, projectOf.get(target.threadId)!).pipe(
        Effect.catchCause((cause) => Effect.logWarning("cluster: fencing failed", { cause })),
      );
    }

    const checked = yield* Ref.get(checkedStopped);
    const stoppedIds = new Set(stoppedResumeCandidates({ threads: workingThreads, checked }));
    for (const thread of workingThreads) {
      if (!stoppedIds.has(thread.id)) continue;
      yield* settleOne(thread, report.environmentId).pipe(
        Effect.catchCause((cause) => Effect.logWarning("cluster: settling failed", { cause })),
      );
    }

    const self = { environmentId: report.environmentId, label: report.label, holder };
    const candidates = resumeCandidates({
      hosts,
      selfEnvironmentId: report.environmentId,
      leases,
      handled: done,
      now,
      registryBackAt: yield* Ref.get(registryBackAt),
    });
    const fleet = candidates.length === 0 ? null : yield* fleetStatus;
    const reachable = new Set<string>();
    for (const candidate of candidates) {
      if (fleet !== null && fleetReachesHost(fleet, candidate.from) === true) {
        reachable.add(candidate.from.report.label);
        continue;
      }
      yield* resumeOne(candidate, self, projectShells).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("cluster: resume failed", {
            threadId: candidate.thread.threadId,
            cause,
          }),
        ),
      );
    }
    const kept = [...reachable].toSorted().join(",");
    if (kept !== "" && kept !== (yield* Ref.getAndSet(keptHosts, kept))) {
      yield* Effect.logInfo("cluster: silent hosts still answer the fleet; their threads stay", {
        hosts: [...reachable],
      });
    }
  });

  // Moves outlive restarts through this host's previous heartbeat.
  const restoreMoves = Effect.gen(function* () {
    const descriptor = yield* environment.getDescriptor;
    const listed = yield* client.hosts;
    const own = clusterHosts(listed.hosts, listed.now).find(
      (host) => host.report.environmentId === descriptor.environmentId,
    );
    if (own) yield* Ref.set(moves, own.report.moves);
  }).pipe(Effect.ignoreCause);

  const loop: Effect.Effect<never> = restoreMoves.pipe(
    Effect.andThen(
      tick.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            yield* Ref.set(failures, 0);
            const since = yield* Ref.getAndSet(failingSince, null);
            if (since === null) return;
            const now = yield* Clock.currentTimeMillis;
            yield* Ref.set(registryBackAt, now);
            yield* Effect.logWarning("cluster heartbeat works again", {
              silentForSec: Math.round((now - since) / 1000),
            });
          }),
        ),
        // Five minutes without a heartbeat and the cluster counts this host as dead, so an outage
        // must show in the log: it explains threads that other hosts take over.
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* Ref.update(failures, (n) => n + 1);
            const since = yield* Ref.getAndUpdate(failingSince, (current) => current ?? now);
            if (since === null) yield* Effect.logWarning("cluster heartbeat failed", { cause });
            else yield* Effect.logDebug("cluster heartbeat still failing", { cause });
          }),
        ),
        Effect.andThen(Ref.get(failures).pipe(Effect.flatMap((n) => Effect.sleep(tickPause(n))))),
        Effect.forever,
      ),
    ),
  );
  yield* forkParked(loop);
  return ClusterNode.of({ enabled: true });
});

export const layer = Layer.effect(ClusterNode, make);
