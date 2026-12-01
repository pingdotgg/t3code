import {
  CLUSTER_REPORT_KIND,
  CLUSTER_RESUME_MESSAGE_PREFIX,
  ClusterHostReport,
  type ClusterMove,
  type ClusterThreadReport,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  isListedThreadLineage,
} from "@t3tools/contracts";
import {
  chooseByLoad,
  fleetReservationFor,
  NEUTRAL_LOAD_WEIGHT,
  scoreLoad,
} from "@t3tools/shared/loadBalancing";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** A host as the registry lists it. */
export interface RegistryHost {
  readonly host: string;
  readonly lastSeen: number;
  readonly alive: boolean;
  readonly info: unknown;
}

export interface RegistryLease {
  readonly name: string;
  readonly holder: string;
  readonly expiresAt: number;
}

export interface ClusterHost {
  readonly host: string;
  readonly alive: boolean;
  readonly lastSeen: number;
  readonly report: ClusterHostReport;
}

const TASK_CHARS = 6_000;
const LATEST_CHARS = 2_000;
const MAX_THREADS = 40;
const MAX_MOVES = 20;
/** Threads of a host lost longer ago are history, not work to pick up. */
const RESUME_HORIZON_MS = 24 * 3_600_000;
/**
 * How long a host must have been silent before anyone resumes its threads. The registry calls a
 * host dead after two minutes without a heartbeat, but a host that loses its internet for that long
 * or reboots is not lost: resuming its threads then interrupts sessions that were working fine
 * (gerrit-pc lost its internet for two minutes and had eight sessions taken).
 */
export const RESUME_MIN_GONE_MS = 5 * 60_000;
/** The best-placed survivor tries first; the others wait this much longer. */
export const RESUME_FALLBACK_DELAY_MS = 90_000;
/**
 * A T3 host counts as alive this long after its last heartbeat. Our own window, not the registry's
 * two minutes: heartbeats come every two minutes to spare the registry's request budget
 * (gils-studio/home#644).
 */
export const CLUSTER_ALIVE_MS = 5 * 60_000;
/** While the registry fails, a host's ticks back off by doubling up to this. */
export const MAX_TICK_BACKOFF_MS = 30 * 60_000;
/**
 * After the registry failed for this host, it failed for the others too, and they may still be
 * backing off: their silence proves nothing until a full backoff plus the resume wait has passed
 * (on 2026-11-30 a paused registry made pop-os take over five threads of a working gerrit-pc).
 */
export const REGISTRY_RECOVERY_MS = MAX_TICK_BACKOFF_MS + RESUME_MIN_GONE_MS;

export const registryHostKey = (environmentId: string) => `t3:${environmentId}`;
export const resumeLeaseName = (threadId: string) => `resume:${threadId}`;

