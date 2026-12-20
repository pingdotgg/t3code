import {
  CloudSpeechKeys,
  EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechTranscriptionResult,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ShellHttpSnapshot,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
  type PullRequestListEntry,
  RunId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { answer, route, subscription } from "./FakeWire.ts";
import {
  project,
  PULL_REQUESTS,
  READY_SPEECH_STATUS,
  thread,
  WORKSPACE_FILES,
} from "./fixtures/ServerData.ts";

export * from "./fixtures/ServerData.ts";

/** A reply the fake server refuses, which it answers as a 500. */
export class FakeUnavailable extends Schema.TaggedError<FakeUnavailable>()("FakeUnavailable", {}) {}

export interface FakeVoice {
  /** What the environment's model hears in each recording; `hello world` unless set. */
  readonly transcribe?: (request: {
    readonly cloudProvider: string | null;
  }) => Effect.Effect<string, FakeUnavailable>;
  /** Each transcript's cleanup; the transcript unchanged unless set. */
  readonly cleanUp?: (
    request: EnvironmentSpeechPostProcessingRequest,
  ) => Effect.Effect<string, FakeUnavailable>;
  /** Which cloud providers hold a key on this environment; none unless set. */
  readonly cloudKeys?: CloudSpeechKeys;
}

export interface FakeServerOptions {
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** The workspace by path, searched and read; `WORKSPACE_FILES` when omitted. */
  readonly files?: Readonly<Record<string, string>>;
  /** The prompt the server offers next on every thread. */
  readonly suggestion?: string;
  readonly pullRequests?: ReadonlyArray<PullRequestListEntry>;
  readonly voice?: FakeVoice;
}

const encodeHttpShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
const encodeCloudKeys = Schema.encodeSync(Schema.toCodecJson(CloudSpeechKeys));
const encodeTranscript = Schema.encodeSync(
  Schema.toCodecJson(EnvironmentSpeechTranscriptionResult),
);
const encodeCleanUp = Schema.encodeSync(Schema.toCodecJson(EnvironmentSpeechPostProcessingResult));
const decodeCleanUp = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(EnvironmentSpeechPostProcessingRequest)),
);

/** A refused reply as the environment sends one: a 500. */
const orFailure = <A>(reply: Effect.Effect<A, FakeUnavailable>, respond: (value: A) => Response) =>
  reply.pipe(
    Effect.map(respond),
    Effect.orElseSucceed(() => new Response("unavailable", { status: 500 })),
  );

/**
 * One environment's server at the wire: what the app reads (the shell, by default `proj-1` with
 * `thread-1`; a workspace; pull requests; prompt suggestions; voice) and accepts (commands,
 * uploads), with logs of what it was sent.
 */
export const makeFakeServer = (host: FakeHost, options: FakeServerOptions = {}) => {
  const files = options.files ?? WORKSPACE_FILES;
  let snapshot: OrchestrationV2ShellSnapshot = {
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: options.projects ?? [project({ id: "proj-1" })],
    threads: options.threads ?? [thread({ id: "thread-1", projectId: "proj-1" })],
    archivedThreads: [],
  };
  // The page loads the shell over HTTP, then resumes the socket's stream from that sequence.
  const shellLoads = route(host, "/api/orchestration/shell", () =>
    Effect.sync(() => Response.json(encodeHttpShell(snapshot))),
  );
  const shellStream = subscription(
    host,
    ORCHESTRATION_V2_WS_METHODS.subscribeShell,
    ({ afterSequence }): ReadonlyArray<OrchestrationV2ShellStreamItem> =>
      afterSequence === snapshot.snapshotSequence
        ? [{ kind: "synchronized" }]
        : [{ kind: "snapshot", snapshot }, { kind: "synchronized" }],
  );
  const shell = {
    loads: shellLoads,
    subscriptions: shellStream.payloads,
    /** Replaces a thread (or adds it) and streams the change to open subscriptions. */
    updateThread: (next: OrchestrationV2ThreadShell) => {
      const sequence = snapshot.snapshotSequence + 1;
      snapshot = {
        ...snapshot,
        snapshotSequence: sequence,
        threads: [...snapshot.threads.filter((existing) => existing.id !== next.id), next],
      };
      shellStream.push({ kind: "thread.updated", sequence, location: "active", thread: next });
    },
  };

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

  const voiceOptions = options.voice ?? {};
  const transcribe = voiceOptions.transcribe ?? (() => Effect.succeed("hello world"));
  const transcriptions: Array<{ readonly cloudProvider: string | null }> = [];
  const voice = {
    statusReads: route(host, "/api/voice/status", () =>
      Effect.succeed(Response.json(READY_SPEECH_STATUS)),
    ),
    prepares: route(host, "/api/voice/models/prepare", () =>
      Effect.succeed(Response.json({ prepared: true })),
    ),
    transcriptions,
    cleanups: [] as Array<EnvironmentSpeechPostProcessingRequest>,
    cloudKeyReads: route(host, "/api/voice/cloud/keys", () =>
      Effect.succeed(
        Response.json(encodeCloudKeys(voiceOptions.cloudKeys ?? { openai: false, xai: false })),
      ),
    ),
  };
  route(host, "/api/voice/transcribe", () => {
    transcriptions.push({ cloudProvider: null });
    return orFailure(transcribe({ cloudProvider: null }), (text) =>
      Response.json(encodeTranscript({ text })),
    );
  });
  host.setHttpPatternHandler(
    "cloud-transcription",
    (pathname) => /^\/api\/voice\/cloud\/[^/]+\/transcribe$/.test(pathname),
    ({ url }) => {
      const cloudProvider = url.pathname.split("/")[4] ?? null;
      transcriptions.push({ cloudProvider });
      return orFailure(transcribe({ cloudProvider }), (text) =>
        Response.json(encodeTranscript({ text })),
      );
    },
  );
  route(host, "/api/voice/post-process", ({ body }) => {
    const request = decodeCleanUp(body ?? "");
    voice.cleanups.push(request);
    return orFailure(
      voiceOptions.cleanUp?.(request) ?? Effect.succeed(request.transcript),
      (text) => Response.json(encodeCleanUp({ text })),
    );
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
  // Open with no status yet, as a checkout the server is still reading.
  const vcsStatus = subscription(host, WS_METHODS.subscribeVcsStatus);
  answer(host, WS_METHODS.workspaceListFolders, () => ({ folders: [] }));
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  return {
    host,
    shell,
    searches,
    reads,
    uploads,
    uploadStatus,
    deletedAttachments,
    voice,
    commands,
    suggestions,
    pullRequestLists,
    vcsStatus,
    providerRefreshes,
    /** The messages the app dispatched, in order. */
    messages: () =>
      commands.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
