/**
 * The context-agent app's memory settings over its HTTP API, read into T3's contract: long
 * conversations, recall, embedding, model downloads, failed interpretations and imports. The
 * app's lowercase tags and codes become the contract's names here.
 *
 * @module provider-context-agent/server/settings/engineMemorySettings
 */
import {
  ContextAgentConversationSettings,
  ContextAgentEmbeddingRunner,
  type ContextAgentEmbeddingSettings,
  ContextAgentImportActivity,
  type ContextAgentImportFailureReason,
  type ContextAgentImportSettings,
  type ContextAgentImportSource,
  ContextAgentImportWatch,
  ContextAgentInterpretationSettings,
  ContextAgentModelDownload,
  type ContextAgentModelPurpose,
  type ContextAgentRecallSettings,
  type ContextAgentUnplacedReason,
  ContextAgentWebGpuCheck,
  type ContextAgentWebGpuFailure,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Schema from "effect/Schema";
import type * as HttpClient from "effect/http/HttpClient";

import { getAppSetting } from "./appSettingsHttp.ts";

const EmbeddingMode = Schema.Literals(["cpu", "gpu"]);

/** The causes the app names when WebGPU cannot run the embedding model. */
const WebGpuReason = Schema.Literals([
  "no WebGPU device",
  "worker_load_failed",
  "worker_run_failed",
  "worker_lost_failed",
  "embedding_failed",
]);
const webGpuFailures = {
  "no WebGPU device": "noDevice",
  worker_load_failed: "workerLoadFailed",
  worker_run_failed: "workerRunFailed",
  worker_lost_failed: "workerLost",
  embedding_failed: "testFailed",
} satisfies Record<typeof WebGpuReason.Type, ContextAgentWebGpuFailure>;
const isWebGpuReason = Schema.is(WebGpuReason);

const EmbeddingView = Schema.Struct({
  choice: Schema.Literals(["auto", "cpu", "gpu"]),
  running: Schema.TaggedUnion({
    local: { mode: EmbeddingMode, device: Schema.NullOr(Schema.Literals(["cpu", "webgpu"])) },
    other: {},
  }),
  next: EmbeddingMode,
  gpu: Schema.TaggedUnion({
    available: { checkedAt: Schema.String },
    unavailable: { checkedAt: Schema.String, reason: Schema.String },
    unchecked: {},
    checking: {},
  }),
  unindexed: Schema.Int,
  maintenance: Schema.Struct({
    status: Schema.Literals(["pending", "running", "completed", "failed"]),
    repairedEdges: Schema.Int,
    suppressedEdges: Schema.Int,
    retiredTopics: Schema.Int,
    error: Schema.NullOr(Schema.String),
  }),
});

/** The app's names for what a downloaded model is for. */
const PurposeView = Schema.Literals(["embedding", "rerank", "gpu-check"]);
const purposes = {
  embedding: "embedding",
  rerank: "rerank",
  "gpu-check": "gpuCheck",
} satisfies Record<typeof PurposeView.Type, ContextAgentModelPurpose>;
/** The app's name for each purpose, as its retry takes it. */
export const enginePurposes = {
  embedding: "embedding",
  rerank: "rerank",
  gpuCheck: "gpu-check",
} satisfies Record<ContextAgentModelPurpose, typeof PurposeView.Type>;

const ModelDownloadsView = Schema.Array(
  Schema.TaggedUnion({
    downloading: {
      purpose: PurposeView,
      model: Schema.String,
      loaded: Schema.Number,
      total: Schema.Number,
      secondsLeft: Schema.NullOr(Schema.Number),
    },
    failed: { purpose: PurposeView, model: Schema.String },
  }),
);

const SourceView = Schema.Literals(["claude-code", "codex"]);
const sources = {
  "claude-code": "claudeCode",
  codex: "codex",
} satisfies Record<typeof SourceView.Type, ContextAgentImportSource>;

const UnplacedReasonView = Schema.Literals([
  "not_found",
  "not_directory",
  "overlaps_storage",
  "no_session_line",
  "no_project",
]);
const unplacedReasons = {
  not_found: "missing",
  not_directory: "notFolder",
  overlaps_storage: "overlapsAppStorage",
  no_session_line: "unknownConversation",
  no_project: "noProject",
} satisfies Record<typeof UnplacedReasonView.Type, ContextAgentUnplacedReason>;
const isUnplacedReason = Schema.is(UnplacedReasonView);

/** The failure tags an import records, as `Tag` or `Tag:Reason` joined by commas. */
const ImportFailureTag = Schema.Literals([
  "PlatformError",
  "SchemaError",
  "TranscriptDecompressFailed",
  "ImportStoreFailed",
  "BulkWriteFailed",
  "SqlError",
  "Defect",
  "Interrupted",
]);
const importFailureReasons = {
  PlatformError: "unreadable",
  SchemaError: "badFormat",
  TranscriptDecompressFailed: "decompressFailed",
  ImportStoreFailed: "storeFailed",
  BulkWriteFailed: "storeFailed",
  SqlError: "storeFailed",
  Defect: "unexpected",
  Interrupted: "interrupted",
} satisfies Record<typeof ImportFailureTag.Type, ContextAgentImportFailureReason>;
const isImportFailureTag = Schema.is(ImportFailureTag);
const PlatformFailure = Schema.Literals(["NotFound", "PermissionDenied"]);
const platformFailureReasons = {
  NotFound: "notFound",
  PermissionDenied: "permissionDenied",
} satisfies Record<typeof PlatformFailure.Type, ContextAgentImportFailureReason>;
const isPlatformFailure = Schema.is(PlatformFailure);

/**
 * A recorded failure's reasons. Anything unknown, such as text an older app stored, is `other`:
 * it can hold paths or transcript content.
 */
const importFailureReasonsOf = (recorded: string): ReadonlyArray<ContextAgentImportFailureReason> =>
  Arr.dedupe(
    recorded.split(",").map((part) => {
      const [tag, reason] = part.split(":");
      if (tag === "PlatformError" && isPlatformFailure(reason))
        return platformFailureReasons[reason];
      return isImportFailureTag(tag) ? importFailureReasons[tag] : "other";
    }),
  );

const ImportsView = Schema.Struct({
  enabled: Schema.Boolean,
  interpret: Schema.Boolean,
  sources: Schema.Array(
    Schema.Struct({
      name: SourceView,
      root: Schema.String,
      transcripts: Schema.Int,
      migrated: Schema.Int,
      nodes: Schema.Int,
      failed: Schema.Int,
    }),
  ),
  unplaced: Schema.Array(
    Schema.Struct({ cwd: Schema.String, reason: Schema.String, transcripts: Schema.Int }),
  ),
  failures: Schema.Array(
    Schema.Struct({ source: SourceView, path: Schema.String, reason: Schema.String }),
  ),
  unindexed: Schema.Int,
  activity: Schema.NullOr(
    Schema.TaggedUnion({
      running: {
        checked: Schema.Int,
        total: Schema.Int,
        written: Schema.Int,
        failed: Schema.Int,
        startedAt: Schema.String,
      },
      finished: {
        checked: Schema.Int,
        total: Schema.Int,
        written: Schema.Int,
        failed: Schema.Int,
        startedAt: Schema.String,
        finishedAt: Schema.String,
      },
      crashed: {
        startedAt: Schema.String,
        finishedAt: Schema.String,
        reason: Schema.Literals(["start", "count", "pass", "lost"]),
      },
    }),
  ),
  // The app already names these the contract's way.
  watch: Schema.NullOr(ContextAgentImportWatch),
});

const runners = ContextAgentEmbeddingRunner.cases;
const checks = ContextAgentWebGpuCheck.cases;
const downloads = ContextAgentModelDownload.cases;
const activities = ContextAgentImportActivity.cases;

export const readConversationSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  getAppSetting(httpClient, appUrl, ContextAgentConversationSettings, "/api/settings/conversation");

const RecallView = Schema.Struct({ crossProjectRecall: Schema.Boolean });

/** The projects the app shows, each with whether other projects' search leaves it out. */
const RecallProjectsView = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    root: Schema.String,
    crossRecallExcluded: Schema.Boolean,
  }),
);