const cut = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max)}\n[… cut]`;

const isWorking = (thread: OrchestrationV2ThreadShell) =>
  thread.activeRunId !== null ||
  ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status);

/**
 * The threads a host reports: listed, unarchived ones, working first, then the latest changed.
 * Working threads carry their task, so a survivor can resume them without reaching this host.
 */
export function threadReports(input: {
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly projects: ReadonlyArray<OrchestrationProjectShell>;
  readonly taskOf: (threadId: string) => string | null;
}): ReadonlyArray<ClusterThreadReport> {
  const projects = new Map(input.projects.map((project) => [project.id, project]));
  return (
    input.threads
      .filter((thread) => thread.archivedAt === null && isListedThreadLineage(thread.lineage))
      .map((thread) => ({ thread, working: isWorking(thread) }))
      // Other hosts keep copies of what is listed here, so the threads cut off are the oldest.
      .toSorted(
        (a, b) =>
          Number(b.working) - Number(a.working) ||
          DateTime.toEpochMillis(b.thread.updatedAt) - DateTime.toEpochMillis(a.thread.updatedAt),
      )
      .slice(0, MAX_THREADS)
      .map(({ thread, working }): ClusterThreadReport => {
        const project = projects.get(thread.projectId);
        const pullRequest = thread.linkedPullRequest ?? thread.branchPullRequest ?? null;
        const task = working ? input.taskOf(thread.id) : null;
        return {
          threadId: thread.id,
          title: thread.title,
          projectTitle: project?.title ?? "",
          repository: project?.repositoryIdentity?.canonicalKey ?? null,
          working,
          status: thread.status,
          branch: thread.branch,
          inWorktree: thread.worktreePath !== null,
          pullRequestUrl: pullRequest?.url ?? null,
          modelSelection: thread.modelSelection,
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          task: task === null ? null : cut(task, TASK_CHARS),
          latestMessage:
            working && thread.latestVisibleMessage
              ? cut(thread.latestVisibleMessage.text, LATEST_CHARS)
              : null,
          updatedAt: DateTime.formatIso(thread.updatedAt),
          ...(thread.delegatedFrom ? { delegatedFrom: thread.delegatedFrom } : {}),
        };
      })
  );
}

const decodeReport = Schema.decodeUnknownOption(ClusterHostReport);

/**
 * The registry's T3 hosts with a report this version understands; other hosts are left out. With
 * the registry's `now`, liveness is `CLUSTER_ALIVE_MS` since the last heartbeat.
 */
export function clusterHosts(
  hosts: ReadonlyArray<RegistryHost>,
  now?: number,
): ReadonlyArray<ClusterHost> {
  return hosts.flatMap((host) => {
    if (!host.host.startsWith(`${CLUSTER_REPORT_KIND}:`)) return [];
    const report = decodeReport(host.info);
    const alive = now === undefined ? host.alive : now - host.lastSeen < CLUSTER_ALIVE_MS;
    return Option.isSome(report)
      ? [{ host: host.host, alive, lastSeen: host.lastSeen, report: report.value }]
      : [];
  });
}

/** A host's own score at the neutral weight, with every sample known to the cluster for fleet reservations. */
export function scoreHost(
  resources: ClusterHostReport["resources"],
  samples: ReadonlyArray<ClusterHostReport["resources"]>,
  now: number,
) {
  const result = scoreLoad(
    {
      environmentId: "",
      resources,
      receivedAt: now,
      weight: NEUTRAL_LOAD_WEIGHT,
      fleetReservedMemoryBytes: fleetReservationFor(resources?.fleetNode, samples),
    },
    now,
  );
  return { score: result.score ?? null, skip: result.skip ?? null };
}

/** Where a new thread would land: the live host with the best score. */
export function nextPlacement(hosts: ReadonlyArray<ClusterHost>, now: number) {
  const alive = hosts.filter((host) => host.alive);
  const samples = alive.map((host) => host.report.resources);
  const environmentId = chooseByLoad(
    alive.map((host) => ({
      environmentId: host.report.environmentId,
      resources: host.report.resources,
      // Liveness comes from the registry; a heartbeat sample is up to one interval old.
      receivedAt: now,
      weight: NEUTRAL_LOAD_WEIGHT,
      fleetReservedMemoryBytes: fleetReservationFor(host.report.resources?.fleetNode, samples),
    })),
    now,
  );
  const host = alive.find((candidate) => candidate.report.environmentId === environmentId);
  return host ? { environmentId: host.report.environmentId, label: host.report.label } : null;
}

export interface ResumeCandidate {
  readonly from: ClusterHost;
  readonly thread: ClusterThreadReport;
}

/**
 * Working threads of lost hosts that this host could resume: it has their repository, and no
 * lease shows another host on it, and the host has been silent for `RESUME_MIN_GONE_MS`. The
 * best-scored survivor with the repository goes first; the others follow `RESUME_FALLBACK_DELAY_MS`
 * later, so one stuck survivor does not block it.
 */
export function resumeCandidates(input: {
  readonly hosts: ReadonlyArray<ClusterHost>;
  readonly selfEnvironmentId: string;
  readonly leases: ReadonlyArray<RegistryLease>;
  readonly handled: ReadonlySet<string>;
  readonly now: number;
  /** When the registry last came back after failing for this host; null if it has not failed. */
  readonly registryBackAt: number | null;
}): ReadonlyArray<ResumeCandidate> {
  const { hosts, selfEnvironmentId, now } = input;
  const self = hosts.find((host) => host.report.environmentId === selfEnvironmentId);
  if (!self) return [];
  if (input.registryBackAt !== null && now - input.registryBackAt < REGISTRY_RECOVERY_MS) return [];
  const activeLease = new Set(
    input.leases.filter((lease) => lease.expiresAt > now).map((lease) => lease.name),
  );
  const survivors = hosts.filter((host) => host.alive);
  const samples = survivors.map((host) => host.report.resources);
  const scoreOf = (host: ClusterHost) => scoreHost(host.report.resources, samples, now).score ?? -1;
  const out: ResumeCandidate[] = [];
  for (const from of hosts) {
    if (from.alive || from.report.environmentId === selfEnvironmentId) continue;
    if (now - from.lastSeen > RESUME_HORIZON_MS) continue;
    for (const thread of from.report.threads) {
      if (!thread.working || thread.repository === null) continue;
      if (!self.report.repositories.includes(thread.repository)) continue;
      if (input.handled.has(thread.threadId) || activeLease.has(resumeLeaseName(thread.threadId)))
        continue;
      const repository = thread.repository;
      const best = survivors
        .filter((host) => host.report.repositories.includes(repository))
        .toSorted((a, b) => scoreOf(b) - scoreOf(a) || a.host.localeCompare(b.host))[0];
      const goneFor = now - from.lastSeen;
      const isBest = best?.report.environmentId === selfEnvironmentId;
      if (goneFor < RESUME_MIN_GONE_MS + (isBest ? 0 : RESUME_FALLBACK_DELAY_MS)) continue;
      out.push({ from, thread });
    }
  }
  return out;
}

/**
 * This host's working threads that another host resumed while this one was unreachable: they
 * stop here, so two agents never work one branch.
 */
export function resumedElsewhere(input: {
  readonly ownWorkingThreadIds: ReadonlyArray<string>;
  readonly leases: ReadonlyArray<RegistryLease>;
  readonly selfHolder: string;
}): ReadonlyArray<{ readonly threadId: string; readonly holder: string }> {
  const byName = new Map(input.leases.map((lease) => [lease.name, lease]));
  return input.ownWorkingThreadIds.flatMap((threadId) => {
    const lease = byName.get(resumeLeaseName(threadId));
    return lease && lease.holder !== input.selfHolder ? [{ threadId, holder: lease.holder }] : [];
  });
}

const STOPPED_STATUSES: ReadonlySet<string> = new Set(["interrupted", "cancelled", "failed"]);

/**
 * Own threads that stopped and may have been resumed by another host while this one was gone.
 * The work goes on there, so once the registry confirms the resume they settle out of the list.
 */
export function stoppedResumeCandidates(input: {
  readonly threads: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadShell,
      "id" | "activeRunId" | "status" | "archivedAt" | "settledOverride"
    >
  >;
  readonly checked: ReadonlySet<string>;
}): ReadonlyArray<string> {
  return input.threads.flatMap((thread) =>
    thread.activeRunId === null &&
    thread.archivedAt === null &&
    thread.settledOverride === null &&
    STOPPED_STATUSES.has(thread.status) &&
    !input.checked.has(thread.id)
      ? [thread.id]
      : [],
  );
}

/**
 * Whether a thread's resume record names a continuation on another environment that the thread
 * has not been picked up again since: a message after the resume means someone went on here.
 */
export function resumedOnOtherEnvironment(input: {
  readonly record: unknown;
  readonly selfEnvironmentId: string;
  readonly latestUserMessageAt: DateTime.Utc | null;
}): boolean {
  const { record } = input;
  if (typeof record !== "object" || record === null) return false;
  const { toEnvironmentId, at } = record as {
    readonly toEnvironmentId?: unknown;
    readonly at?: unknown;
  };
  if (typeof toEnvironmentId !== "string" || toEnvironmentId === input.selfEnvironmentId) {
    return false;
  }
  if (input.latestUserMessageAt === null) return true;
  return typeof at === "number" && DateTime.toEpochMillis(input.latestUserMessageAt) <= at;
}

/** The first message of a resumed thread: where it came from, its task, and how to continue. */
export function resumePrompt(input: {
  readonly from: ClusterHost;
  readonly thread: ClusterThreadReport;
  readonly branchOnRemote: boolean;
}): string {
  const { from, thread } = input;
  const lostAt = DateTime.formatIso(DateTime.makeUnsafe(from.lastSeen));
  const where = thread.branch
    ? input.branchOnRemote
      ? `from its pushed branch \`${thread.branch}\``
      : `on a new worktree: its branch \`${thread.branch}\` was never pushed, so start from the base branch`
    : "in the project folder";
  return [
    `[Resumed: ${from.report.label} stopped answering]`,
    "",
    `This thread ("${thread.title}") ran on ${from.report.label}, which has not been heard from since ${lostAt}. It continues here ${where}.${thread.pullRequestUrl ? ` Its pull request: ${thread.pullRequestUrl}.` : ""} Work that was not pushed before then is lost.`,
    "",
    "Before you go on: read the pull request description and the branch's commits to see how far it got, and do not repeat steps that already landed.",
    ...(thread.task ? ["", "The task it was working on:", "", thread.task] : []),
    ...(thread.latestMessage ? ["", "Its latest message there:", "", thread.latestMessage] : []),
  ].join("\n");
}

