import {
  CloudSpeechError,
  CloudSpeechKeys,
  EnvironmentSpeechPostProcessingRequest,
  EnvironmentSpeechPostProcessingResult,
  EnvironmentSpeechTranscriptionResult,
  ModelSelection,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2Command,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2GetThreadProjectionError,
  OrchestrationV2ThreadBoundedSnapshot,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadStreamItem,
  type OrchestrationProjectShell,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  OrchestrationV2ThreadShell,
  type PeerLinkName,
  type VcsStatusStreamEvent,
  type PullRequestListEntry,
  RunId,
  WS_METHODS,
} from "@t3tools/contracts";
import type { FakeHost } from "@t3tools/client-runtime/testkit/FakeHost";
import { threadProjection } from "@t3tools/client-runtime/testkit/Orchestration";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { answer, route, subscription } from "./FakeWire.ts";
import * as Timeline from "./fixtures/Timeline.ts";
import {
  project,
  PULL_REQUESTS,
  READY_SPEECH_STATUS,
  SPEECH_MODEL,
  thread,
  WORKSPACE_FILES,
} from "./fixtures/ServerData.ts";

export * from "./fixtures/ServerData.ts";

/** A reply the fake server refuses, which it answers as a 500. */
export class FakeUnavailable extends Schema.TaggedError<FakeUnavailable>()("FakeUnavailable", {}) {}

export interface FakeVoice {
  /**
   * What the environment's model hears in each recording; `hello world` unless set. A cloud
   * provider's refusal answers as the server does, with the provider's reason.
   */
  readonly transcribe?: (request: {
    readonly cloudProvider: string | null;
  }) => Effect.Effect<string, FakeUnavailable | CloudSpeechError>;
  /** Each transcript's cleanup; the transcript unchanged unless set. */
  readonly cleanUp?: (
    request: EnvironmentSpeechPostProcessingRequest,
  ) => Effect.Effect<string, FakeUnavailable>;
  /** Which cloud providers hold a key on this environment; none unless set. */
  readonly cloudKeys?: CloudSpeechKeys;
  /** The environment's local model: downloaded and selected unless `missing`. */
  readonly model?: "ready" | "missing";
  /** Each model download, which installs the model once it succeeds; at once unless set. */
  readonly download?: () => Effect.Effect<void, FakeUnavailable>;
}

export interface FakeServerOptions {
  /** Prefixes the attachment ids this server mints, so reopened pages never see an id twice. */
  readonly idPrefix?: string;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  readonly threads?: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** The workspace by path, searched and read; `WORKSPACE_FILES` when omitted. */
  readonly files?: Readonly<Record<string, string>>;
  /** The prompt the server offers next on every thread. */
  readonly suggestion?: string;
  readonly pullRequests?: ReadonlyArray<PullRequestListEntry>;
  readonly voice?: FakeVoice;
  /** Attachments the server holds, by id, served from their asset URLs; any other id is a 404. */
  readonly attachments?: Readonly<
    Record<
      string,
      string | Uint8Array<ArrayBuffer> | Effect.Effect<string | Uint8Array<ArrayBuffer>>
    >
  >;
  /**
   * The server's answer to each command it is sent, after a fork's side chat joins the shell;
   * accepted unless set.
   */
  readonly dispatch?: (
    command: OrchestrationV2Command,
  ) => Effect.Effect<void, OrchestrationV2DispatchCommandError>;
  /**
   * Whether the socket drops under a command, as a reconnect mid-request does: before the server
   * got it (`"request"`, never applied) or after it applied it (`"reply"`, its answer lost).
   * `attempt` counts the command's sends.
   */
  readonly drops?: (
    command: OrchestrationV2Command,
    attempt: number,
  ) => "request" | "reply" | undefined;
  /** The status the upload endpoint answers each upload with; 200 unless set. */
  readonly upload?: (attachmentId: string) => Effect.Effect<number>;
  /** What the checkout's status reports first; open with no status yet unless set. */
  readonly vcs?: VcsStatusStreamEvent;
  /** The machines this server is peer-linked to, whose threads its agents can read. */
  readonly peerLinks?: ReadonlyArray<PeerLinkName>;
}