export const readRecallSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    Effect.all(
      [
        getAppSetting(httpClient, appUrl, RecallView, "/api/settings/recall"),
        getAppSetting(httpClient, appUrl, RecallProjectsView, "/api/projects"),
      ],
      { concurrency: "unbounded" },
    ),
    ([recall, projects]): ContextAgentRecallSettings => ({
      crossProjectRecall: recall.crossProjectRecall,
      projects: projects.map(({ id, name, root, crossRecallExcluded }) => ({
        id,
        name,
        root,
        foundByOtherProjects: !crossRecallExcluded,
      })),
    }),
  );

export const readInterpretationSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  getAppSetting(
    httpClient,
    appUrl,
    ContextAgentInterpretationSettings,
    "/api/settings/interpretation",
  );

export const readEmbeddingSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    getAppSetting(httpClient, appUrl, EmbeddingView, "/api/settings/embedding"),
    (view): ContextAgentEmbeddingSettings => ({
      mode: view.choice,
      runner: Match.valueTags(view.running, {
        local: ({ mode, device }) => runners.Local.make({ mode, device }),
        other: () => runners.Other.make({}),
      }),
      nextMode: view.next,
      webGpu: Match.valueTags(view.gpu, {
        unchecked: () => checks.Unchecked.make({}),
        checking: () => checks.Checking.make({}),
        available: ({ checkedAt }) => checks.Available.make({ checkedAt }),
        unavailable: ({ checkedAt, reason }) =>
          checks.Unavailable.make({
            checkedAt,
            failure: isWebGpuReason(reason) ? webGpuFailures[reason] : "other",
          }),
      }),
      unindexed: view.unindexed,
      repair: {
        status: view.maintenance.status,
        repairedEdges: view.maintenance.repairedEdges,
        suppressedEdges: view.maintenance.suppressedEdges,
        retiredTopics: view.maintenance.retiredTopics,
        error: view.maintenance.error,
      },
    }),
  );