/**
 * Whether `fleet ls --json` reached the machine behind a host: a silent registry entry is no
 * proof of a dead machine, and every resume duplicates a chat. Null when fleet does not know it.
 */
export function fleetReachesHost(fleetLsJson: string, host: ClusterHost): boolean | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fleetLsJson);
  } catch {
    return null;
  }
  const nodes = (parsed as { readonly nodes?: unknown } | null)?.nodes;
  if (!Array.isArray(nodes)) return null;
  const fleetNode = host.report.resources?.fleetNode?.toLowerCase();
  const label = host.report.label.toLowerCase();
  const named = (value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined);
  const node =
    nodes.find((candidate) => fleetNode !== undefined && named(candidate?.name) === fleetNode) ??
    nodes.find((candidate) => named(candidate?.name) === label || named(candidate?.host) === label);
  return node === undefined ? null : node.ok === true;
}

/** The resume message's id names where the thread came from, so clients can draw the switch. */
export const resumeMessageId = (fromEnvironmentId: string, threadId: string) =>
  `${CLUSTER_RESUME_MESSAGE_PREFIX}${fromEnvironmentId}:${threadId}`;

export const addMove = (moves: ReadonlyArray<ClusterMove>, move: ClusterMove) =>
  [move, ...moves.filter((existing) => existing.threadId !== move.threadId)].slice(0, MAX_MOVES);
