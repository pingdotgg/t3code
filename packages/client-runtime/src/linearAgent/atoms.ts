import {
  WS_METHODS,
  type LinearAgentSessionLink,
  type LinearAgentStatus,
  type PipelineRunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Stream from "effect/Stream";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "../state/runtime.ts";
import type * as Persistence from "../platform/persistence.ts";

/** The live sessions stream, indexed for the thread and pipeline-run headers and list rows. */
export interface LinearAgentSessionIndex {
  readonly byThreadId: ReadonlyMap<ThreadId, LinearAgentSessionLink>;
  readonly byPipelineRunId: ReadonlyMap<PipelineRunId, LinearAgentSessionLink>;
  /** `liveThreadIssueKey` of every session that has not ended: those threads are already mirrored. */
  readonly liveThreadIssues: ReadonlySet<string>;
  /** Sessions whose chat runs on a linked environment, as the stream lists them. */
  readonly remote: ReadonlyArray<LinearAgentSessionLink>;
}

export const liveThreadIssueKey = (threadId: string, issueIdentifier: string) =>
  `${threadId}\u0000${issueIdentifier.trim().toLowerCase()}`;

/** A thread or run can carry several sessions over time; the most recently updated wins. */
export function indexLinearAgentSessions(
  sessions: ReadonlyArray<LinearAgentSessionLink>,
): LinearAgentSessionIndex {
  const byThreadId = new Map<ThreadId, LinearAgentSessionLink>();
  const byPipelineRunId = new Map<PipelineRunId, LinearAgentSessionLink>();
  const liveThreadIssues = new Set<string>();
  for (const link of sessions) {
    if (link.threadId !== null && link.state !== "ended") {
      liveThreadIssues.add(liveThreadIssueKey(link.threadId, link.issueIdentifier));
    }
    if (link.threadId !== null) {
      const current = byThreadId.get(link.threadId);
      if (current === undefined || current.updatedAt <= link.updatedAt)
        byThreadId.set(link.threadId, link);
    }
    if (link.pipelineRunId !== null) {
      const current = byPipelineRunId.get(link.pipelineRunId);
      if (current === undefined || current.updatedAt <= link.updatedAt)
        byPipelineRunId.set(link.pipelineRunId, link);
    }
  }
  return {
    byThreadId,
    byPipelineRunId,
    liveThreadIssues,
    remote: sessions.filter((link) => link.environmentId !== null),
  };
}

/**
 * The Linear agent per environment: a live status stream (the wizard and the settings block read
 * it, and every mutation answers through it), a live sessions index (thread and run badges), and
 * the guarded commands. Subscribe with `input: {}`.
 */
export function createLinearAgentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const command = <const TTag extends LinearAgentCommandTag>(name: string, tag: TTag) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:linear-agent:${name}`,
      tag,
      scheduler,
      concurrency: serialPerEnvironment,
    });
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:linear-agent:status",
      tag: WS_METHODS.linearAgentSubscribeStatus,
    }),
    sessions: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:linear-agent:sessions",
      tag: WS_METHODS.linearAgentSubscribeSessions,
      transform: (stream) => Stream.map(stream, indexLinearAgentSessions),
    }),
    saveApp: command("save-app", WS_METHODS.linearAgentSaveApp),
    checkPublicUrl: command("check-public-url", WS_METHODS.linearAgentCheckPublicUrl),
    startInstall: command("start-install", WS_METHODS.linearAgentStartInstall),
    disconnectWorkspace: command("disconnect-workspace", WS_METHODS.linearAgentDisconnectWorkspace),
    remove: command("remove", WS_METHODS.linearAgentRemove),
    setEnabled: command("set-enabled", WS_METHODS.linearAgentSetEnabled),
    listTeams: command("list-teams", WS_METHODS.linearAgentListTeams),
    saveRoute: command("save-route", WS_METHODS.linearAgentSaveRoute),
    startTest: command("start-test", WS_METHODS.linearAgentStartTest),
    mirrorThread: command("mirror-thread", WS_METHODS.linearAgentMirrorThread),
    listProjects: command("list-projects", WS_METHODS.linearAgentListProjects),
    saveProjectDefault: command("save-project-default", WS_METHODS.linearAgentSaveProjectDefault),
    saveWorkers: command("save-workers", WS_METHODS.linearAgentSaveWorkers),
  };
}

type LinearAgentCommandTag =
  | typeof WS_METHODS.linearAgentSaveApp
  | typeof WS_METHODS.linearAgentCheckPublicUrl
  | typeof WS_METHODS.linearAgentStartInstall
  | typeof WS_METHODS.linearAgentDisconnectWorkspace
  | typeof WS_METHODS.linearAgentRemove
  | typeof WS_METHODS.linearAgentSetEnabled
  | typeof WS_METHODS.linearAgentListTeams
  | typeof WS_METHODS.linearAgentSaveRoute
  | typeof WS_METHODS.linearAgentStartTest
  | typeof WS_METHODS.linearAgentMirrorThread
  | typeof WS_METHODS.linearAgentListProjects
  | typeof WS_METHODS.linearAgentSaveProjectDefault
  | typeof WS_METHODS.linearAgentSaveWorkers;

export type LinearAgentEnvironmentAtoms = ReturnType<typeof createLinearAgentEnvironmentAtoms>;
export type { LinearAgentStatus };