export const readModelDownloads = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    getAppSetting(httpClient, appUrl, ModelDownloadsView, "/api/settings/model-downloads"),
    Arr.map((download) =>
      Match.valueTags(download, {
        downloading: ({ purpose, model, loaded, total, secondsLeft }) =>
          downloads.Downloading.make({
            purpose: purposes[purpose],
            model,
            loadedBytes: loaded,
            totalBytes: total,
            secondsLeft,
          }),
        failed: ({ purpose, model }) =>
          downloads.Failed.make({ purpose: purposes[purpose], model }),
      }),
    ),
  );

export const readImportSettings = (httpClient: HttpClient.HttpClient, appUrl: string) =>
  Effect.map(
    getAppSetting(httpClient, appUrl, ImportsView, "/api/settings/imports"),
    (view): ContextAgentImportSettings => ({
      watching: view.enabled,
      interpret: view.interpret,
      sources: view.sources.map(({ name, root, transcripts, migrated, nodes, failed }) => ({
        source: sources[name],
        root,
        transcripts,
        migrated,
        nodes,
        failed,
      })),
      unplaced: view.unplaced.map(({ cwd, reason, transcripts }) => ({
        folder: cwd,
        reason: isUnplacedReason(reason) ? unplacedReasons[reason] : "other",
        transcripts,
      })),
      failures: view.failures.map(({ source, path, reason }) => ({
        source: sources[source],
        path,
        reasons: importFailureReasonsOf(reason),
      })),
      unindexed: view.unindexed,
      activity:
        view.activity === null
          ? null
          : Match.valueTags(view.activity, {
              running: ({ checked, total, written, failed, startedAt }) =>
                activities.Running.make({ checked, total, written, failed, startedAt }),
              finished: ({ checked, total, written, failed, startedAt, finishedAt }) =>
                activities.Finished.make({
                  checked,
                  total,
                  written,
                  failed,
                  startedAt,
                  finishedAt,
                }),
              crashed: ({ startedAt, finishedAt, reason }) =>
                activities.Crashed.make({ startedAt, finishedAt, reason }),
            }),
      watch: view.watch,
    }),
  );
