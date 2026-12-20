import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationProjectShell,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  RunId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import * as Effect from "effect/Effect";

import { answer, subscription } from "./FakeWire.ts";
import { project, PULL_REQUESTS, thread, WORKSPACE_FILES } from "./fixtures/ServerData.ts";

export * from "./fixtures/ServerData.ts";

export interface FakeServerOptions {
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** The workspace by path, searched and read; `WORKSPACE_FILES` when omitted. */
  readonly files?: Readonly<Record<string, string>>;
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
    const entries = Object.keys(files)
      .filter((path) => q.length === 0 || path.toLowerCase().includes(q))
      .map((path) => ({ path, kind: "file" as const }));
    return { entries, truncated: false };
  });
  const reads = answer(host, WS_METHODS.projectsReadFile, ({ relativePath }) => {
    const contents = files[relativePath];
    return {
      relativePath,
      contents: contents ?? "",
      byteLength: new TextEncoder().encode(contents ?? "").length,
      truncated: false,
      exists: contents !== undefined,
    };
  });
  let uploadCount = 0;
  answer(host, WS_METHODS.attachmentsCreateUploadUrl, () => {
    uploadCount += 1;
    return {
      attachmentId: `upload-${uploadCount}`,
      relativeUrl: `/api/attachments/upload/upload-${uploadCount}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  });
  const uploads: Array<{
    readonly attachmentId: string;
    readonly contentType: string | null;
    readonly size: number;
  }> = [];
  /** The status the upload endpoint answers; a test sets it to fail uploads. */
  const uploadStatus = { current: 200 };
  host.setHttpPatternHandler(
    "attachment-uploads",
    (pathname) => pathname.startsWith("/api/attachments/upload/"),
    ({ url, headers }) =>
      Effect.sync(() => {
        uploads.push({
          attachmentId: url.pathname.slice("/api/attachments/upload/".length),
          contentType: headers.get("content-type"),
          size: Number(headers.get("content-length") ?? 0),
        });
        return new Response(null, { status: uploadStatus.current });
      }),
  );
  answer(host, WS_METHODS.assetsCreateUrl, ({ resource }) => ({
    relativeUrl: `/api/assets/token/${resource._tag === "attachment" ? resource.attachmentId : "asset"}`,
    expiresAt: Number.MAX_SAFE_INTEGER,
  }));
  const deletedAttachments = answer(host, WS_METHODS.attachmentsDelete, () => undefined);
  // A local speech model, ready.
  host.setHttpHandler("/api/voice/status", () =>
    Effect.succeed(
      Response.json({
        supported: true,
        state: "ready",
        modelId: "base-en",
        model: "Base (English)",
        size: 150_000_000,
        supportsStreaming: false,
        supportsTranslation: false,
        acceleration: "auto",
        modelUnloadTimeout: "min_15",
        gpuDevices: [],
      }),
    ),
  );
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
  // Open with no status yet, as a checkout the server is still reading.
  const vcsStatus = subscription(host, WS_METHODS.subscribeVcsStatus);
  answer(host, WS_METHODS.workspaceListFolders, () => ({ folders: [] }));
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  return {
    host,
    providerRefreshes,
    vcsStatus,
    pullRequestLists,
    shell,
    searches,
    reads,
    uploads,
    uploadStatus,
    deletedAttachments,
    commands,
    suggestions,
    /** The messages the app dispatched, in order. */
    messages: () =>
      commands.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