const encodeHttpShell = Schema.encodeSync(Schema.toCodecJson(OrchestrationV2ShellHttpSnapshot));
const encodeModelSelection = Schema.encodeSync(Schema.toCodecJson(ModelSelection)) as (
  selection: ModelSelection,
) => (typeof OrchestrationV2ThreadShell.Encoded)["modelSelection"];
const THREAD_SEQUENCE = 1;
const encodeBoundedSnapshot = Schema.encodeSync(
  Schema.toCodecJson(OrchestrationV2ThreadBoundedSnapshot),
);
const encodeCloudKeys = Schema.encodeSync(Schema.toCodecJson(CloudSpeechKeys));
const encodeCloudSpeechError = Schema.encodeSync(Schema.toCodecJson(CloudSpeechError));
const encodeTranscript = Schema.encodeSync(
  Schema.toCodecJson(EnvironmentSpeechTranscriptionResult),
);
const encodeCleanUp = Schema.encodeSync(Schema.toCodecJson(EnvironmentSpeechPostProcessingResult));
const decodeCleanUp = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.toCodecJson(EnvironmentSpeechPostProcessingRequest)),
);

/**
 * The server's refusal of a command it judged, with its domain error as the cause a real server
 * sends, which tells the client the command was not applied.
 */
export const refusal = (command: OrchestrationV2Command, message: string) =>
  new OrchestrationV2DispatchCommandError({
    commandId: command.commandId,
    commandType: command.type,
    message,
    cause: Object.assign(new Error(message), { name: "OrchestratorCommandRejectedError" }),
  });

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

  // Each thread's projection as the server holds it: its shell's until a command changes it.
  const projections = new Map<string, OrchestrationV2ThreadProjection>();
  const threadSequences = new Map<string, number>();
  const sequenceOf = (threadId: string) => threadSequences.get(threadId) ?? THREAD_SEQUENCE;
  const projectionOf = (threadId: string) => {
    const held = projections.get(threadId);
    if (held !== undefined) return held;
    const shellThread = snapshot.threads.find((candidate) => candidate.id === threadId);
    return shellThread === undefined ? undefined : threadProjection(shellThread);
  };
  // A thread loads its bounded snapshot over HTTP, then resumes its stream from that sequence.
  const threadLoads: Array<string> = [];
  host.setHttpPatternHandler(
    "thread-snapshots",
    (pathname) => /^\/api\/orchestration\/threads\/[^/]+\/bounded$/.test(pathname),
    ({ url }) =>
      Effect.sync(() => {
        const threadId = decodeURIComponent(url.pathname.split("/")[4] ?? "");
        threadLoads.push(threadId);
        const projection = projectionOf(threadId);
        return projection === undefined
          ? new Response("not found", { status: 404 })
          : Response.json(
              encodeBoundedSnapshot({
                snapshotSequence: sequenceOf(threadId),
                projection,
                historyCursor: null,
                hasMoreHistory: false,
                latestLocalTurnOrdinal: null,
              }),
            );
      }),
  );
  const threadStreams = subscription(
    host,
    ORCHESTRATION_V2_WS_METHODS.subscribeThread,
    ({ threadId, afterSequence }): ReadonlyArray<OrchestrationV2ThreadStreamItem> => {
      const projection = projectionOf(threadId);
      if (projection === undefined || afterSequence === sequenceOf(threadId)) {
        return [{ kind: "synchronized" }];
      }
      return [
        { kind: "snapshot", snapshotSequence: sequenceOf(threadId), projection },
        { kind: "synchronized" },
      ];
    },
  );
  const projectionReads = answer(
    host,
    ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
    ({ threadId }) =>
      projectionOf(threadId) ??
      Effect.fail(
        new OrchestrationV2GetThreadProjectionError({ threadId, message: "Thread not found" }),
      ),
  );
  /** Replaces a thread's projection and streams it to the thread's open subscriptions. */
  const updateProjection = (
    threadId: string,
    update: (projection: OrchestrationV2ThreadProjection) => OrchestrationV2ThreadProjection,
  ) => {
    const current = projectionOf(threadId);
    if (current === undefined) return;
    const next = update(current);
    const sequence = sequenceOf(threadId) + 1;
    projections.set(threadId, next);
    threadSequences.set(threadId, sequence);
    threadStreams.push({ kind: "snapshot", snapshotSequence: sequence, projection: next });
  };
  // The page's other live state, held open with nothing to report.
  subscription(host, WS_METHODS.subscribeServerLifecycle);
  subscription(host, WS_METHODS.subscribeDeviceState);
  subscription(host, WS_METHODS.subscribeTerminalMetadata);
  subscription(host, WS_METHODS.subscribeAuthAccess);
  subscription(host, WS_METHODS.subscribePreviewEvents);
  answer(host, WS_METHODS.previewList, () => ({
    sessions: [],
    serverEpoch: "epoch-1",
    revision: 0,
  }));

  // Titles match in the client's own shell; the server finds no messages.
  const threadSearches = answer(host, ORCHESTRATION_V2_WS_METHODS.searchThreads, () => ({
    matches: [],
  }));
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

  const uploadPrefix = `upload-${options.idPrefix ?? "a"}`;
  let uploadCount = 0;
  answer(host, WS_METHODS.attachmentsCreateUploadUrl, () => {
    uploadCount += 1;
    const attachmentId = `${uploadPrefix}-${uploadCount}`;
    return {
      attachmentId,
      relativeUrl: `/api/attachments/upload/${attachmentId}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  });
  const uploads: Array<{
    readonly attachmentId: string;
    readonly contentType: string | null;
    readonly size: number;
  }> = [];
  const uploadReply = options.upload ?? (() => Effect.succeed(200));
  host.setHttpPatternHandler(
    "attachment-uploads",
    (pathname) => pathname.startsWith("/api/attachments/upload/"),
    ({ url, headers }) => {
      const attachmentId = url.pathname.slice("/api/attachments/upload/".length);
      uploads.push({
        attachmentId,
        contentType: headers.get("content-type"),
        size: Number(headers.get("content-length") ?? 0),
      });
      return Effect.map(uploadReply(attachmentId), (status) => new Response(null, { status }));
    },
  );
  answer(host, WS_METHODS.assetsCreateUrl, ({ resource }) => ({
    relativeUrl: `/api/assets/token/${resource._tag === "attachment" ? resource.attachmentId : "asset"}`,
    expiresAt: Number.MAX_SAFE_INTEGER,
  }));
  const deletedAttachments = answer(host, WS_METHODS.attachmentsDelete, () => undefined);
  const assetReads: Array<string> = [];
  host.setHttpPatternHandler(
    "attachment-assets",
    (pathname) => pathname.startsWith("/api/assets/token/"),
    ({ url }) => {
      const id = decodeURIComponent(url.pathname.slice("/api/assets/token/".length));
      assetReads.push(id);
      const held = options.attachments?.[id];
      if (held === undefined) return Effect.succeed(new Response("not found", { status: 404 }));
      return Effect.map(
        Effect.isEffect(held) ? held : Effect.succeed(held),
        (body) => new Response(body),
      );
    },
  );

  const voiceOptions = options.voice ?? {};
  const transcribe = voiceOptions.transcribe ?? (() => Effect.succeed("hello world"));
  // Each transcription as the server decodes it: its provider and the samples it heard.
  const transcriptions: Array<{
    readonly cloudProvider: string | null;
    readonly model: string | null;
    readonly samples: Float32Array;
  }> = [];
  const transcribed = (reply: Effect.Effect<string, FakeUnavailable | CloudSpeechError>) =>
    reply.pipe(
      Effect.map((text) => Response.json(encodeTranscript({ text }))),
      Effect.catchTags({
        CloudSpeechError: (error) =>
          Effect.succeed(Response.json(encodeCloudSpeechError(error), { status: 422 })),
        FakeUnavailable: () => Effect.succeed(new Response("unavailable", { status: 500 })),
      }),
    );
  const heard = (bytes: Uint8Array | null) => {
    if (bytes === null) return new Float32Array();
    const { pcm } = decodeSpeechPcmRequest(bytes);
    return pcm instanceof Float32Array
      ? pcm
      : new Float32Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength));
  };
  let modelInstalled = voiceOptions.model !== "missing";
  const speechModels = () => ({
    models: [
      {
        ...SPEECH_MODEL,
        active: modelInstalled,
        state: modelInstalled ? "installed" : "downloadable",
      },
    ],
  });
  const voice = {
    statusReads: route(host, "/api/voice/status", () =>
      Effect.sync(() =>
        Response.json({
          ...READY_SPEECH_STATUS,
          state: modelInstalled ? "ready" : "missing-model",
        }),
      ),
    ),
    prepares: route(host, "/api/voice/models/prepare", () =>
      Effect.succeed(Response.json({ prepared: true })),
    ),
    modelReads: route(host, "/api/voice/models", () =>
      Effect.sync(() => Response.json(speechModels())),
    ),
    downloads: route(host, "/api/voice/models/download", () =>
      orFailure(voiceOptions.download?.() ?? Effect.void, () => {
        modelInstalled = true;
        return Response.json(speechModels());
      }),
    ),
    transcriptions,
    cleanups: [] as Array<EnvironmentSpeechPostProcessingRequest>,
    cloudKeyReads: route(host, "/api/voice/cloud/keys", () =>
      Effect.succeed(
        Response.json(encodeCloudKeys(voiceOptions.cloudKeys ?? { openai: false, xai: false })),
      ),
    ),
  };
  route(host, "/api/voice/transcribe", ({ bytes }) => {
    transcriptions.push({ cloudProvider: null, model: null, samples: heard(bytes) });
    return transcribed(transcribe({ cloudProvider: null }));
  });
  host.setHttpPatternHandler(
    "cloud-transcription",
    (pathname) => /^\/api\/voice\/cloud\/[^/]+\/transcribe$/.test(pathname),
    ({ url, bytes }) => {
      const cloudProvider = url.pathname.split("/")[4] ?? null;
      transcriptions.push({
        cloudProvider,
        model: url.searchParams.get("model"),
        samples: heard(bytes),
      });
      return transcribed(transcribe({ cloudProvider }));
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

  let secretCount = 0;
  const storedSecrets = answer(host, WS_METHODS.secretsStorePasted, () => {
    secretCount += 1;
    return { file: `/state/secrets/files/${secretCount.toString(16).padStart(32, "0")}` };
  });
  // A message the server takes becomes its thread's next run, started; a story ends it.
  const applied = (command: OrchestrationV2Command) =>
    command.type !== "message.dispatch"
      ? Effect.void
      : Effect.map(DateTime.now, (now) =>
          updateProjection(command.threadId, (projection) => {
            const ordinal = projection.runs.length + 1;
            const runId = `${command.threadId}-run-${ordinal}`;
            return {
              ...projection,
              runs: [
                ...projection.runs,
                Timeline.run(command.threadId, runId, ordinal, "running", command.messageId, {
                  requestedAt: now,
                  startedAt: now,
                  completedAt: null,
                }),
              ],
              messages: [
                ...projection.messages,
                Timeline.userMessage(command.threadId, command.messageId, runId, command.text),
              ],
            };
          }),
        );
  let sequence = 1;
  // The server's receipts: a command sent again is answered as it was, not applied twice.
  const receipts = new Map<string, number>();
  const attempts = new Map<string, number>();
  const commands = answer(host, ORCHESTRATION_V2_WS_METHODS.dispatchCommand, (command) => {
    const attempt = (attempts.get(command.commandId) ?? 0) + 1;
    attempts.set(command.commandId, attempt);
    const dropped = options.drops?.(command, attempt);
    const drop = Effect.sync(() => host.dropSockets()).pipe(Effect.andThen(Effect.never));
    if (dropped === "request") {
      // The socket died before the server read it, so the server never had it.
      commands.splice(commands.lastIndexOf(command), 1);
      return drop;
    }
    const answered = (sequence: number) =>
      dropped === "reply" ? drop : Effect.succeed({ sequence });
    const receipt = receipts.get(command.commandId);
    if (receipt !== undefined) return answered(receipt);
    // A fork's side chat joins the shell, as the server's projection adds it.
    if (command.type === "thread.fork") {
      const source = snapshot.threads.find((existing) => existing.id === command.sourceThreadId);
      shell.updateThread(
        thread({
          id: command.targetThreadId,
          projectId: source?.projectId ?? "proj-1",
          title: command.title ?? "Side chat",
        }),
      );
    }
    return (options.dispatch?.(command) ?? Effect.void).pipe(
      Effect.flatMap(() => applied(command)),
      Effect.flatMap(() => {
        sequence += 1;
        receipts.set(command.commandId, sequence);
        return answered(sequence);
      }),
    );
  });
  let launchCount = 1;
  // A launched thread joins the shell, as the server's projection would add it.
  const launches = answer(host, ORCHESTRATION_V2_WS_METHODS.launchThread, (input) => {
    const launched = thread({
      id: input.threadId ?? `thread-launched-${launchCount++}`,
      projectId: input.projectId,
      title: input.title,
      providerInstanceId: input.modelSelection.instanceId,
      modelSelection: encodeModelSelection(input.modelSelection),
      runtimeMode: input.runtimeMode,
      interactionMode: input.interactionMode,
    });
    shell.updateThread(launched);
    return { threadId: launched.id, projection: threadProjection(launched), resumed: false };
  });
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
  answer(host, WS_METHODS.peerLinksNames, () => ({ links: options.peerLinks ?? [] }));
  const vcsStatus = subscription(host, WS_METHODS.subscribeVcsStatus, () =>
    options.vcs === undefined ? [] : [options.vcs],
  );
  answer(host, WS_METHODS.workspaceListFolders, () => ({ folders: [] }));
  // Projects declare no worktree layout, so a worktree launch needs no approval.
  answer(host, WS_METHODS.workspaceLayoutCommands, () => ({ commands: [] }));
  const local = options.vcs?._tag === "snapshot" ? options.vcs.local : null;
  const refLists = answer(host, WS_METHODS.vcsListRefs, () => ({
    isRepo: local?.isRepo === true,
    hasPrimaryRemote: local?.hasPrimaryRemote === true,
    refs:
      local?.refName == null
        ? []
        : [{ name: local.refName, current: true, isDefault: true, worktreePath: null }],
    nextCursor: null,
    totalCount: local?.refName == null ? 0 : 1,
  }));
  // A clean checkout: its review preview holds nothing.
  answer(host, WS_METHODS.reviewGetDiffPreview, ({ cwd }) =>
    Effect.map(DateTime.now, (generatedAt) => ({ cwd, generatedAt, sources: [] })),
  );
  const providerRefreshes = answer(host, WS_METHODS.serverRefreshProviders, () => ({
    providers: host.serverConfig.providers,
  }));
  return {
    host,
    shell,
    threadLoads,
    threadStreams,
    projectionReads,
    updateProjection,
    searches,
    threadSearches,
    reads,
    uploads,
    deletedAttachments,
    assetReads,
    storedSecrets,
    voice,
    commands,
    launches,
    suggestions,
    pullRequestLists,
    vcsStatus,
    refLists,
    providerRefreshes,
    /** The messages the app dispatched, in order. */
    messages: () =>
      commands.flatMap((command) => (command.type === "message.dispatch" ? [command] : [])),
  };
};

export type FakeServer = ReturnType<typeof makeFakeServer>;
