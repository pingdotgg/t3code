import {
  WS_METHODS,
  type JiraAgentSessionLink,
  type JiraAgentStatus,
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
export interface JiraAgentSessionIndex {
  readonly byThreadId: ReadonlyMap<ThreadId, JiraAgentSessionLink>;
  readonly byPipelineRunId: ReadonlyMap<PipelineRunId, JiraAgentSessionLink>;
}

/** A thread or run can carry several sessions over time; the most recently updated wins. */
export function indexJiraAgentSessions(
  sessions: ReadonlyArray<JiraAgentSessionLink>,
): JiraAgentSessionIndex {
  const byThreadId = new Map<ThreadId, JiraAgentSessionLink>();
  const byPipelineRunId = new Map<PipelineRunId, JiraAgentSessionLink>();
  for (const link of sessions) {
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
  return { byThreadId, byPipelineRunId };
}

/**
 * The Jira agent per environment: a live status stream (the wizard and the settings block read
 * it, and every mutation answers through it), a live sessions index (thread and run badges), and
 * the guarded commands. Subscribe with `input: {}`.
 */
export function createJiraAgentEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  };
  const command = <const TTag extends JiraAgentCommandTag>(name: string, tag: TTag) =>
    createEnvironmentRpcCommand(runtime, {
      label: `environment-data:jira-agent:${name}`,
      tag,
      scheduler,
      concurrency: serialPerEnvironment,
    });
  return {
    status: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:jira-agent:status",
      tag: WS_METHODS.jiraAgentSubscribeStatus,
    }),
    sessions: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:jira-agent:sessions",
      tag: WS_METHODS.jiraAgentSubscribeSessions,
      transform: (stream) => Stream.map(stream, indexJiraAgentSessions),
    }),
    checkPublicUrl: command("check-public-url", WS_METHODS.jiraAgentCheckPublicUrl),
    listAccounts: command("list-accounts", WS_METHODS.jiraAgentListAccounts),
    selectAccount: command("select-account", WS_METHODS.jiraAgentSelectAccount),
    reconnect: command("reconnect", WS_METHODS.jiraAgentReconnect),
    removeAccount: command("remove-account", WS_METHODS.jiraAgentRemoveAccount),
    setEnabled: command("set-enabled", WS_METHODS.jiraAgentSetEnabled),
    registerWebhook: command("register-webhook", WS_METHODS.jiraAgentRegisterWebhook),
    showWebhook: command("show-webhook", WS_METHODS.jiraAgentShowWebhook),
    chooseWebhook: command("choose-webhook", WS_METHODS.jiraAgentChooseWebhook),
    removeWebhook: command("remove-webhook", WS_METHODS.jiraAgentRemoveWebhook),
    listProjects: command("list-projects", WS_METHODS.jiraAgentListProjects),
    saveRoute: command("save-route", WS_METHODS.jiraAgentSaveRoute),
    deleteRoute: command("delete-route", WS_METHODS.jiraAgentDeleteRoute),
    findUsers: command("find-users", WS_METHODS.jiraAgentFindUsers),
    startTest: command("start-test", WS_METHODS.jiraAgentStartTest),
  };
}

type JiraAgentCommandTag =
  | typeof WS_METHODS.jiraAgentCheckPublicUrl
  | typeof WS_METHODS.jiraAgentListAccounts
  | typeof WS_METHODS.jiraAgentSelectAccount
  | typeof WS_METHODS.jiraAgentReconnect
  | typeof WS_METHODS.jiraAgentRemoveAccount
  | typeof WS_METHODS.jiraAgentSetEnabled
  | typeof WS_METHODS.jiraAgentRegisterWebhook
  | typeof WS_METHODS.jiraAgentShowWebhook
  | typeof WS_METHODS.jiraAgentChooseWebhook
  | typeof WS_METHODS.jiraAgentRemoveWebhook
  | typeof WS_METHODS.jiraAgentListProjects
  | typeof WS_METHODS.jiraAgentSaveRoute
  | typeof WS_METHODS.jiraAgentDeleteRoute
  | typeof WS_METHODS.jiraAgentFindUsers
  | typeof WS_METHODS.jiraAgentStartTest;

export type JiraAgentEnvironmentAtoms = ReturnType<typeof createJiraAgentEnvironmentAtoms>;
export type { JiraAgentStatus };
