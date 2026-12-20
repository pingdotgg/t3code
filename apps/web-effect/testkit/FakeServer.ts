import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  RunId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";

import { answer, subscription } from "./FakeWire.ts";
import { project, PULL_REQUESTS, thread, WORKSPACE_FILES } from "./fixtures/ServerData.ts";

export * from "./fixtures/ServerData.ts";

export interface FakeServerOptions {
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly files?: ReadonlyArray<string>;
  /** The prompt the server offers next on every thread. */
  readonly suggestion?: string;
  readonly pullRequests?: ReadonlyArray<PullRequestListEntry>;
}

/**
 * A server's answers to what the app reads (the shell, by default `proj-1` with `thread-1`, a
 * workspace to search, prompt suggestions) and accepts (commands), with what it was sent.
 */
export const makeFakeServer = (host: FakeHost, options: FakeServerOptions = {}) => {
  const projects = options.projects ?? [project({ id: "proj-1" })];
  const threads = options.threads ?? [thread({ id: "thread-1", projectId: "proj-1" })];
  const files = options.files ?? WORKSPACE_FILES;
  const shell = subscription(host, ORCHESTRATION_V2_WS_METHODS.subscribeShell, () => [
    {
      kind: "snapshot",
      snapshot: { schemaVersion: 1, snapshotSequence: 1, projects, threads, archivedThreads: [] },
    },
    { kind: "synchronized" },
  ]);
  const searches = answer(host, WS_METHODS.projectsSearchEntries, ({ query }) => {
    const q = query.trim().toLowerCase();
    const entries = files
      .filter((path) => q.length === 0 || path.toLowerCase().includes(q))
      .map((path) => ({ path, kind: "file" as const }));
    return { entries, truncated: false };
  });
  const commands = answer(host, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, () => ({
    sequence: 2,
  }));
  const suggestions = subscription(
    host,
    ORCHESTRATION_V2_WS_METHODS.subscribePromptSuggestion,
    () =>
      options.suggestion === undefined
        ? []
        : [{ runId: RunId.make("run-1"), text: options.suggestion }],
  );
  subscription(host, WS_METHODS.subscribeProjectClones, () => [[]]);
  const pullRequests = options.pullRequests ?? PULL_REQUESTS;
  const pullRequestLists = answer(host, WS_METHODS.pullRequestsList, ({ query }) => {
    const q = query?.toLowerCase();
    return {
      viewers: { "github.com": "julius" },
      providers: [],
      entries: pullRequests.filter(
        (entry) =>
          q === undefined ||
          `${entry.number} ${entry.title} ${entry.headBranch} ${entry.baseBranch}`
            .toLowerCase()
            .includes(q),
      ),
      errors: [],
      truncated: false,
      nextCursors: {},
    };
  });
  answer(host, WS_METHODS.serverGetProviderRuntimeModeLimits, () => ({ limits: [] }));
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  return {
    host,
    providerRefreshes,
    pullRequestLists,
    shell,
    searches,
    commands,
    suggestions,
    /** The messages the app dispatched, in order. */
    messages: () =>
      commands.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
