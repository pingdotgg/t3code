// @effect-diagnostics nodeBuiltinImport:off - the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  SecretProviderId,
  ThreadId,
  UsageDay,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scheduler from "effect/Scheduler";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as UsageService from "./UsageService.ts";
import * as MuseSdk from "../../../../packages/provider-muse/src/server/sdk.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";

vi.mock("node:fs/promises", { spy: true });
vi.mock("../../../../packages/provider-muse/src/server/sdk.ts", async (importOriginal) => {
  const original = await importOriginal<typeof MuseSdk>();
  return {
    ...original,
    createMuseSdkHostEffect: vi.fn(() =>
      Effect.fail(
        new original.MuseSdkError({
          operation: "start",
          cause: new Error("Muse is not installed in this test"),
        }),
      ),
    ),
  };
});

const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeUnknownJsonString = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

function claudeLine(
  id: number,
  outputTokens: number,
  model = "claude-fable-5",
  sessionId = "session-1",
): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: `req_${id}`,
    sessionId,
    message: {
      id: `msg_${id}`,
      model,
      usage: { input_tokens: 10, output_tokens: outputTokens },
    },
  })}\n`;
}

/** One content-block line of message `msg_1`; Claude Code writes several per message. */
function claudeCopy(usage: Readonly<Record<string, number>>): string {
  return `${JSON.stringify({
    type: "assistant",
    timestamp: "2026-08-01T10:00:00Z",
    requestId: "req_1",
    sessionId: "session-1",
    message: { id: "msg_1", model: "claude-fable-5", usage },
  })}\n`;
}

// A subagent message: its stream-start copy, then its final copy.
const PARTIAL_USAGE = {
  input_tokens: 2,
  cache_creation_input_tokens: 1097,
  cache_read_input_tokens: 67934,
  output_tokens: 3,
};
const COMPLETE_USAGE = { ...PARTIAL_USAGE, output_tokens: 264 };
const COPY_RATES = {
  "claude-fable-5": {
    input_cost_per_token: 1e-5,
    output_cost_per_token: 5e-5,
    cache_read_input_token_cost: 1e-6,
    cache_creation_input_token_cost: 1.25e-5,
  },
};
const COMPLETE_COST_USD = 2 * 1e-5 + 67934 * 1e-6 + 1097 * 1.25e-5 + 264 * 5e-5;
const COMPLETE_TOTALS = {
  uncachedInputTokens: 2,
  cachedInputTokens: 67934,
  cacheCreationTokens: 1097,
  outputTokens: 264,
  reasoningTokens: 0,
};

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => NodeFSP.rm(home, { recursive: true, force: true })),
  );
  const transcriptDir = NodePath.join(home, "claude", "projects", "proj");
  yield* Effect.promise(() => NodeFSP.mkdir(transcriptDir, { recursive: true }));
  return {
    home,
    transcript: NodePath.join(transcriptDir, "session.jsonl"),
    settings: {
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: NodePath.join(home, "claude") },
        },
        [ProviderInstanceId.make("codex")]: {
          driver: ProviderDriverKind.make("codex"),
          config: { homePath: NodePath.join(home, "codex") },
        },
      },
    },
  };
});

// One Antigravity step with 100 input and 7 output tokens on 2026-08-01T10:00Z.
const writeAntigravityStep = async (conversations: string) => {
  await NodeFSP.mkdir(conversations, { recursive: true });
  const db = new NodeSqlite.DatabaseSync(NodePath.join(conversations, "profile.db"));
  try {
    db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
    const metadata = new Uint8Array([
      0x4a,
      4,
      0x10,
      100,
      0x18,
      7,
      ...Buffer.from("420608a087b7d306", "hex"),
    ]);
    db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
  } finally {
    db.close();
  }
};

const layerCursorUsageAccounts = <E, R>(
  reader: Layer.Layer<CursorAccountReader.CursorAccountReader, E, R>,
) => Layer.fresh(CursorUsageAccounts.layer).pipe(Layer.provide(reader));

const makeWithCursor = (read: CursorAccountReader.CursorAccountReader["Service"]["read"]) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      layerCursorUsageAccounts(Layer.succeed(CursorAccountReader.CursorAccountReader, { read })),
    );
    const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
    const service = yield* UsageService.make.pipe(Effect.provideContext(context));
    return {
      ...service,
      awaitPersisted: Effect.andThen(service.awaitPersisted, accounts.awaitPersisted),
    };
  });

// Usage reads only enabled instances the user allowed; most cases test reading, so they grant both.
const grantUsageAccess = (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
): Parameters<typeof ServerSettings.layerTest>[0] =>
  settings?.providerInstances === undefined
    ? settings
    : {
        ...settings,
        providerInstances: Object.fromEntries(
          Object.entries(settings.providerInstances).map(([id, instance]) => [
            id,
            { enabled: true, usageAccess: "allowed", ...instance },
          ]),
        ),
      };

// Usage never reads an unconfigured default instance, so cases that read one add it explicitly.
const withDefaultInstances = <S extends { readonly providerInstances: object }>(
  settings: S,
  ...drivers: ReadonlyArray<string>
): S => ({
  ...settings,
  providerInstances: {
    ...Object.fromEntries(
      drivers.map((driver) => [
        ProviderInstanceId.make(driver),
        { driver: ProviderDriverKind.make(driver) },
      ]),
    ),
    ...settings.providerInstances,
  },
});

const layerService = (input: {
  readonly prefix: string;
  readonly home: string;
  readonly settings: Parameters<typeof ServerSettings.layerTest>[0];
  readonly onRatesFetch?: (request: HttpClientRequest.HttpClientRequest) => void;
  readonly ratesDocument?: unknown;
  readonly ratesStatus?: () => number;
  readonly ratesResponse?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response, HttpClientError.HttpClientError>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly hostname?: string;
  readonly secretStore?: Partial<ServerSecretStore.ServerSecretStore["Service"]>;
  readonly projectionStore?: Partial<ProjectionStore.ProjectionStoreV2["Service"]>;
}) =>
  layerCursorUsageAccounts(CursorAccountReader.layer).pipe(
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(MuseUsageHome.layer),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(Layer.mock(BackgroundPolicy.BackgroundPolicy)({})),
    Layer.provideMerge(Layer.mock(ProjectionStore.ProjectionStoreV2)({ ...input.projectionStore })),
    Layer.provideMerge(
      Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: () => Effect.succeedNone,
        ...input.secretStore,
      }),
    ),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, input.platform ?? "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, input.hostname ?? "usage-test-host")),
    Layer.provideMerge(Layer.succeed(HostProcess.HomeDirectory, input.home)),
    Layer.provideMerge(ServerSettings.layerTest(grantUsageAccess(input.settings))),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            input.onRatesFetch?.(request);
            const response = input.ratesResponse
              ? input.ratesResponse(request)
              : Effect.succeed(
                  Response.json(input.ratesDocument ?? {}, {
                    status: input.ratesStatus?.() ?? 200,
                  }),
                );
            return response.pipe(
              Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
            );
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.succeed(HostProcess.Environment, {
        HOME: input.home,
        GROK_HOME: NodePath.join(input.home, "grok"),
        PI_CODING_AGENT_DIR: NodePath.join(input.home, "pi"),
        OPENCODE_DATA_DIR: NodePath.join(input.home, "opencode"),
        ANTIGRAVITY_DATA_DIR: NodePath.join(input.home, "antigravity"),
        XDG_CONFIG_HOME: NodePath.join(input.home, "config"),
        APPDATA: NodePath.join(input.home, "config"),
        ...input.environment,
      }),
    ),
  );

const BEFORE_NARROW_WINDOW = Date.parse("2026-08-01T10:00:00Z") / 1000;

const replaceFile = (path: string, content: string) =>
  Effect.promise(async () => {
    await NodeFSP.writeFile(path + ".next", content);
    await NodeFSP.rename(path + ".next", path);
  });

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

const CURSOR_NOW = Date.parse("2026-08-02T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

function makeFakeCursor() {
  const state = {
    accountKey: "account-a",
    events: [] as {
      readonly timestampMs: number;
      readonly outputTokens: number;
      readonly sessionId?: string;
    }[],
    error: null as string | null,
    gate: undefined as Deferred.Deferred<void> | undefined,
    started: undefined as Deferred.Deferred<void> | undefined,
    calls: [] as { readonly sinceMs: number; readonly untilMs: number }[],
    credentials: [] as unknown[],
  };
  const read = (credential: unknown, sinceMs: number, untilMs: number) =>
    Effect.gen(function* () {
      state.calls.push({ sinceMs, untilMs });
      if (state.started !== undefined) yield* Deferred.succeed(state.started, undefined);
      state.credentials.push(credential);
      if (state.gate !== undefined) yield* Deferred.await(state.gate);
      const { accountKey, error } = state;
      if (error !== null) return { accountKey, records: [], missing: false, error };
      const occurrences = new Map<string, number>();
      const records = state.events
        .filter(({ timestampMs }) => timestampMs >= sinceMs && timestampMs <= untilMs)
        .map(({ timestampMs, outputTokens, sessionId = "conversation-1" }): UsageRecord => {
          const key = `${timestampMs}:${outputTokens}`;
          const occurrence = occurrences.get(key) ?? 0;
          occurrences.set(key, occurrence + 1);
          return {
            provider: "cursor",
            timestampMs,
            model: "claude-fable-5",
            sessionId,
            totals: {
              uncachedInputTokens: 0,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: `cursor-account:${accountKey}:${key}:${occurrence}`,
          };
        });
      return { accountKey, records, missing: false, error: null };
    });
  return { state, read };
}

function cursorSource(summary: { readonly sources: readonly UsageSource[] }) {
  return summary.sources.find((source) => source.fingerprint.provider === "cursor");
}

const seedCodexHistory = (input: {
  id: string;
  nativeTurnId?: string;
  sessionId?: string;
  model?: string;
  options?: readonly { id: string; value: string | boolean }[];
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { id } = input;
    const selection = {
      instanceId: "codex",
      model: input.model ?? "gpt-6-astra",
      options: input.options ?? [{ id: "serviceTier", value: "priority" }],
    };
    const run = {
      id: `run-${id}`,
      activeAttemptId: `attempt-${id}`,
      status: "running",
      modelSelection: selection,
    };
    yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
      attempt_id: run.activeAttemptId,
      thread_id: `thread-${id}`,
      run_id: run.id,
      attempt_ordinal: 1,
      root_node_id: `node-${id}`,
      provider: "codex",
      provider_thread_id: `provider-thread-${id}`,
      provider_turn_id: `turn-${id}`,
      status: "completed",
      payload_json: encodeUnknownJsonString({ nativeThreadId: input.sessionId ?? "session" }),
    })}`;
    yield* sql`INSERT INTO orchestration_v2_projection_provider_turns ${sql.insert({
      provider_turn_id: `turn-${id}`,
      thread_id: `thread-${id}`,
      provider_thread_id: `provider-thread-${id}`,
      node_id: `node-${id}`,
      run_attempt_id: run.activeAttemptId,
      ordinal: 1,
      status: "completed",
      payload_json: encodeUnknownJsonString({
        nativeTurnRef: { driver: "codex", nativeId: input.nativeTurnId ?? id, strength: "strong" },
      }),
    })}`;
    const changedSelection = {
      ...selection,
      options: [{ id: "serviceTier", value: "ultrafast" }],
    };
    // These selections disagree so reading the current projection or the wrong event is visible.
    yield* sql`INSERT INTO orchestration_v2_projection_runs ${sql.insert({
      run_id: run.id,
      thread_id: `thread-${id}`,
      ordinal: 1,
      provider: "codex",
      provider_thread_id: `provider-thread-${id}`,
      status: "completed",
      requested_at: "2026-08-01T10:00:00Z",
      payload_json: encodeUnknownJsonString({
        ...run,
        status: "completed",
        modelSelection: { ...selection, options: [] },
      }),
    })}`;
    for (const [index, payload] of [
      { ...run, activeAttemptId: "earlier-attempt", modelSelection: changedSelection },
      { ...run, status: "queued", modelSelection: changedSelection },
      run,
      { ...run, modelSelection: changedSelection },
    ].entries()) {
      yield* sql`INSERT INTO orchestration_events ${sql.insert({
        event_id: `event-${id}-${index}`,
        aggregate_kind: "thread",
        stream_id: `thread-${id}`,
        stream_version: index + 1,
        event_type: "run.updated",
        occurred_at: "2026-08-01T10:00:00Z",
        actor_kind: "system",
        metadata_json: "{}",
        application_event_version: 2,
        payload_json: encodeUnknownJsonString(payload),
      })}`;
    }
  });

describe("Codex usage history", () => {
  const historyLayer = CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
  const request = (nativeTurnId: string) => ({
    sessionId: "session",
    nativeTurnId,
    model: "gpt-6-astra",
  });

  it.effect("resolves a batch from each attempt's first running selection", () =>
    Effect.gen(function* () {
      yield* seedCodexHistory({ id: "fast" });
      yield* seedCodexHistory({
        id: "ultrafast",
        options: [{ id: "serviceTier", value: "ultrafast" }],
      });
      yield* seedCodexHistory({ id: "legacy-option", options: [{ id: "fastMode", value: true }] });
      yield* seedCodexHistory({ id: "standard", options: [] });
      const requests = ["fast", "ultrafast", "legacy-option", "standard", "fast"].map(request);
      const history = yield* CodexUsageHistory.CodexUsageHistory;
      const resolved = yield* history.resolve(requests);
      assert.strictEqual(resolved.size, requests.length);
      assert.deepStrictEqual(
        requests.map((item) => resolved.get(item)),
        ["fast", "ultrafast", "fast", "standard", "fast"],
      );
    }).pipe(Effect.provide(historyLayer)),
  );
});

describe("UsageService", () => {
  it.effect("counts archived Codex rollouts and deduplicates copies of moved rollouts", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const codexHome = NodePath.join(home, "codex");
      const codexAlias = NodePath.join(home, "codex-home-alias");
      const sessions = NodePath.join(codexHome, "sessions");
      const archivedSessions = NodePath.join(codexHome, "archived_sessions");
      const codexInstanceId = ProviderInstanceId.make("codex");
      const aliasedSettings = {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [codexInstanceId]: {
            ...settings.providerInstances[codexInstanceId],
            config: { homePath: codexAlias },
          },
        },
      };
      const rollout = (id: string, outputTokens: number) =>
        [
          { type: "session_meta", payload: { id } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          {
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 10, output_tokens: outputTokens } },
            },
          },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") + "\n";
      const movedRollout = rollout("moved-session", 13);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.mkdir(archivedSessions, { recursive: true });
        await NodeFSP.symlink(codexHome, codexAlias, "junction");
        await NodeFSP.writeFile(
          NodePath.join(sessions, "rollout-019fbbc1-b12c-7360-a685-28c181f0025f.jsonl"),
          movedRollout,
        );
        await NodeFSP.writeFile(
          NodePath.join(archivedSessions, "rollout-019fbbc1-b12c-7360-a685-28c181f0025f.jsonl"),
          movedRollout,
        );
        await NodeFSP.writeFile(
          NodePath.join(archivedSessions, "rollout-019fbbc1-b12c-7360-a685-28c181f00260.jsonl"),
          rollout("archived-session", 23),
        );
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-codex-archived-rollouts",
            home,
            settings: aliasedSettings,
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(summary), 36);
      const codexSources = summary.sources.filter(
        (source) => source.fingerprint.provider === "codex",
      );
      const resolvedSessions = yield* Effect.promise(() => NodeFSP.realpath(sessions));
      assert.strictEqual(codexSources.length, 1);
      assert.strictEqual(codexSources[0]?.fingerprint.resolvedHomePath, resolvedSessions);
      assert.strictEqual(codexSources[0]?.distinctSessions, 2);
      assert.ok(
        summary.buckets
          .filter((bucket) => bucket.provider === "codex")
          .every((bucket) => bucket.sourcePath === resolvedSessions),
      );
      yield* Effect.promise(() => NodeFSP.rm(codexAlias));
      const afterAliasRemoval = yield* service.readSummary(WINDOW);
      assert.strictEqual(totalOutputTokens(afterAliasRemoval), 36);
      assert.deepStrictEqual(
        afterAliasRemoval.sources
          .filter((source) => source.fingerprint.provider === "codex")
          .map((source) => source.fingerprint.resolvedHomePath),
        [resolvedSessions],
      );
      assert.ok(
        afterAliasRemoval.buckets
          .filter((bucket) => bucket.provider === "codex")
          .every((bucket) => bucket.sourcePath === resolvedSessions),
      );
    }),
  );

  it.effect.each(["missing", "ok", "partial"] as const)(
    "reports %s for a Codex archive when the active sessions directory is absent",
    (status) =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const archive = NodePath.join(home, "codex", "archived_sessions");
        if (status !== "missing") {
          yield* Effect.promise(() => NodeFSP.mkdir(archive, { recursive: true }));
        }
        if (status === "partial") {
          const canonical = yield* Effect.promise(() => NodeFSP.realpath(archive));
          const { readdir: original } = yield* Effect.promise(() =>
            vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
          );
          const readdir = vi.mocked(NodeFSP.readdir);
          readdir.mockImplementation(async (...args) => {
            if (args[0] === canonical) {
              throw Object.assign(new Error("cannot read the archive"), { code: "EACCES" });
            }
            return original(...args);
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => readdir.mockImplementation(original)));
        }
        const service = yield* UsageService.make.pipe(
          Effect.provide(layerService({ prefix: "usage-codex-archive-status", home, settings })),
        );
        const summary = yield* service.readSummary(WINDOW);
        const codex = summary.sources.find((source) => source.fingerprint.provider === "codex");
        assert.strictEqual(codex?.status, status);
        if (status === "partial") assert.match(codex?.message ?? "", /could not be read/);
      }).pipe(Effect.scoped),
  );

  it.effect("counts compressed Codex rollouts across refresh, rewrites, and cache restarts", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      const compressedPath = NodePath.join(sessions, "compressed.jsonl.zst");
      const usage = (output_tokens: number, timestamp = "2026-08-01T10:00:00Z") =>
        encodeUnknownJsonString({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 10, output_tokens } },
          },
        }) + "\n";
      const rollout = (id: string, output: number) =>
        [
          { type: "session_meta", payload: { id } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") +
        "\n" +
        usage(output);
      const compressed = rollout("compressed-session", 23);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(sessions, "plain.jsonl"),
          rollout("plain-session", 17),
        );
        await NodeFSP.writeFile(compressedPath, NodeZlib.zstdCompressSync(compressed));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 40);
        assert.strictEqual(
          first.sources.find((source) => source.fingerprint.provider === "codex")?.distinctSessions,
          2,
        );
        assert.deepStrictEqual((yield* service.readSummary(WINDOW)).buckets, first.buckets);
        yield* service.awaitPersisted;
        // The same rollout may remain in a plain file while compression finishes.
        yield* Effect.promise(() =>
          NodeFSP.writeFile(NodePath.join(sessions, "copy.jsonl"), compressed),
        );
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 40);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            compressedPath,
            NodeZlib.zstdCompressSync(compressed + usage(31, "2026-08-01T10:00:05Z")),
          ),
        );
        const rewritten = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(rewritten), 71);
        assert.deepStrictEqual((yield* service.readSummary(WINDOW)).buckets, rewritten.buckets);
        yield* service.awaitPersisted;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const originalPath = (yield* Effect.promise(() => NodeFSP.realpath(compressedPath))).slice(
          0,
          -4,
        );
        yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(await NodeFSP.readFile(cachePath, "utf8")) as {
            files: Record<
              string,
              { cs: Record<string, unknown>; r: unknown[]; t: unknown[]; mr: number }
            >;
          };
          const archived = document.files[await NodeFSP.realpath(compressedPath)];
          assert.ok(archived);
          document.files[originalPath] = {
            ...archived,
            r: [],
            t: [],
            mr: 1,
            cs: { ...archived.cs, malformedRecords: 1 },
          };
          await NodeFSP.writeFile(cachePath, encodeUnknownJsonString(document));
        });
        const restarted = yield* UsageService.make;
        const restored = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, rewritten.buckets);
        assert.strictEqual(
          restored.sources.find((source) => source.fingerprint.provider === "codex")
            ?.malformedRecords,
          0,
        );
        yield* restarted.awaitPersisted;
        yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(await NodeFSP.readFile(cachePath, "utf8")) as {
            files: Record<string, unknown>;
          };
          assert.strictEqual(document.files[originalPath], undefined);
          await NodeFSP.rm(compressedPath);
        });
        const removed = yield* UsageService.make;
        const retained = yield* removed.readSummary(WINDOW);
        assert.deepStrictEqual(retained.buckets, rewritten.buckets);
        assert.strictEqual(
          retained.sources.find((source) => source.fingerprint.provider === "codex")
            ?.malformedRecords,
          0,
        );
        yield* removed.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-compressed-codex", home, settings })),
      );
    }),
  );

  it.effect(
    "repairs initial Codex prices after unchanged-file retries, persists evidence and corrections, and honors later native tiers",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const fastPath = NodePath.join(sessions, "fast.jsonl");
        const ultraPath = NodePath.join(sessions, "ultra.jsonl");
        const meta = (id: string) => ({
          type: "session_meta",
          payload: { id, model_provider: "openai" },
        });
        const context = (turn_id?: string) => ({
          type: "turn_context",
          payload: { model: "gpt-6-astra", turn_id },
        });
        const usage = (output_tokens: number) => ({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:00Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 0, output_tokens } },
          },
        });
        const tier = (service_tier?: string) => ({
          type: "event_msg",
          payload: { type: "thread_settings_applied", thread_settings: { service_tier } },
        });
        const lines = (records: readonly unknown[]) =>
          records.map((record) => encodeUnknownJsonString(record)).join("\n") + "\n";
        const verify = (summary: UsageSummary, output: number, cost: number) => {
          assert.strictEqual(totalOutputTokens(summary), output);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            cost,
          );
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(
            fastPath,
            lines([meta("fast-session"), context("fast-turn"), usage(1)]) +
              encodeUnknownJsonString(usage(2)),
          );
          await NodeFSP.writeFile(
            ultraPath,
            lines([meta("ultra-session"), context("ultra-turn"), usage(4)]),
          );
        });
        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          verify(yield* first.readSummary(WINDOW), 7, 7);
          yield* first.awaitPersisted;
          const pending = yield* UsageService.make;
          verify(yield* pending.readSummary(WINDOW), 7, 7);
          yield* seedCodexHistory({ id: "fast-turn", sessionId: "fast-session" });
          yield* seedCodexHistory({
            id: "ultra-turn",
            sessionId: "ultra-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
          verify(yield* pending.readSummary(WINDOW), 7, 7);
          yield* pending.awaitPersisted;
          const retry = yield* UsageService.make;
          verify(yield* retry.readSummary(WINDOW), 7, 7);
          yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
          // History repair must touch both the committed record and tentative tail.
          verify(yield* retry.readSummary(WINDOW), 7, 30);
          yield* retry.awaitPersisted;
          yield* sql`ALTER TABLE orchestration_events RENAME TO resolved_events`;
          verify(yield* retry.readSummary(WINDOW), 7, 30);
          const resolved = yield* UsageService.make;
          verify(yield* resolved.readSummary(WINDOW), 7, 30);
          yield* sql`ALTER TABLE resolved_events RENAME TO orchestration_events`;

          // Completing the tail reparses it; neither an absent turn ID nor a new
          // turn with no retained attempt may inherit the inferred Fast speed.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              "\n" + lines([context(), usage(3), context("unretained-turn"), usage(4)]),
            ),
          );
          verify(yield* resolved.readSummary(WINDOW), 14, 37);
          yield* seedCodexHistory({
            id: "native-turn",
            sessionId: "fast-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* seedCodexHistory({ id: "later-native-turn", sessionId: "fast-session" });
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              lines([
                context("native-turn"),
                tier(),
                usage(5),
                context("later-native-turn"),
                usage(6),
                tier("priority"),
              ]) + encodeUnknownJsonString(usage(7)),
            ),
          );
          verify(yield* resolved.readSummary(WINDOW), 32, 62);
          yield* resolved.awaitPersisted;
          const native = yield* UsageService.make;
          verify(yield* native.readSummary(WINDOW), 32, 62);
          yield* seedCodexHistory({
            id: "after-restart-native",
            sessionId: "fast-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              fastPath,
              "\n" +
                lines([context("after-restart-native"), usage(8), tier("ultrafast"), usage(9)]),
            ),
          );
          verify(yield* native.readSummary(WINDOW), 49, 132);
          yield* native.awaitPersisted;
          yield* Effect.promise(async () => {
            await NodeFSP.rm(fastPath);
            await NodeFSP.rm(ultraPath);
          });
          yield* sql`DELETE FROM orchestration_events`;
          const deleted = yield* UsageService.make;
          verify(yield* deleted.readSummary(WINDOW), 49, 132);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-initial-tier",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "reads Pi per-model usage and auxiliary costs once across forks and repeated entries",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const dir = NodePath.join(home, "pi", "sessions", "project");
        const usage = {
          input: 10,
          output: 5,
          cacheRead: 20,
          cacheWrite: 3,
          reasoning: 2,
          totalTokens: 38,
          cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4, total: 1 },
        };
        const parent = {
          type: "message",
          id: "a123abcd",
          parentId: null,
          timestamp: "2026-08-01T10:00:00Z",
          message: {
            role: "assistant",
            provider: "anthropic",
            model: "requested-model",
            responseModel: "actual-model",
            usage,
          },
        };
        const auxiliary = [
          {
            type: "message",
            id: "tool",
            message: { role: "toolResult", toolName: "classify", usage },
          },
          {
            type: "message",
            id: "image",
            message: {
              role: "toolResult",
              toolName: "image",
              usage: { ...usage, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          },
          { type: "compaction", id: "compact", usage },
          { type: "branch_summary", id: "summary", usage },
        ].map((entry) => ({ ...entry, timestamp: "2026-08-01T11:00:00Z" }));
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "parent.jsonl"),
            [
              { type: "session", id: "parent" },
              parent,
              ...auxiliary,
              {
                type: "usage",
                id: "warm",
                timestamp: "2026-08-01T12:00:00Z",
                kind: "cache_warm",
                provider: "openai",
                model: "actual-model",
                usage: { ...usage, cost: { ...usage.cost, total: 0 } },
              },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(dir, "fork.jsonl"),
            [
              { type: "session", id: "fork", parentSession: NodePath.join(dir, "parent.jsonl") },
              { ...parent, parentId: "relinked" },
              parent,
              ...auxiliary,
              {
                ...parent,
                timestamp: "2026-08-01T13:00:00Z",
                message: { ...parent.message, provider: "openai", responseModel: "another-model" },
              },
              { type: "get_session_stats", usage: { ...usage, cost: { total: 1000 } } },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          const pi = first.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(
            pi.reduce((total, bucket) => total + bucket.costUsd, 0),
            44,
          );
          assert.strictEqual(
            pi.reduce((total, bucket) => total + totalTokens(bucket.totals), 0),
            228,
          );
          assert.deepStrictEqual(pi.map((bucket) => bucket.model).sort(), [
            "Tools/summaries",
            "anthropic/actual-model",
            "openai/actual-model",
            "openai/another-model",
          ]);
          const assistant = pi.find((bucket) => bucket.model === "anthropic/actual-model");
          assert.deepStrictEqual(assistant?.totals, {
            uncachedInputTokens: 10,
            outputTokens: 5,
            cachedInputTokens: 20,
            cacheCreationTokens: 3,
            reasoningTokens: 2,
          });
          assert.strictEqual(assistant?.costSource, "providerReported");
          assert.approximately(assistant?.categoryCostUsd?.input ?? NaN, 10 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.cacheRead ?? NaN, 2 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.cacheWrite ?? NaN, 6 / 38, 1e-6);
          assert.approximately(assistant?.categoryCostUsd?.output ?? NaN, 20 / 38, 1e-6);
          assert.strictEqual(assistant?.cacheSavingsUsd, 18);
          const warm = pi.find((bucket) => bucket.model === "openai/actual-model");
          assert.strictEqual(warm?.costSource, "modelPriced");
          assert.strictEqual(warm?.costUsd, 38);
          assert.deepStrictEqual(warm?.categoryCostUsd, {
            input: 10,
            cacheRead: 2,
            cacheWrite: 6,
            output: 20,
          });
          assert.strictEqual(warm?.cacheSavingsUsd, 18);
          assert.strictEqual(
            first.sources.filter((source) => source.fingerprint.provider === "pi").length,
            1,
          );
          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              NodePath.join(dir, "fork.jsonl"),
              encodeUnknownJsonString({
                ...parent,
                id: "new",
                timestamp: "2026-08-01T14:00:00Z",
                message: { ...parent.message, responseModel: "latest-model" },
              }) + "\n",
            ),
          );
          const grown = yield* service.readSummary(WINDOW);
          assert.strictEqual(
            grown.buckets
              .filter((bucket) => bucket.provider === "pi")
              .reduce((total, bucket) => total + bucket.costUsd, 0),
            45,
          );
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, grown.buckets);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-pi-fork",
              home,
              ratesDocument: {
                "actual-model": {
                  input_cost_per_token: 1,
                  output_cost_per_token: 4,
                  cache_read_input_token_cost: 0.1,
                  cache_creation_input_token_cost: 2,
                },
              },
              settings: {
                ...settings,
                providerInstances: {
                  ...withDefaultInstances(settings, "pi").providerInstances,
                  [ProviderInstanceId.make("pi-extra")]: {
                    driver: ProviderDriverKind.make("pi"),
                    environment: [
                      {
                        name: "PI_CODING_AGENT_DIR",
                        value: NodePath.join(home, "pi"),
                        sensitive: false,
                      },
                    ],
                  },
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "reads Muse inference history once, persists appended usage, and reprices unknown models",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const museHome = NodePath.join(home, "configured-data", "muse");
        const dir = NodePath.join(museHome, "sessions", "2026", "08", "01", "parent");
        const child = NodePath.join(dir, "subagent", "child");
        const entry = (
          id: string,
          sessionId = "parent",
          timestamp = "2026-08-01T00:00:00Z",
          model = "muse-unknown",
        ) => ({
          schema_version: 1,
          record_type: "event",
          payload_type: "runtime.session",
          payload_schema_version: 1,
          id,
          recorded_at: Date.parse(timestamp) * 1000 + 999,
          stream: { kind: "session", id: sessionId },
          payload: {
            source_run_record_id: id,
            event: {
              kind: "model_completed",
              model,
              usage: {
                input_tokens: 100,
                cached_tokens: 60,
                cache_read_tokens: 60,
                cache_write_tokens: 10,
                output_tokens: 20,
                reasoning_tokens: 8,
              },
            },
          },
        });
        const parent = entry("inference-1");
        const review = {
          ...entry("review", "child"),
          payload_schema_version: 3,
          payload: {
            event: {
              ...parent.payload.event,
              kind: "automated_review_completed",
              model: { model_id: "priced-model" },
              usage: {
                input_tokens: 100,
                cached_input_tokens: 60,
                output_tokens: 20,
                reasoning_tokens: 8,
              },
            },
          },
        };
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(child, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "session.jsonl"),
            [
              parent,
              parent,
              {
                ...parent,
                payload: { event: { ...parent.payload.event, kind: "workflow_completed" } },
              },
              { ...parent, payload_type: "goal_usage_attribution" },
              entry("before", "parent", "2026-07-31T23:59:59.999Z"),
              entry("after", "parent", "2026-08-02T00:00:00Z"),
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n{broken}\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(child, "session.jsonl"),
            [
              { ...parent, id: "copied-envelope", stream: { kind: "session", id: "child" } },
              entry("child-inference", "child"),
              review,
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
          await NodeFSP.writeFile(
            NodePath.join(child, "telemetry.jsonl"),
            encodeUnknownJsonString(entry("not-a-session")) + "\n",
          );
        });
        using _create = vi.spyOn(MuseSdk, "createMuseSdkHostEffect").mockImplementation((options) =>
          Effect.succeed({
            initializeResult: {
              grantedCapabilities: [],
              museHome: NodePath.join(options.environment?.XDG_DATA_HOME ?? home, "muse"),
            },
            close: async () => {},
          } as unknown as MuseSdk.MuseSdkHost),
        );
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const window = {
            timeZone: "UTC",
            sinceDay: UsageDay.make("2026-08-01"),
            untilDay: UsageDay.make("2026-08-01"),
          };
          const muse = (summary: UsageSummary) =>
            summary.buckets.filter((bucket) => bucket.provider === "muse");
          const first = yield* service.readSummary({ ...window, awaitRefresh: true });
          const buckets = muse(first);
          assert.strictEqual(
            buckets.reduce((sum, b) => sum + b.records, 0),
            3,
          );
          assert.strictEqual(
            buckets.reduce((sum, b) => sum + totalTokens(b.totals), 0),
            360,
          );
          const unknown = buckets.find((b) => b.model === "muse-unknown");
          assert.strictEqual(unknown?.costSource, "unpriced");
          assert.strictEqual(unknown?.unpricedRecords, 2);
          assert.deepStrictEqual(unknown?.totals, {
            uncachedInputTokens: 60,
            cachedInputTokens: 120,
            cacheCreationTokens: 20,
            outputTokens: 40,
            reasoningTokens: 16,
          });
          const priced = buckets.find((b) => b.model === "priced-model");
          assert.strictEqual(priced?.costSource, "modelPriced");
          assert.closeTo(priced?.costUsd ?? NaN, 0.000172, 1e-12);
          assert.closeTo(priced?.cacheSavingsUsd ?? NaN, 0.000108, 1e-12);
          const sources = first.sources.filter((source) => source.fingerprint.provider === "muse");
          assert.strictEqual(sources.length, 1);
          assert.strictEqual(sources[0]?.scannedFiles, 2);
          assert.strictEqual(sources[0]?.distinctSessions, 2);
          const local = muse(
            yield* service.readSummary({ ...window, timeZone: "America/Los_Angeles" }),
          );
          assert.strictEqual(
            local.reduce((sum, b) => sum + b.records, 0),
            1,
          );
          assert.strictEqual(local[0]?.day, "2026-08-01");
          const hourly = muse(
            yield* service.readSummary({
              ...window,
              resolution: "hour",
              sinceTime: "2026-08-01T00:00:00.000Z",
              untilTime: "2026-08-02T00:00:00.000Z",
            }),
          );
          assert.strictEqual(
            hourly.reduce((sum, b) => sum + b.records, 0),
            3,
          );
          const appended = encodeUnknownJsonString(entry("appended", "child"));
          const file = NodePath.join(child, "session.jsonl");
          yield* Effect.promise(() => NodeFSP.appendFile(file, appended.slice(0, -10)));
          assert.deepStrictEqual(muse(yield* service.readSummary(window)), buckets);
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          yield* Effect.promise(() => NodeFSP.appendFile(file, appended.slice(-10) + "\n"));
          const grown = muse(yield* restarted.readSummary(window));
          assert.strictEqual(
            grown.reduce((sum, b) => sum + b.records, 0),
            4,
          );
          assert.strictEqual(
            grown.reduce((sum, b) => sum + totalTokens(b.totals), 0),
            480,
          );
          const settingsService = yield* ServerSettings.ServerSettingsService;
          yield* settingsService.updateSettings({
            usagePriceOverrides: {
              "muse-unknown": {
                inputCostPerMillionTokens: 2,
                outputCostPerMillionTokens: 4,
                cacheReadCostPerMillionTokens: 0.2,
                cacheWriteCostPerMillionTokens: 1,
              },
            },
          });
          const repriced = muse(yield* restarted.readSummary(window)).find(
            (b) => b.model === "muse-unknown",
          );
          assert.strictEqual(repriced?.unpricedRecords, 0);
          assert.closeTo(repriced?.costUsd ?? NaN, 0.000486, 1e-12);
        }).pipe(
          Effect.scoped,
          Effect.provideService(SpawnExecutableResolution, (command: string) => command),
          Effect.provide(
            layerService({
              prefix: "usage-muse",
              home,
              environment: { XDG_DATA_HOME: NodePath.dirname(museHome) },
              settings: {
                ...settings,
                providerInstances: {
                  ...settings.providerInstances,
                  [ProviderInstanceId.make("muse")]: {
                    driver: ProviderDriverKind.make("muse"),
                  },
                  [ProviderInstanceId.make("muse-alias")]: {
                    driver: ProviderDriverKind.make("muse"),
                  },
                },
              },
              ratesDocument: {
                "priced-model": {
                  input_cost_per_token: 0.000002,
                  output_cost_per_token: 0.000004,
                  cache_read_input_token_cost: 0.0000002,
                  cache_creation_input_token_cost: 0.0000002,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect("returns other providers' usage while Muse home discovery is still pending", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const museStarted = yield* Deferred.make<void>();
      const museReady = yield* Deferred.make<MuseSdk.MuseSdkHost>();
      const museHome = NodePath.join(home, "muse");
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(museHome, "sessions"), { recursive: true }),
      );
      const canonicalMuseSessions = yield* Effect.promise(() =>
        NodeFSP.realpath(NodePath.join(museHome, "sessions")),
      );
      using _create = vi
        .spyOn(MuseSdk, "createMuseSdkHostEffect")
        .mockImplementation(() =>
          Deferred.succeed(museStarted, undefined).pipe(Effect.andThen(Deferred.await(museReady))),
        );
      const museSources = (summary: UsageSummary) =>
        summary.sources
          .filter((source) => source.fingerprint.provider === "muse")
          .map((source) => [source.fingerprint.resolvedHomePath, source.status, source.refreshing]);
      const [pending, refreshed] = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const read = yield* Effect.forkChild(service.readSummary(WINDOW));
        yield* Deferred.await(museStarted);
        const pending = yield* Fiber.join(read);
        const refresh = yield* Effect.forkChild(
          service.readSummary({ ...WINDOW, awaitRefresh: true }),
        );
        yield* Deferred.succeed(museReady, {
          initializeResult: { grantedCapabilities: [], museHome },
          close: async () => {},
        } as unknown as MuseSdk.MuseSdkHost);
        return [pending, yield* Fiber.join(refresh)] as const;
      }).pipe(
        Effect.scoped,
        Effect.provideService(SpawnExecutableResolution, (command: string) => command),
        Effect.provide(
          layerService({
            prefix: "usage-muse-pending",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("muse")]: {
                  driver: ProviderDriverKind.make("muse"),
                },
              },
            },
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(pending), 5);
      assert.deepStrictEqual(museSources(pending), [["muse", "ok", true]]);
      assert.deepStrictEqual(museSources(refreshed), [[canonicalMuseSessions, "ok", undefined]]);
    }),
  );

  it.effect.each([
    { label: "default", retention: undefined, cutoff: CURSOR_NOW - 92 * 24 * HOUR_MS },
    { label: "unlimited", retention: "unlimited" as const, cutoff: 0 },
  ])(
    "propagates the $label cutoff and restores the Cursor account cache after a restart",
    ({ retention, cutoff }) =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        const before = makeFakeCursor();
        before.state.events = [
          { timestampMs: CURSOR_NOW - 30 * HOUR_MS, outputTokens: 5 },
          { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 },
        ];
        yield* Effect.gen(function* () {
          const first = yield* makeWithCursor(before.read);
          const original = yield* first.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.deepStrictEqual(before.state.calls, [{ sinceMs: cutoff, untilMs: CURSOR_NOW }]);
          yield* first.awaitPersisted;

          const after = makeFakeCursor();
          after.state.events = before.state.events;
          const restarted = yield* makeWithCursor(after.read);
          const restored = yield* restarted.readSummary(WINDOW);
          assert.isUndefined(cursorSource(restored)?.refreshing);
          assert.deepStrictEqual(restored.buckets, original.buckets);
          assert.deepStrictEqual(cursorSource(restored), cursorSource(original));
          assert.strictEqual(after.state.calls.length, 0);

          yield* TestClock.adjust(Duration.minutes(2));
          const refreshed = yield* restarted.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.deepStrictEqual(refreshed.buckets, original.buckets);
          assert.deepStrictEqual(after.state.calls, [
            { sinceMs: CURSOR_NOW - HOUR_MS, untilMs: CURSOR_NOW + 2 * 60 * 1000 },
          ]);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cursor-restart",
              environment: { CURSOR_API_KEY: "test-key" },
              home,
              settings: {
                ...withDefaultInstances(settings, "cursor"),
                ...(retention === undefined ? {} : { usageHistoryRetentionDays: retention }),
              },
            }),
          ),
        );
      }),
  );

  it.effect("reads the Cursor account of an API key or T3 sign-in instead of a CLI login", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const signIn = new TextEncoder().encode(
        encodeUnknownJsonString({
          version: 1,
          backendUrl: "https://api2.cursor.sh",
          apiKey: "signed-in-key",
          createdAtMs: 0,
        }),
      );
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(home, ".cursor"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(home, ".cursor", "auth.json"),
          '{"accessToken":"stale-cli-token"}',
        );
      });
      for (const [index, testCase] of [
        { environment: { CURSOR_API_KEY: "environment-key" }, stored: Option.none() },
        { environment: {}, stored: Option.some(signIn) },
        { environment: {}, stored: Option.none() },
      ].entries()) {
        const cursor = makeFakeCursor();
        const summary = yield* Effect.gen(function* () {
          const service = yield* makeWithCursor(cursor.read);
          return yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }).pipe(
          Effect.provide(
            layerService({
              prefix: `usage-service-cursor-api-key-${index}`,
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: testCase.environment,
              secretStore: { get: () => Effect.succeed(testCase.stored) },
            }),
          ),
        );
        if (index === 2) {
          assert.deepStrictEqual(cursor.state.credentials, []);
          assert.isUndefined(cursorSource(summary));
          continue;
        }
        assert.deepStrictEqual(cursor.state.credentials, [
          { kind: "apiKey", apiKey: index === 0 ? "environment-key" : "signed-in-key" },
        ]);
        assert.strictEqual(cursorSource(summary)?.status, "ok");
      }
    }),
  );

  it.effect.each([
    {
      label: "other conversations' events",
      foreignId: "conversation-2",
      threadTokens: 7,
      gap: false,
    },
    { label: "events without a conversation", foreignId: " ", threadTokens: 7, gap: true },
    {
      label: "no event of the thread's conversation",
      foreignId: "conversation-2",
      threadTokens: 0,
      gap: true,
    },
  ])(
    "attributes Cursor account usage to a thread exactly, with $label",
    ({ foreignId, threadTokens, gap }) =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        const threadId = ThreadId.make("usage-cursor-thread");
        const cursor = makeFakeCursor();
        cursor.state.events = [
          ...(threadTokens > 0
            ? [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: threadTokens }]
            : []),
          { timestampMs: CURSOR_NOW - 2 * HOUR_MS, outputTokens: 11, sessionId: foreignId },
          // Before the thread existed: never this thread's usage.
          { timestampMs: CURSOR_NOW - 30 * HOUR_MS, outputTokens: 13, sessionId: "" },
        ];
        const getThreadRecords = (() =>
          Effect.succeed({
            thread: { createdAt: DateTime.makeUnsafe(CURSOR_NOW - 4 * HOUR_MS) },
            runs: [],
            providerThreads: [
              {
                providerInstanceId: ProviderInstanceId.make("cursor"),
                appThreadId: threadId,
                nativeThreadRef: { nativeId: "conversation-1" },
              },
            ],
            subagents: [],
            attempts: [],
          })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

        yield* Effect.gen(function* () {
          const service = yield* makeWithCursor(cursor.read);
          const all = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
          const thread = yield* service.readSummary({ ...WINDOW, threadId, awaitRefresh: true });
          assert.strictEqual(totalOutputTokens(all), threadTokens + 24);
          assert.strictEqual(cursorSource(all)?.status, "ok");
          assert.strictEqual(totalOutputTokens(thread), threadTokens);
          assert.strictEqual(cursorSource(thread)?.status, gap ? "partial" : "ok");
          if (gap) assert.match(cursorSource(thread)?.message ?? "", /could not be matched/);
          yield* service.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cursor-thread",
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: { CURSOR_API_KEY: "environment-key" },
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "marks an attempted no-cache Cursor failure as failed while preserving priced totals, provisional, missing, and cached failure behavior",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, claudeLine(1, 5, "claude-fable-5", "claude-session-1")),
        );
        const threadId = ThreadId.make("usage-cursor-failed-thread");
        const getThreadRecords = (() =>
          Effect.succeed({
            thread: { createdAt: DateTime.makeUnsafe(Date.parse("2026-08-01T09:00:00Z")) },
            runs: [],
            providerThreads: [
              {
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                appThreadId: threadId,
                nativeThreadRef: { nativeId: "claude-session-1" },
              },
              {
                providerInstanceId: ProviderInstanceId.make("cursor"),
                appThreadId: threadId,
                nativeThreadRef: { nativeId: "conversation-1" },
              },
            ],
            subagents: [],
            attempts: [],
          })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

        const cursor = makeFakeCursor();
        cursor.state.error = "Cursor API unavailable";
        cursor.state.gate = yield* Deferred.make<void>();
        cursor.state.started = yield* Deferred.make<void>();

        yield* Effect.gen(function* () {
          const service = yield* makeWithCursor(cursor.read);
          const pendingFiber = yield* Effect.forkChild(
            service.readSummary({ ...WINDOW, threadId, provisional: true }),
          );
          yield* Deferred.await(cursor.state.started!);
          const pending = yield* Fiber.join(pendingFiber);
          assert.isTrue(cursorSource(pending)?.refreshing);
          assert.strictEqual(cursorSource(pending)?.status, "ok");

          yield* Deferred.succeed(cursor.state.gate!, undefined);
          cursor.state.gate = undefined;
          cursor.state.started = undefined;

          const all = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
          const thread = yield* service.readSummary({ ...WINDOW, threadId, awaitRefresh: true });
          assert.strictEqual(cursorSource(all)?.status, "failed");
          assert.match(cursorSource(all)?.message ?? "", /Cursor API unavailable/);
          assert.strictEqual(cursorSource(thread)?.status, "failed");
          assert.match(cursorSource(thread)?.message ?? "", /Cursor API unavailable/);
          const threadCost = thread.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
          const allCost = all.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
          assert.strictEqual(totalOutputTokens(thread), 5);
          assert.isAbove(threadCost, 0);
          assert.strictEqual(totalOutputTokens(all), 5);
          assert.strictEqual(allCost, threadCost);

          yield* TestClock.adjust(Duration.minutes(2));
          cursor.state.error = null;
          cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
          const recovered = yield* service.readSummary({ ...WINDOW, threadId, awaitRefresh: true });
          assert.strictEqual(cursorSource(recovered)?.status, "ok");
          assert.strictEqual(totalOutputTokens(recovered), 12);

          yield* TestClock.adjust(Duration.minutes(2));
          cursor.state.error = "Cursor API unavailable";
          const cachedFailure = yield* service.readSummary({
            ...WINDOW,
            threadId,
            awaitRefresh: true,
          });
          assert.strictEqual(cursorSource(cachedFailure)?.status, "partial");
          assert.match(cursorSource(cachedFailure)?.message ?? "", /Cursor API unavailable/);
          assert.strictEqual(totalOutputTokens(cachedFailure), 12);
          yield* service.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cursor-failed",
              home,
              settings: withDefaultInstances(settings, "claudeAgent", "cursor"),
              ratesDocument: COPY_RATES,
              platform: "darwin",
              environment: { CURSOR_API_KEY: "environment-key" },
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );

        const missingSummary = yield* Effect.gen(function* () {
          const service = yield* makeWithCursor(() =>
            Effect.succeed({ accountKey: null, records: [], missing: true, error: null }),
          );
          const summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
          yield* service.awaitPersisted;
          return summary;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cursor-missing",
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: { CURSOR_API_KEY: "environment-key" },
            }),
          ),
        );
        assert.isUndefined(cursorSource(missingSummary));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not restore saved Cursor usage after the API key becomes an unresolved secret",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        yield* TestClock.setTime(CURSOR_NOW);
        const prefix = "usage-service-cursor-unresolved-key";
        const cursor = makeFakeCursor();
        cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
        yield* Effect.gen(function* () {
          const first = yield* makeWithCursor(cursor.read);
          const original = yield* first.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.isTrue(original.buckets.some((bucket) => bucket.provider === "cursor"));
          yield* first.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: withDefaultInstances(settings, "cursor"),
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited-key" },
            }),
          ),
        );

        const unresolvedSettings = withDefaultInstances(settings, "cursor");
        const restored = yield* Effect.gen(function* () {
          const restarted = yield* makeWithCursor(makeFakeCursor().read);
          return yield* restarted.readSummary({ ...WINDOW, provisional: true });
        }).pipe(
          Effect.provide(
            layerService({
              prefix,
              home,
              settings: {
                ...unresolvedSettings,
                providerInstances: {
                  ...unresolvedSettings.providerInstances,
                  [ProviderInstanceId.make("cursor")]: {
                    driver: ProviderDriverKind.make("cursor"),
                    environment: [
                      {
                        name: "CURSOR_API_KEY",
                        value: {
                          provider: SecretProviderId.make("personal"),
                          reference: "op://Private/Cursor/credential",
                        },
                        sensitive: true,
                      },
                    ],
                  },
                },
              },
              platform: "darwin",
              environment: { CURSOR_API_KEY: "inherited-key" },
            }),
          ),
        );
        assert.isFalse(restored.buckets.some((bucket) => bucket.provider === "cursor"));
      }),
  );

  it.effect(
    "includes OpenCode history but does not substitute desktop usage for an unavailable Cursor account",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const root = NodePath.join(home, "opencode");
        const message = yield* encodeUnknownJson({
          id: "msg_1",
          sessionID: "session-1",
          role: "assistant",
          modelID: "example-model",
          time: { created: Date.parse("2026-08-01T10:00:00Z") },
          tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 20, write: 3 } },
        });
        const bubble = yield* encodeUnknownJson({
          type: 2,
          createdAt: "2026-08-01T10:00:00Z",
          modelInfo: { modelName: "example-model" },
          tokenCount: { inputTokens: 100, outputTokens: 20 },
        });
        yield* Effect.promise(async () => {
          const directory = NodePath.join(root, "storage", "message", "session-1");
          await NodeFSP.mkdir(directory, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(directory, "msg_1.json"), message);
          const desktop = NodePath.join(home, "config", "Cursor", "User", "globalStorage");
          await NodeFSP.mkdir(desktop, { recursive: true });
          const db = new NodeSqlite.DatabaseSync(NodePath.join(desktop, "state.vscdb"));
          try {
            db.exec("CREATE TABLE cursorDiskKV (key TEXT, value TEXT)");
            db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
              "bubbleId:session:assistant",
              bubble,
            );
          } finally {
            db.close();
          }
        });
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-opencode",
              home,
              settings: withDefaultInstances(settings, "opencode", "cursor"),
            }),
          ),
        );
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(summary.buckets[0]?.provider, "opencode");
        assert.isFalse(summary.buckets.some((bucket) => bucket.provider === "cursor"));
        assert.isFalse(summary.sources.some((source) => source.fingerprint.provider === "cursor"));
        assert.strictEqual(
          summary.buckets[0]?.sourcePath,
          yield* Effect.promise(() => NodeFSP.realpath(root)),
        );
        assert.strictEqual(summary.buckets[0]?.totals.outputTokens, 7);
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "opencode")
            ?.distinctSessions,
          1,
        );
      }),
  );

  it.effect("reads Antigravity history from the default instance's T3-managed profile", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const prefix = "usage-service-antigravity-default-profile-test";
      const stateDir = NodePath.join(home, prefix, "userdata");
      const conversations = NodePath.join(
        stateDir,
        "providers",
        "antigravity",
        // sha256("antigravity"), the default instance's profile key.
        "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
        "antigravity-acp",
        "conversations",
      );
      yield* Effect.promise(() => writeAntigravityStep(conversations));
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* ServerConfig.ServerConfig).stateDir, stateDir);
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        const root = yield* Effect.promise(() => NodeFSP.realpath(conversations));
        assert.include(
          summary.sources
            .filter((source) => source.fingerprint.provider === "antigravity")
            .map((source) => source.fingerprint.resolvedHomePath),
          root,
        );
        assert.strictEqual(
          summary.buckets
            .filter((bucket) => bucket.provider === "antigravity" && bucket.sourcePath === root)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0),
          7,
        );
      }).pipe(
        Effect.provide(
          layerService({ prefix, home, settings: withDefaultInstances(settings, "antigravity") }),
        ),
      );
    }),
  );

  it.effect(
    "does not count a denied Antigravity instance's T3-managed profile beside an allowed one",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const prefix = "usage-service-antigravity-denied-test";
        const conversations = NodePath.join(
          home,
          prefix,
          "userdata",
          "providers",
          "antigravity",
          // sha256("antigravity"), the default instance's profile key.
          "ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32",
          "antigravity-acp",
          "conversations",
        );
        yield* Effect.promise(() => writeAntigravityStep(conversations));
        const denied = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              usageAccess: "denied" as const,
            },
            // Allowed, so the scan runs and has to skip the denied instance's profile.
            [ProviderInstanceId.make("antigravity-work")]: {
              driver: ProviderDriverKind.make("antigravity"),
            },
          },
        };
        yield* Effect.gen(function* () {
          const summary = yield* (yield* UsageService.make).readSummary(WINDOW);
          assert.isFalse(summary.buckets.some((bucket) => bucket.provider === "antigravity"));
          assert.notInclude(
            summary.sources.map((source) => source.fingerprint.resolvedHomePath),
            conversations,
          );
        }).pipe(Effect.provide(layerService({ prefix, home, settings: denied })));
      }),
  );

  it.effect("reads enabled accounts once across shared and aliased homes", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const codexHome = NodePath.join(home, "codex-account");
      const alias = NodePath.join(home, "codex-alias");
      const claudeHome = NodePath.join(home, "claude-account");
      const grokHome = NodePath.join(home, "grok-account");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.mkdir(NodePath.join(claudeHome, "projects"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(claudeHome, "projects", "session.jsonl"),
          claudeLine(2, 7),
        );
        await NodeFSP.mkdir(NodePath.join(codexHome, "sessions"), { recursive: true });
        await NodeFSP.symlink(codexHome, alias, "junction");
        await NodeFSP.writeFile(
          NodePath.join(codexHome, "sessions", "rollout.jsonl"),
          [
            { type: "session_meta", payload: { id: "codex-account-session" } },
            { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
            ...[11, 12, 11].map((outputTokens) => ({
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 10, output_tokens: outputTokens } },
              },
            })),
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
        await NodeFSP.mkdir(NodePath.join(grokHome, "sessions", "session"), { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(grokHome, "sessions", "session", "updates.jsonl"),
          encodeUnknownJsonString({
            timestamp: Date.parse("2026-08-01T10:00:00Z") / 1000,
            method: "_x.ai/session/update",
            params: {
              sessionId: "grok-account-session",
              update: {
                sessionUpdate: "turn_completed",
                prompt_id: "prompt-1",
                usage: { inputTokens: 10, outputTokens: 13 },
              },
            },
          }) + "\n",
        );
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-accounts-test",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("claude-work")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  enabled: false,
                  environment: [{ name: "CLAUDE_CONFIG_DIR", value: claudeHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-work")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { shadowHomePath: NodePath.join(home, "work-shadow") },
                  environment: [{ name: "CODEX_HOME", value: codexHome, sensitive: false }],
                },
                [ProviderInstanceId.make("codex-alias")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: alias },
                },
                [ProviderInstanceId.make("codex-shadow")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHome, shadowHomePath: NodePath.join(home, "shadow") },
                  environment: [
                    {
                      name: "CODEX_HOME",
                      value: NodePath.join(home, "ignored"),
                      sensitive: false,
                    },
                  ],
                },
                [ProviderInstanceId.make("grok-work")]: {
                  driver: ProviderDriverKind.make("grok"),
                  config: { customModels: "not-a-list" },
                  environment: [{ name: "GROK_HOME", value: grokHome, sensitive: false }],
                },
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      // claude-work is disabled, so its 7 tokens are neither read nor offered for access.
      assert.strictEqual(totalOutputTokens(summary), 52);
      assert.isFalse(
        summary.sources.some(
          (source) => source.fingerprint.resolvedHomePath === NodePath.join(claudeHome, "projects"),
        ),
      );
      assert.deepStrictEqual(summary.accessRequests, []);
      yield* Effect.promise(() =>
        NodeFSP.rename(
          NodePath.join(codexHome, "sessions", "rollout.jsonl"),
          NodePath.join(codexHome, "sessions", "moved.jsonl"),
        ),
      );
      const moved = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(moved.buckets, summary.buckets);
      yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(codexHome, "sessions"), { recursive: true }),
      );
      const removed = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(removed.buckets, summary.buckets);

      const sources = summary.sources.filter((source) => source.status === "ok");
      assert.strictEqual(sources.length, 3);
      assert.strictEqual(
        sources.reduce((sum, source) => sum + source.scannedFiles, 0),
        3,
      );
      assert.strictEqual(
        sources.filter((source) => source.fingerprint.provider === "codex").length,
        1,
      );
    }),
  );

  it.effect("asks before reading an enabled instance's history and reads it once allowed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const claude = {
        driver: ProviderDriverKind.make("claudeAgent"),
        config: { homePath: NodePath.join(home, "claude") },
      };
      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const setClaude = (instance: ProviderInstanceConfig) =>
          Effect.flatMap(settingsService.getSettings, (current) =>
            settingsService.updateSettings({
              providerInstances: {
                ...current.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: instance,
              },
            }),
          );
        // layerService grants every initial instance, so the grant is withdrawn here.
        yield* setClaude({ ...claude, enabled: true });
        const service = yield* UsageService.make;
        const asked = yield* service.readSummary(WINDOW);
        assert.isFalse(asked.buckets.some((bucket) => bucket.provider === "claude"));
        assert.isFalse(asked.sources.some((source) => source.fingerprint.provider === "claude"));
        assert.deepStrictEqual(asked.accessRequests, [
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            provider: "claude",
            paths: [NodePath.join(home, "claude", "projects")],
          },
        ]);

        yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
        const allowed = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(allowed), 5);
        assert.deepStrictEqual(allowed.accessRequests, []);

        // Denying stops counting history already scanned, and a denied agent is not asked again.
        yield* setClaude({ ...claude, enabled: true, usageAccess: "denied" });
        const denied = yield* service.readSummary(WINDOW);
        assert.isFalse(denied.buckets.some((bucket) => bucket.provider === "claude"));
        assert.deepStrictEqual(denied.accessRequests, []);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-access-request-test",
            home,
            settings,
          }),
        ),
      );
    }),
  );

  it.effect(
    "uses explicit account settings before environment and default homes, then refreshes them",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const configured = NodePath.join(home, "configured");
        const environmentHome = NodePath.join(home, "environment");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 100));
          for (const [index, root] of [configured, environmentHome].entries()) {
            await NodeFSP.mkdir(NodePath.join(root, "projects"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(root, "projects", "session.jsonl"),
              claudeLine(index + 2, index + 7),
            );
          }
          await NodeFSP.mkdir(NodePath.join(configured, ".claude", "projects"), {
            recursive: true,
          });
          await NodeFSP.writeFile(
            NodePath.join(configured, ".claude", "projects", "wrong.jsonl"),
            claudeLine(4, 1000),
          );
        });
        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 7);
          const configuredProjects = yield* Effect.promise(() =>
            NodeFSP.realpath(NodePath.join(configured, "projects")),
          );
          assert.include(
            first.sources.map((source) => source.fingerprint.resolvedHomePath),
            configuredProjects,
          );
          yield* settingsService.updateSettings({
            providerInstances: {
              ...settings.providerInstances,
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                usageAccess: "allowed",
                config: { homePath: "" },
                environment: [
                  { name: "CLAUDE_CONFIG_DIR", value: environmentHome, sensitive: false },
                ],
              },
            },
          });
          const second = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(second), 8);
          const environmentProjects = yield* Effect.promise(() =>
            NodeFSP.realpath(NodePath.join(environmentHome, "projects")),
          );
          assert.include(
            second.sources.map((source) => source.fingerprint.resolvedHomePath),
            environmentProjects,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-home-refresh-test",
              home,
              environment: { CLAUDE_CONFIG_DIR: NodePath.join(home, "host-ignored") },
              settings: {
                ...settings,
                providerInstances: {
                  ...settings.providerInstances,
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: { homePath: configured },
                    environment: [
                      { name: "CLAUDE_CONFIG_DIR", value: environmentHome, sensitive: false },
                    ],
                  },
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "answers a provisional read from the last scan, then the exact read adds what changed",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const provisional = { ...WINDOW, provisional: true };
        const claude = (summary: UsageSummary) =>
          summary.sources.find((source) => source.fingerprint.provider === "claude");
        yield* Effect.gen(function* () {
          // With nothing persisted, the first answer is a full scan.
          const service = yield* UsageService.make;
          const loop = NodePath.join(NodePath.dirname(transcript), "loop.jsonl");
          yield* Effect.promise(() => NodeFSP.symlink(loop, loop, "junction"));
          assert.strictEqual(claude(yield* service.readSummary(provisional))?.status, "partial");
          yield* Effect.promise(() => NodeFSP.rm(loop));
          // A scan that missed a path covers nothing, so this is a full scan too.
          assert.isUndefined(claude(yield* service.readSummary(provisional))?.refreshing);
          yield* service.awaitPersisted;

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 7)));
          const restarted = yield* UsageService.make;
          const saved = yield* restarted.readSummary(provisional);
          assert.strictEqual(totalOutputTokens(saved), 5);
          assert.isTrue(claude(saved)?.refreshing);
          // A window that starts before the saved scan could only show part of its usage.
          const wider = yield* restarted.readSummary({
            ...provisional,
            sinceDay: UsageDay.make("2026-07-01"),
          });
          assert.strictEqual(totalOutputTokens(wider), 12);
          assert.isUndefined(claude(wider)?.refreshing);
          const refreshed = yield* restarted.readSummary({ ...WINDOW, awaitRefresh: true });
          assert.strictEqual(totalOutputTokens(refreshed), 12);
          assert.isUndefined(claude(refreshed)?.refreshing);
          // Saved usage with nothing to show marks nothing refreshing, so it must not be the answer.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(transcript, claudeLine(3, 11, "claude-other")),
          );
          const unseen = yield* restarted.readSummary({
            ...provisional,
            modelFilter: { include: [{ model: "claude-other" }] },
          });
          assert.strictEqual(totalOutputTokens(unseen), 11);
          yield* restarted.awaitPersisted;

          // A saved scan with an entry this server cannot read covers nothing.
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          yield* Effect.promise(async () => {
            const document = decodeUnknownJsonString(await NodeFSP.readFile(cachePath, "utf8")) as {
              files: Record<string, Record<string, unknown>>;
            };
            const [entry] = Object.values(document.files);
            document.files[NodePath.join(NodePath.dirname(transcript), "broken.jsonl")] = {
              ...entry,
              r: "broken",
            };
            await NodeFSP.writeFile(cachePath, JSON.stringify(document));
          });
          const reloaded = yield* UsageService.make;
          assert.isUndefined(claude(yield* reloaded.readSummary(provisional))?.refreshing);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-service-provisional", home, settings })),
        );
      }),
  );

  it.effect("filters original model IDs before aliases, pricing, buckets and session counts", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          claudeLine(1, 3, "orbit-1", "mixed") +
            claudeLine(2, 5, "orbit-2", "mixed") +
            claudeLine(3, 7, "drift-9", "mixed") +
            claudeLine(4, 11, "drift-9", "excluded-only"),
        ),
      );
      const rates = {
        "orbit-1": { input_cost_per_token: 0.000001, output_cost_per_token: 0.00001 },
        "orbit-2": { input_cost_per_token: 0.000002, output_cost_per_token: 0.00002 },
      };
      const include = {
        // The codex selector must not match the Claude drift-9 records.
        include: [
          { provider: "claude", model: "orbit-1" },
          { model: "orbit-2" },
          { provider: "codex", model: "drift-9" },
        ],
      };
      const exclude = { exclude: [{ model: "drift-9" }] };
      const HOURLY: UsageSummaryInput = {
        ...WINDOW,
        resolution: "hour",
        sinceTime: "2026-08-01T09:00:00Z",
        untilTime: "2026-08-01T11:00:00Z",
      };
      const cells = (summary: UsageSummary) =>
        summary.buckets.map(({ model, totals, costUsd, records, sessions }) => ({
          model,
          outputTokens: totals.outputTokens,
          costUsd: Math.round(costUsd * 1e6),
          records,
          sessions,
        }));

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        // Same service, concurrent reads: the in-flight key must keep these scans apart.
        const [unfiltered, noOp, keepNothing, included, reordered, excluded, hourly] =
          yield* Effect.all(
            [
              service.readSummary(WINDOW),
              service.readSummary({ ...WINDOW, modelFilter: { exclude: [] } }),
              service.readSummary({ ...WINDOW, modelFilter: { include: [] } }),
              service.readSummary({ ...WINDOW, modelFilter: include }),
              service.readSummary({
                ...WINDOW,
                modelFilter: { include: [...include.include].reverse() },
              }),
              service.readSummary({ ...WINDOW, modelFilter: exclude }),
              service.readSummary({ ...HOURLY, modelFilter: include }),
            ],
            { concurrency: "unbounded" },
          );

        // Unfiltered keeps today's behavior: the alias folds drift-9 into orbit-1.
        assert.deepStrictEqual(cells(unfiltered), [
          { model: "orbit-1", outputTokens: 21, costUsd: 240, records: 3, sessions: 2 },
          { model: "orbit-2", outputTokens: 5, costUsd: 120, records: 1, sessions: 1 },
        ]);
        assert.strictEqual(unfiltered.sources[0]?.distinctSessions, 2);
        assert.strictEqual(unfiltered.modelFilter, undefined);
        assert.strictEqual(noOp, unfiltered);
        assert.deepStrictEqual(keepNothing.buckets, []);
        assert.strictEqual(keepNothing.sources[0]?.distinctSessions, 0);

        const kept = [
          { model: "orbit-1", outputTokens: 3, costUsd: 40, records: 1, sessions: 1 },
          { model: "orbit-2", outputTokens: 5, costUsd: 120, records: 1, sessions: 1 },
        ];
        assert.deepStrictEqual(cells(included), kept);
        assert.deepStrictEqual(cells(excluded), kept);
        assert.deepStrictEqual(cells(hourly), kept);
        assert.strictEqual(hourly.buckets[0]?.hourStart, "2026-08-01T10:00:00.000Z");
        for (const summary of [included, excluded, hourly]) {
          assert.strictEqual(summary.sources[0]?.distinctSessions, 1);
        }
        // Equal filters share one scan and echo one canonical form.
        assert.strictEqual(reordered, included);
        assert.deepStrictEqual(included.modelFilter, {
          include: [
            { provider: "claude", model: "orbit-1" },
            { provider: "codex", model: "drift-9" },
            { model: "orbit-2" },
          ],
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-model-filter-test",
            home,
            settings: { ...settings, usageModelAliases: { "drift-9": "orbit-1" } },
            ratesDocument: rates,
          }),
        ),
      );
    }),
  );

  it.effect("narrows a summary to a thread's sessions from when it was created", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      // A fork's transcript repeats the source's history under the fork's id, then adds its own turn.
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          claudeLine(1, 3, "orbit-1", "source") +
            claudeLine(2, 5, "orbit-1", "fork") +
            claudeLine(3, 7, "orbit-1", "fork").replace("T10:00:00Z", "T12:00:00Z"),
        ),
      );
      const claudeThread = (nativeId: string | null, appThreadId: string) => ({
        appThreadId: ThreadId.make(appThreadId),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        nativeThreadRef:
          nativeId === null
            ? null
            : {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId,
                strength: "strong" as const,
              },
      });
      const threads: Record<string, { createdAt: string; providerThreads: unknown[] }> = {
        source: {
          createdAt: "2026-08-01T09:00:00Z",
          providerThreads: [claudeThread("source", "source")],
        },
        // Forked at 11:00, with no conversation yet on its second provider.
        fork: {
          createdAt: "2026-08-01T11:00:00Z",
          providerThreads: [claudeThread("fork", "fork"), claudeThread(null, "fork")],
        },
        unstarted: { createdAt: "2026-08-01T09:00:00Z", providerThreads: [] },
      };
      const getThreadRecords = ((threadId: ThreadId) => {
        const thread = threads[threadId];
        return thread === undefined
          ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
          : Effect.succeed({
              thread: { createdAt: DateTime.makeUnsafe(thread.createdAt) },
              runs: [],
              providerThreads: thread.providerThreads,
              subagents: [],
              attempts: [],
              contextTransfers: [],
            });
      }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
      const outputTokens = (summary: UsageSummary) =>
        summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const ofThread = (id: string) =>
          service.readSummary({ ...WINDOW, threadId: ThreadId.make(id) });
        // Same service, concurrent reads: the in-flight key must keep these scans apart.
        const [all, source, fork, unstarted, missing] = yield* Effect.all(
          [
            service.readSummary(WINDOW),
            ofThread("source"),
            ofThread("fork"),
            // A thread with no conversation yet has no usage, not everyone's.
            ofThread("unstarted"),
            ofThread("deleted").pipe(Effect.flip),
          ],
          { concurrency: "unbounded" },
        );

        assert.strictEqual(outputTokens(all), 15);
        assert.isUndefined(all.threadScope);
        assert.strictEqual(outputTokens(source), 3);
        assert.strictEqual(outputTokens(fork), 7);
        assert.strictEqual(fork.sources[0]?.distinctSessions, 1);
        assert.strictEqual(outputTokens(unstarted), 0);
        assert.strictEqual(missing.reason, "scanFailed");

        // A first load asks for the last scan's answer, which is narrowed the same way.
        const saved = yield* service.readSummary({
          ...WINDOW,
          provisional: true,
          threadId: ThreadId.make("fork"),
        });
        assert.strictEqual(outputTokens(saved), 7);
        assert.isTrue(saved.sources[0]?.refreshing);

        // Warm daily mixed-session file: a sequential unscoped scan builds the per-file rollup,
        // which subsequent scoped daily reads must bypass while unscoped reads keep using it.
        const warmAll = yield* service.readSummary(WINDOW);
        assert.strictEqual(outputTokens(warmAll), 15);
        const warmSource = yield* ofThread("source");
        const warmFork = yield* ofThread("fork");
        assert.strictEqual(outputTokens(warmSource), 3);
        assert.strictEqual(outputTokens(warmFork), 7);
        assert.strictEqual(warmFork.sources[0]?.distinctSessions, 1);
        assert.strictEqual(outputTokens(yield* service.readSummary(WINDOW)), 15);

        // Scoped ifRevision compares against the thread's buckets and keeps threadScope.
        const forkUnchanged = yield* service.readSummary({
          ...WINDOW,
          threadId: ThreadId.make("fork"),
          ifRevision: warmFork.revision,
        });
        assert.strictEqual(forkUnchanged.notModified, true);
        assert.deepStrictEqual(forkUnchanged.buckets, []);
        assert.deepStrictEqual(forkUnchanged.threadScope, warmFork.threadScope);
        const forkWithAllRevision = yield* service.readSummary({
          ...WINDOW,
          threadId: ThreadId.make("fork"),
          ifRevision: warmAll.revision,
        });
        assert.isUndefined(forkWithAllRevision.notModified);
        assert.strictEqual(outputTokens(forkWithAllRevision), 7);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-thread-filter-test",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );

      // Deterministic controlled read: pausing the first scan mid-read proves concurrent
      // scoped and unscoped requests do not coalesce in either arrival order.
      const canonicalTranscript = yield* Effect.promise(() => NodeFSP.realpath(transcript));
      const originalOpen = yield* Effect.promise(
        async () =>
          (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open,
      );
      for (const order of ["unscoped-first", "scoped-first"] as const) {
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const firstReadCaptured = Promise.withResolvers<void>();
          const releaseFirstRead = Promise.withResolvers<void>();
          const open = vi.mocked(NodeFSP.open);
          let transcriptOpens = 0;
          open.mockImplementation(async (...args) => {
            const handle = await originalOpen(...args);
            if (args[0] !== canonicalTranscript || ++transcriptOpens !== 1) return handle;
            const read = handle.read.bind(handle);
            Object.defineProperty(handle, "read", {
              value: async (...readArgs: Parameters<typeof handle.read>) => {
                const result = await read(...readArgs);
                firstReadCaptured.resolve();
                await releaseFirstRead.promise;
                return result;
              },
            });
            return handle;
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              releaseFirstRead.resolve();
              open.mockImplementation(originalOpen);
            }),
          );

          const forkInput = { ...WINDOW, threadId: ThreadId.make("fork") };
          const firstFiber = yield* service
            .readSummary(order === "unscoped-first" ? WINDOW : forkInput)
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => firstReadCaptured.promise);

          const second = yield* service.readSummary(
            order === "unscoped-first" ? forkInput : WINDOW,
          );
          releaseFirstRead.resolve();
          const first = yield* Fiber.join(firstFiber);

          const unscoped = order === "unscoped-first" ? first : second;
          const scoped = order === "unscoped-first" ? second : first;
          assert.strictEqual(outputTokens(unscoped), 15);
          assert.isUndefined(unscoped.threadScope);
          assert.strictEqual(outputTokens(scoped), 7);
          assert.isDefined(scoped.threadScope);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: `usage-service-thread-concurrent-${order}`,
              home,
              settings,
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );
      }
    }).pipe(Effect.scoped),
  );

  it.effect("lists only a thread's sources, with gaps only from its own transcripts", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const codexDir = NodePath.join(home, "codex", "sessions");
      const codexLines = (sessionId: string, inconsistent: boolean) =>
        [
          { type: "session_meta", timestamp: "2026-08-01T09:30:00Z", payload: { id: sessionId } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          { totalInput: 100, totalOutput: 20, input: 100, output: 20 },
          ...(inconsistent
            ? [{ totalInput: 110, totalOutput: 22, input: 10, output: 2, lastTotal: 99 }]
            : []),
        ]
          .map((line) =>
            "type" in line
              ? encodeUnknownJsonString(line)
              : encodeUnknownJsonString({
                  type: "event_msg",
                  timestamp: "2026-08-01T10:00:00Z",
                  payload: {
                    type: "token_count",
                    info: {
                      last_token_usage: {
                        input_tokens: line.input,
                        output_tokens: line.output,
                        total_tokens:
                          "lastTotal" in line ? line.lastTotal : line.input + line.output,
                      },
                      total_token_usage: {
                        input_tokens: line.totalInput,
                        output_tokens: line.totalOutput,
                        total_tokens: line.totalInput + line.totalOutput,
                      },
                    },
                  },
                }),
          )
          .join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(codexDir, { recursive: true });
        await NodeFSP.writeFile(transcript, claudeLine(1, 3));
        await NodeFSP.writeFile(
          NodePath.join(codexDir, "rollout-thread.jsonl"),
          codexLines("codex-thread", false),
        );
        await NodeFSP.writeFile(
          NodePath.join(codexDir, "rollout-other.jsonl"),
          codexLines("codex-other", true),
        );
      });
      const providerThread = (instance: string, nativeId: string) => ({
        providerInstanceId: ProviderInstanceId.make(instance),
        nativeThreadRef: { nativeId },
      });
      const threads: Record<string, ReturnType<typeof providerThread>[]> = {
        both: [providerThread("claudeAgent", "session-1"), providerThread("codex", "codex-thread")],
        claude: [providerThread("claudeAgent", "session-1")],
      };
      const getThreadRecords = ((threadId: ThreadId) =>
        Effect.succeed({
          thread: { createdAt: DateTime.makeUnsafe("2026-08-01T09:00:00Z") },
          runs: [],
          providerThreads: (threads[threadId] ?? []).map((thread) => ({
            ...thread,
            appThreadId: threadId,
          })),
          subagents: [],
          attempts: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
      const statuses = (summary: UsageSummary) =>
        summary.sources.map((source) => [source.fingerprint.provider, source.status]);

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const ofThread = (id: string) =>
          service.readSummary({ ...WINDOW, threadId: ThreadId.make(id) });

        assert.includeDeepMembers(statuses(yield* service.readSummary(WINDOW)), [
          ["claude", "ok"],
          ["codex", "partial"],
        ]);
        assert.deepStrictEqual(statuses(yield* ofThread("both")), [
          ["claude", "ok"],
          ["codex", "ok"],
        ]);
        assert.deepStrictEqual(statuses(yield* ofThread("claude")), [["claude", "ok"]]);

        yield* replaceFile(
          NodePath.join(codexDir, "rollout-thread.jsonl"),
          codexLines("codex-thread", true),
        );
        assert.deepStrictEqual(statuses(yield* ofThread("both")), [
          ["claude", "ok"],
          ["codex", "partial"],
        ]);
        assert.deepStrictEqual(statuses(yield* ofThread("claude")), [["claude", "ok"]]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-thread-sources",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { label: "a symlinked root", symlinkFile: false },
    ...(symlinksSupported ? [{ label: "a symlinked root and file", symlinkFile: true }] : []),
  ])("counts Pi usage scoped by a transcript path through $label", ({ symlinkFile }) =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessionsDir = NodePath.join(home, "pi", "sessions");
      const aliasDir = NodePath.join(home, "pi-sessions-alias");
      const transcriptPath = NodePath.join(sessionsDir, "session.jsonl");
      const aliasedTranscriptPath = NodePath.join(aliasDir, "session.jsonl");
      const threadId = ThreadId.make("usage-pi-transcript-path");
      const providerThreadId = ProviderThreadId.make("usage-pi-provider-thread");
      const getThreadRecords = (() =>
        Effect.succeed({
          thread: { createdAt: DateTime.makeUnsafe("2026-08-01T09:00:00Z") },
          runs: [],
          providerThreads: [
            {
              id: providerThreadId,
              providerInstanceId: ProviderInstanceId.make("pi"),
              appThreadId: threadId,
              nativeThreadRef: {
                driver: ProviderDriverKind.make("pi"),
                nativeId: aliasedTranscriptPath,
                strength: "strong",
              },
            },
          ],
          subagents: [],
          attempts: [],
          contextTransfers: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessionsDir, { recursive: true });
        await NodeFSP.symlink(sessionsDir, aliasDir, "junction");
        const storedTranscriptPath = symlinkFile
          ? NodePath.join(home, "pi-session.jsonl")
          : transcriptPath;
        await NodeFSP.writeFile(
          storedTranscriptPath,
          [
            { type: "session", id: "pi-display-session-uuid" },
            {
              type: "usage",
              id: "usage-entry",
              timestamp: "2026-08-01T10:00:00Z",
              provider: "openai",
              model: "orbit-1",
              usage: { input: 10, output: 7, cost: { total: 1 } },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
        if (symlinkFile) await NodeFSP.symlink(storedTranscriptPath, transcriptPath, "file");
        await NodeFSP.writeFile(
          NodePath.join(sessionsDir, "unrelated-session.jsonl"),
          [
            { type: "session", id: "unrelated-pi-session" },
            {
              type: "usage",
              id: "unrelated-usage-entry",
              timestamp: "2026-08-01T10:00:00Z",
              provider: "openai",
              model: "orbit-1",
              usage: { input: 10, output: 13, cost: { total: 1 } },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
      });

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary({ ...WINDOW, threadId });

        assert.strictEqual(
          summary.buckets.reduce((total, bucket) => total + bucket.totals.outputTokens, 0),
          7,
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-pi-transcript-path-scope",
            home,
            settings: withDefaultInstances(settings, "pi"),
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "returns an empty scoped summary without scanning transcripts when a thread has no sessions",
    () =>
      Effect.gen(function* () {
        const { settings, home } = yield* setup;
        const threadId = ThreadId.make("usage-no-sessions");
        const getThreadRecords = (() =>
          Effect.succeed({
            thread: { createdAt: DateTime.makeUnsafe("2026-08-01T09:00:00Z") },
            runs: [
              {
                id: RunId.make("usage-no-sessions-run"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                startedAt: DateTime.makeUnsafe("2026-08-01T09:30:00Z"),
                completedAt: DateTime.makeUnsafe("2026-08-01T09:45:00Z"),
              },
            ],
            providerThreads: [],
            subagents: [],
            attempts: [],
            contextTransfers: [],
          })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const readdir = vi.mocked(NodeFSP.readdir);
          readdir.mockClear();

          const summary = yield* service.readSummary({ ...WINDOW, threadId });

          assert.strictEqual(summary.buckets.length, 0);
          assert.deepStrictEqual(summary.threadScope, {
            threads: 1,
            remoteTasks: 0,
            inferredTasks: 0,
            activeThreadIds: [],
            unreadThreads: 0,
          });
          const canonicalHome = yield* Effect.promise(() => NodeFSP.realpath(home));
          assert.isFalse(
            readdir.mock.calls.some(
              ([path]) =>
                typeof path === "string" &&
                [home, canonicalHome].some((root) => {
                  const relative = NodePath.relative(root, path);
                  return (
                    relative !== ".." &&
                    !relative.startsWith(`..${NodePath.sep}`) &&
                    !NodePath.isAbsolute(relative)
                  );
                }),
            ),
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-no-sessions-test",
              home,
              settings,
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("reuses a transcript walk only while the thread scope stays settled", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const threadId = ThreadId.make("usage-settled-scope");
      const start = DateTime.makeUnsafe("2026-08-01T09:00:00Z");
      const firstWalkMs = Date.parse("2026-08-01T10:01:00Z");
      yield* TestClock.setTime(firstWalkMs);
      const makeRun = (id: string, completedAt: DateTime.Utc | null) => ({
        id: RunId.make(id),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        startedAt: start,
        completedAt,
      });
      const runs = [makeRun("first-run", DateTime.makeUnsafe("2026-08-01T10:00:30Z"))];
      const getThreadRecords = (() =>
        Effect.succeed({
          thread: { createdAt: start },
          runs,
          providerThreads: [
            {
              appThreadId: threadId,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              nativeThreadRef: { nativeId: "session-1" },
            },
          ],
          subagents: [],
          attempts: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

      const dir = yield* Effect.promise(() => NodeFSP.realpath(NodePath.dirname(transcript)));
      const writeUsage = (name: string, id: number, outputTokens: number) =>
        Effect.promise(async () => {
          const file = NodePath.join(dir, name);
          await NodeFSP.writeFile(file, claudeLine(id, outputTokens));
          await NodeFSP.utimes(file, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
        });
      yield* writeUsage(NodePath.basename(transcript), 1, 5);

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const read = service.readSummary({ ...WINDOW, threadId });
        const walkCount = () =>
          vi.mocked(NodeFSP.readdir).mock.calls.filter(([p]) => p === dir).length;

        assert.strictEqual(totalOutputTokens(yield* read), 5);
        assert.strictEqual(walkCount(), 1);

        yield* writeUsage("sidechain.jsonl", 2, 7);
        yield* TestClock.adjust(Duration.seconds(5));
        const reused = yield* read;
        assert.strictEqual(walkCount(), 1);
        assert.strictEqual(totalOutputTokens(reused), 5);
        assert.isUndefined(
          reused.sources.find((source) => source.fingerprint.provider === "claude")?.refreshing,
        );

        // An explicit refresh walks again, and an ordinary read reuses a walk for a minute at most.
        assert.strictEqual(
          totalOutputTokens(
            yield* service.readSummary({ ...WINDOW, threadId, awaitRefresh: true }),
          ),
          12,
        );
        assert.strictEqual(walkCount(), 2);
        yield* writeUsage("late.jsonl", 4, 13);
        yield* TestClock.adjust(Duration.seconds(55));
        assert.strictEqual(totalOutputTokens(yield* read), 12);
        assert.strictEqual(walkCount(), 2);
        yield* TestClock.adjust(Duration.seconds(6));
        assert.strictEqual(totalOutputTokens(yield* read), 25);
        assert.strictEqual(walkCount(), 3);

        runs.push(makeRun("completed-after-walk", DateTime.makeUnsafe(firstWalkMs + 1_000)));
        assert.strictEqual(totalOutputTokens(yield* read), 25);
        assert.strictEqual(walkCount(), 4);

        runs.push(makeRun("running", null));
        yield* writeUsage("running.jsonl", 3, 11);
        assert.strictEqual(totalOutputTokens(yield* read), 36);
        assert.strictEqual(walkCount(), 5);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-settled-scope",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("lists a transcript root created after a reused walk found it missing", () =>
    Effect.gen(function* () {
      const fixture = yield* setup;
      // A missing root cannot resolve a symlinked temp directory, so configure canonical paths.
      const home = yield* Effect.promise(() => NodeFSP.realpath(fixture.home));
      const transcript = NodePath.join(home, NodePath.relative(fixture.home, fixture.transcript));
      const settings = {
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            config: { homePath: NodePath.join(home, "claude") },
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: NodePath.join(home, "codex") },
          },
        },
      };
      const threadId = ThreadId.make("usage-late-root");
      const start = DateTime.makeUnsafe("2026-08-01T09:00:00Z");
      yield* TestClock.setTime(Date.parse("2026-08-01T10:01:00Z"));
      const getThreadRecords = (() =>
        Effect.succeed({
          thread: { createdAt: start },
          runs: [
            {
              id: RunId.make("late-root-run"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              startedAt: start,
              completedAt: DateTime.makeUnsafe("2026-08-01T10:00:30Z"),
            },
          ],
          providerThreads: [
            {
              appThreadId: threadId,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              nativeThreadRef: { nativeId: "session-1" },
            },
          ],
          subagents: [],
          attempts: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
      const claudeRoot = NodePath.join(home, "claude", "projects");
      const codexRoot = NodePath.join(home, "codex", "sessions");
      yield* Effect.promise(async () => {
        await NodeFSP.rm(claudeRoot, { recursive: true, force: true });
        await NodeFSP.mkdir(codexRoot, { recursive: true });
      });
      const canonicalCodexRoot = yield* Effect.promise(() => NodeFSP.realpath(codexRoot));

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const read = service.readSummary({ ...WINDOW, threadId });
        const codexWalks = () =>
          vi.mocked(NodeFSP.readdir).mock.calls.filter(([p]) => p === canonicalCodexRoot).length;

        assert.strictEqual(totalOutputTokens(yield* read), 0);
        assert.strictEqual(codexWalks(), 1);

        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(transcript), { recursive: true });
          await NodeFSP.writeFile(transcript, claudeLine(1, 5));
          await NodeFSP.utimes(transcript, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
        });
        yield* TestClock.adjust(Duration.seconds(5));
        assert.strictEqual(totalOutputTokens(yield* read), 5);
        // Roots the walk listed stay reused.
        assert.strictEqual(codexWalks(), 1);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-late-root",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refuses scoped walk reuse when transcript roots overlap", () =>
    Effect.gen(function* () {
      const { home, transcript, settings } = yield* setup;
      const claudeProjects = NodePath.join(home, "claude", "projects");
      const nestedCodexHome = NodePath.join(claudeProjects, "nested-codex");
      const codexRollout = NodePath.join(nestedCodexHome, "sessions", "rollout.jsonl");
      const threadId = ThreadId.make("usage-nested-roots");
      const start = DateTime.makeUnsafe("2026-08-01T09:00:00Z");
      yield* TestClock.setTime(Date.parse("2026-08-01T10:01:00Z"));
      const getThreadRecords = (() =>
        Effect.succeed({
          thread: { createdAt: start },
          runs: [
            {
              id: RunId.make("nested-roots-run"),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              startedAt: start,
              completedAt: DateTime.makeUnsafe("2026-08-01T10:00:30Z"),
            },
          ],
          providerThreads: [
            {
              appThreadId: threadId,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              nativeThreadRef: { nativeId: "session-1" },
            },
            {
              appThreadId: threadId,
              providerInstanceId: ProviderInstanceId.make("codex"),
              nativeThreadRef: { nativeId: "codex-nested" },
            },
          ],
          subagents: [],
          attempts: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.dirname(codexRollout), { recursive: true });
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.writeFile(
          codexRollout,
          [
            {
              type: "session_meta",
              timestamp: "2026-08-01T09:30:00Z",
              payload: { id: "codex-nested" },
            },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
                  total_token_usage: { input_tokens: 10, output_tokens: 7, total_tokens: 17 },
                },
              },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
      });
      const canonicalClaudeProjects = yield* Effect.promise(() => NodeFSP.realpath(claudeProjects));
      const canonicalCodexDir = yield* Effect.promise(() =>
        NodeFSP.realpath(NodePath.dirname(codexRollout)),
      );
      const nestedSettings = {
        ...settings,
        providerInstances: {
          ...settings.providerInstances,
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: nestedCodexHome },
          },
        },
      };

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const read = service.readSummary({ ...WINDOW, threadId });
        const claudeWalks = () =>
          vi.mocked(NodeFSP.readdir).mock.calls.filter(([p]) => p === canonicalClaudeProjects)
            .length;
        const codexWalks = () =>
          vi.mocked(NodeFSP.readdir).mock.calls.filter(([p]) => p === canonicalCodexDir).length;

        assert.strictEqual(totalOutputTokens(yield* read), 12);
        assert.strictEqual(claudeWalks(), 1);
        assert.strictEqual(codexWalks(), 2);

        yield* TestClock.adjust(Duration.seconds(5));
        assert.strictEqual(totalOutputTokens(yield* read), 12);
        assert.strictEqual(claudeWalks(), 2);
        assert.strictEqual(codexWalks(), 4);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-nested-roots",
            home,
            settings: nestedSettings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect("rechecks scoped walk age after awaiting an in-flight walk", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const threadA = ThreadId.make("usage-inflight-walk-a");
      const threadB = ThreadId.make("usage-inflight-walk-b");
      const start = DateTime.makeUnsafe("2026-08-01T09:00:00Z");
      yield* TestClock.setTime(Date.parse("2026-08-01T10:01:00Z"));
      const getThreadRecords = ((id: ThreadId) =>
        Effect.succeed({
          thread: { createdAt: start },
          runs: [
            {
              id: RunId.make(`run-${id}`),
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              startedAt: start,
              completedAt: DateTime.makeUnsafe("2026-08-01T10:00:30Z"),
            },
          ],
          providerThreads: [
            {
              appThreadId: id,
              providerInstanceId: ProviderInstanceId.make("claudeAgent"),
              nativeThreadRef: { nativeId: id === threadA ? "session-1" : "session-2" },
            },
          ],
          subagents: [],
          attempts: [],
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

      const dir = yield* Effect.promise(() => NodeFSP.realpath(NodePath.dirname(transcript)));
      const claudeRoot = yield* Effect.promise(() =>
        NodeFSP.realpath(NodePath.join(home, "claude", "projects")),
      );
      yield* Effect.promise(() =>
        NodeFSP.writeFile(transcript, claudeLine(1, 5, undefined, "session-1")),
      );

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const actualFs = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        );
        const walk1Started = Promise.withResolvers<void>();
        const releaseWalk1 = Promise.withResolvers<void>();
        const threadBStatted = Promise.withResolvers<void>();
        let watchThreadBStat = false;
        let blockedWalk1 = false;

        const readdir = vi.mocked(NodeFSP.readdir);
        const stat = vi.mocked(NodeFSP.stat);
        readdir.mockImplementation((async (...args: Parameters<typeof NodeFSP.readdir>) => {
          if (args[0] === claudeRoot && !blockedWalk1) {
            blockedWalk1 = true;
            walk1Started.resolve();
            await releaseWalk1.promise;
          }
          return (actualFs.readdir as (...a: unknown[]) => Promise<unknown>)(...args);
        }) as typeof NodeFSP.readdir);
        stat.mockImplementation((async (...args: Parameters<typeof NodeFSP.stat>) => {
          const result = await actualFs.stat(...args);
          if (watchThreadBStat && args[0] === claudeRoot) {
            watchThreadBStat = false;
            threadBStatted.resolve();
          }
          return result;
        }) as typeof NodeFSP.stat);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releaseWalk1.resolve();
            readdir.mockImplementation(actualFs.readdir);
            stat.mockImplementation(actualFs.stat);
          }),
        );

        const walkCount = () => readdir.mock.calls.filter(([p]) => p === claudeRoot).length;
        const first = yield* service
          .readSummary({ ...WINDOW, threadId: threadA })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => walk1Started.promise);

        yield* TestClock.adjust(Duration.seconds(30));
        watchThreadBStat = true;
        const second = yield* service
          .readSummary({ ...WINDOW, threadId: threadB })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => threadBStatted.promise);

        yield* TestClock.adjust(Duration.seconds(35));
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(dir, "late.jsonl"),
            claudeLine(2, 7, undefined, "session-2"),
          ),
        );
        releaseWalk1.resolve();

        const [firstSummary, secondSummary] = yield* Effect.all(
          [Fiber.join(first), Fiber.join(second)],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(totalOutputTokens(firstSummary), 5);
        assert.strictEqual(totalOutputTokens(secondSummary), 7);
        assert.strictEqual(walkCount(), 2);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-inflight-walk-age",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect(
    "forces a fresh walk when a settled walk's live transcript crosses retention while pruning deleted ones",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const now = Date.parse("2026-08-02T12:00:00Z");
        yield* TestClock.setTime(now);
        const fileTimeMs = now - 92 * 86_400_000 + 5_000;
        const fileIso = DateTime.formatIso(DateTime.makeUnsafe(fileTimeMs));
        const window = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
        const dir = yield* Effect.promise(() => NodeFSP.realpath(NodePath.dirname(transcript)));
        const livePath = NodePath.join(dir, "live.jsonl");
        const deletedPath = NodePath.join(dir, "deleted.jsonl");
        const threadId = ThreadId.make("usage-retention-walk-reuse");
        const start = DateTime.makeUnsafe("2026-05-01T00:00:00Z");
        const getThreadRecords = (() =>
          Effect.succeed({
            thread: { createdAt: start },
            runs: [
              {
                id: RunId.make("retention-reuse-run"),
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                startedAt: start,
                completedAt: DateTime.makeUnsafe("2026-08-02T11:59:00Z"),
              },
            ],
            providerThreads: [
              {
                appThreadId: threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                nativeThreadRef: { nativeId: "session-live" },
              },
              {
                appThreadId: threadId,
                providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                nativeThreadRef: { nativeId: "session-deleted" },
              },
            ],
            subagents: [],
            attempts: [],
          })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];

        yield* Effect.promise(async () => {
          for (const [filePath, id, output, sessionId] of [
            [livePath, 1, 5, "session-live"],
            [deletedPath, 2, 7, "session-deleted"],
          ] as const) {
            await NodeFSP.writeFile(
              filePath,
              claudeLine(id, output, undefined, sessionId).replace("2026-08-01T10:00:00Z", fileIso),
            );
            await NodeFSP.utimes(filePath, fileTimeMs / 1000, fileTimeMs / 1000);
          }
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const read = service.readSummary({ ...window, threadId });
          const walkCount = () =>
            vi.mocked(NodeFSP.readdir).mock.calls.filter(([p]) => p === dir).length;

          assert.strictEqual(totalOutputTokens(yield* read), 12);
          assert.strictEqual(walkCount(), 1);

          yield* Effect.promise(() => NodeFSP.rm(deletedPath));
          yield* TestClock.adjust(Duration.seconds(10));
          assert.strictEqual(totalOutputTokens(yield* read), 5);
          assert.strictEqual(walkCount(), 2);
          yield* service.awaitPersisted;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-retention-walk-reuse",
              home,
              settings,
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    { label: "at the root's completion time", completedAt: "2026-08-01T11:00:00Z" },
    { label: "after the root's completion time", completedAt: "2026-08-01T11:00:01Z" },
  ])("starts a new thread scan when a child completes $label", ({ completedAt }) =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const threadId = ThreadId.make("usage-activity-scan-race");
      const childThreadId = ThreadId.make("usage-activity-scan-race-child");
      const childProviderThreadId = ProviderThreadId.make("usage-activity-scan-race-child-session");
      const taskId = NodeId.make("usage-activity-scan-race-task");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const startedAt = DateTime.makeUnsafe("2026-08-01T09:00:00Z");
      yield* TestClock.setTime(Date.parse("2026-08-01T11:01:00Z"));
      const rootRun = {
        id: RunId.make("usage-activity-scan-race-run"),
        providerInstanceId,
        providerThreadId: null,
        startedAt,
        completedAt: DateTime.makeUnsafe("2026-08-01T11:00:00Z"),
      };
      const childRun = {
        id: RunId.make("usage-activity-scan-race-child-run"),
        ordinal: 1,
        providerInstanceId,
        providerThreadId: childProviderThreadId,
        delegatedTaskId: taskId,
        startedAt: DateTime.makeUnsafe("2026-08-01T09:01:00Z"),
        completedAt: null as DateTime.Utc | null,
      };
      const firstReadCaptured = Promise.withResolvers<void>();
      const releaseFirstRead = Promise.withResolvers<void>();
      const sameRevisionResolved = yield* Deferred.make<void>();
      let childReads = 0;
      const getThreadRecords = ((id: ThreadId, fields: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          if (!fields.includes("runs")) return { messages: [] };
          const common = { thread: { createdAt: startedAt }, attempts: [] };
          if (id === threadId) {
            return {
              ...common,
              runs: [rootRun],
              providerThreads: [],
              subagents: [{ id: taskId, origin: "app_owned", runId: rootRun.id, childThreadId }],
            };
          }
          const runs = [{ ...childRun }];
          if (++childReads === 2) yield* Deferred.succeed(sameRevisionResolved, undefined);
          return {
            ...common,
            runs,
            providerThreads: [
              {
                id: childProviderThreadId,
                providerInstanceId,
                nativeThreadRef: { nativeId: "session-1" },
              },
            ],
            subagents: [],
          };
        })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const canonicalTranscript = yield* Effect.promise(() => NodeFSP.realpath(transcript));
        const originalOpen = yield* Effect.promise(
          async () =>
            (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).open,
        );
        const open = vi.mocked(NodeFSP.open);
        let transcriptOpens = 0;
        open.mockImplementation(async (...args) => {
          const handle = await originalOpen(...args);
          if (args[0] !== canonicalTranscript || ++transcriptOpens !== 1) return handle;
          const read = handle.read.bind(handle);
          Object.defineProperty(handle, "read", {
            value: async (...readArgs: Parameters<typeof handle.read>) => {
              const result = await read(...readArgs);
              firstReadCaptured.resolve();
              await releaseFirstRead.promise;
              return result;
            },
          });
          return handle;
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releaseFirstRead.resolve();
            open.mockImplementation(originalOpen);
          }),
        );

        const input = { ...WINDOW, threadId };
        const first = yield* service.readSummary(input).pipe(Effect.forkChild);
        yield* Effect.promise(() => firstReadCaptured.promise);
        const sameRevision = yield* service.readSummary(input).pipe(Effect.forkChild);
        yield* Deferred.await(sameRevisionResolved);

        childRun.completedAt = DateTime.makeUnsafe(completedAt);
        yield* replaceFile(transcript, claudeLine(1, 12));
        const changedSummary = yield* service.readSummary(input);
        releaseFirstRead.resolve();

        const [firstSummary, sameSummary] = yield* Effect.all(
          [Fiber.join(first), Fiber.join(sameRevision)],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(totalOutputTokens(firstSummary), 5);
        assert.strictEqual(totalOutputTokens(sameSummary), 5);
        assert.strictEqual(totalOutputTokens(changedSummary), 12);
        assert.strictEqual(transcriptOpens, 2);
        yield* service.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-activity-scan-race",
            home,
            settings,
            projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { access: "allowed", expectedTokens: 8, unreadThreads: 0 },
    { access: "denied", expectedTokens: 3, unreadThreads: 1 },
  ] as const)(
    "scopes delegated usage by time and source with child access $access",
    ({ access, expectedTokens, unreadThreads }) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const rootThreadId = ThreadId.make("usage-root");
        const childThreadId = ThreadId.make("usage-child");
        const delegatedTaskId = NodeId.make("usage-task");
        const rootProviderThreadId = ProviderThreadId.make("usage-root-provider");
        const childProviderThreadId = ProviderThreadId.make("usage-child-provider");
        const rootRunId = RunId.make("usage-root-run");
        const delegatedRunId = RunId.make("usage-delegated-run");
        const manualRunId = RunId.make("usage-manual-run");
        const parentInstanceId = ProviderInstanceId.make("claudeAgent");
        const childInstanceId = ProviderInstanceId.make("claude-work");
        const otherHome = NodePath.join(home, "other-claude");
        const time = (value: string) => DateTime.makeUnsafe(value);
        const providerThread = (
          id: ProviderThreadId,
          providerInstanceId: ProviderInstanceId,
          nativeId: string,
        ) => ({
          id,
          providerInstanceId,
          nativeThreadRef: {
            driver: ProviderDriverKind.make("claudeAgent"),
            nativeId,
            strength: "strong" as const,
          },
        });
        const run = (
          id: RunId,
          threadId: ThreadId,
          providerThreadId: ProviderThreadId,
          startedAt: string,
          userMessageId: string,
          providerInstanceId: ProviderInstanceId,
          delegatedTaskId?: NodeId,
        ) => ({
          id,
          threadId,
          providerThreadId,
          providerInstanceId,
          userMessageId: MessageId.make(userMessageId),
          requestedAt: time(startedAt),
          startedAt: time(startedAt),
          completedAt: null,
          ...(delegatedTaskId === undefined ? {} : { delegatedTaskId }),
        });
        const rootRun = run(
          rootRunId,
          rootThreadId,
          rootProviderThreadId,
          "2026-08-01T10:00:00Z",
          "usage-root-message",
          parentInstanceId,
        );
        const delegatedRun = run(
          delegatedRunId,
          childThreadId,
          childProviderThreadId,
          "2026-08-01T10:01:00Z",
          "usage-delegated-message",
          childInstanceId,
          delegatedTaskId,
        );
        const manualRun = run(
          manualRunId,
          childThreadId,
          childProviderThreadId,
          "2026-08-01T10:02:00Z",
          "usage-manual-message",
          childInstanceId,
        );
        const records = new Map<ThreadId, unknown>([
          [
            rootThreadId,
            {
              thread: { createdAt: time("2026-08-01T09:00:00Z") },
              runs: [rootRun],
              providerThreads: [
                providerThread(rootProviderThreadId, parentInstanceId, "root-session"),
              ],
              subagents: [
                {
                  id: delegatedTaskId,
                  runId: rootRunId,
                  origin: "app_owned",
                  childThreadId,
                  remoteChild: undefined,
                },
              ],
              attempts: [],
              contextTransfers: [],
            },
          ],
          [
            childThreadId,
            {
              thread: { createdAt: time("2026-08-01T09:00:00Z") },
              runs: [delegatedRun, manualRun],
              providerThreads: [
                providerThread(childProviderThreadId, childInstanceId, "child-session"),
              ],
              subagents: [],
              attempts: [],
              contextTransfers: [],
              messages: [],
            },
          ],
        ]);
        const scopedSettings = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [childInstanceId]: {
              ...settings.providerInstances[parentInstanceId],
              usageAccess: access,
            },
            [ProviderInstanceId.make("claude-other")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: otherHome },
            },
          },
        };
        const getThreadRecords = ((threadId: ThreadId) => {
          const threadRecords = records.get(threadId);
          return threadRecords === undefined
            ? Effect.fail(new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }))
            : Effect.succeed(threadRecords as never);
        }) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"];
        const atTime = (line: string, timestamp: string) =>
          line.replace("2026-08-01T10:00:00Z", timestamp);
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            transcript,
            atTime(claudeLine(1, 3, "claude-fable-5", "root-session"), "2026-08-01T10:00:30Z") +
              atTime(claudeLine(2, 5, "claude-fable-5", "child-session"), "2026-08-01T10:01:30Z") +
              atTime(claudeLine(3, 7, "claude-fable-5", "child-session"), "2026-08-01T10:02:00Z"),
          );
          const otherDir = NodePath.join(otherHome, "projects", "proj");
          await NodeFSP.mkdir(otherDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(otherDir, "collision.jsonl"),
            claudeLine(4, 11, "claude-fable-5", "root-session"),
          );
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const summary = yield* service.readSummary({ ...WINDOW, threadId: rootThreadId });
          const outputTokens = summary.buckets.reduce(
            (total, bucket) => total + bucket.totals.outputTokens,
            0,
          );
          assert.strictEqual(outputTokens, expectedTokens);
          assert.strictEqual(summary.threadScope?.threads, 2);
          assert.deepStrictEqual(summary.threadScope?.activeThreadIds, [childThreadId]);
          assert.strictEqual(summary.threadScope?.unreadThreads, unreadThreads);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-delegated-scope-test",
              home,
              settings: scopedSettings,
              projectionStore: { getThreadRecords, listMessagesSentBy: () => Effect.succeed([]) },
            }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("reprices unchanged transcripts when custom prices are added, edited, or removed", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make;

        const original = yield* service.readSummary(WINDOW);
        assert.strictEqual(original.buckets[0]?.costUsd, 0);
        assert.strictEqual(original.buckets[0]?.unpricedRecords, 1);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const overridden = yield* service.readSummary(WINDOW);
        assert.closeTo(overridden.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
        assert.strictEqual(overridden.buckets[0]?.costSource, "modelPriced");
        assert.strictEqual(overridden.buckets[0]?.unpricedRecords, 0);
        assert.deepStrictEqual(overridden.buckets[0]?.totals, original.buckets[0]?.totals);

        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 4, outputCostPerMillionTokens: 16 },
          },
        });
        const edited = yield* service.readSummary(WINDOW);
        assert.closeTo(edited.buckets[0]?.costUsd ?? -1, 0.00012, 1e-12);

        yield* settingsService.updateSettings({ usagePriceOverrides: { "example-model": null } });
        const restored = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, original.buckets);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({ prefix: "usage-service-price-overrides-test", home, settings }),
        ),
      );
    }),
  );

  it.effect(
    "retains Codex reconciliation and partial coverage through persisted restart, append and repair",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const dir = NodePath.join(home, "codex", "sessions");
        const transcript = NodePath.join(dir, "rollout.jsonl");
        const usage = (input: number, output: number) => ({
          input_tokens: input,
          output_tokens: output,
          total_tokens: input + output,
        });
        const counted = (input: number, output: number, totalInput: number, totalOutput: number) =>
          encodeUnknownJsonString({
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: {
                last_token_usage: usage(input, output),
                total_token_usage: usage(totalInput, totalOutput),
              },
            },
          });
        const tier = (service_tier: string) =>
          encodeUnknownJsonString({
            type: "event_msg",
            payload: { type: "thread_settings_applied", thread_settings: { service_tier } },
          });
        const bad = counted(10, 2, 130, 28);
        // Cross the reader's projection threshold so cumulative fields must survive selection.
        const stale = counted(20, 5, 100, 20).replace(
          '"payload":',
          '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"payload":',
        );
        let content = [
          encodeUnknownJsonString({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
          counted(100, 20, 100, 20),
          stale,
          tier("priority"),
          bad,
        ].join("\n");
        const resolvedTranscript = yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(transcript, content);
          return NodeFSP.realpath(transcript);
        });
        yield* Effect.gen(function* () {
          const verify = (
            summary: UsageSummary,
            output: number,
            cost: number,
            malformed: number,
          ) => {
            assert.strictEqual(totalOutputTokens(summary), output);
            assert.strictEqual(
              summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
              cost,
            );
            const source = summary.sources.find(
              (source) => source.fingerprint.provider === "codex",
            );
            assert.strictEqual(source?.status, malformed === 0 ? "ok" : "partial");
            assert.strictEqual(source?.malformedRecords, malformed);
            if (malformed > 0) assert.match(source?.message ?? "", /1 malformed or inconsistent/);
            else assert.notMatch(source?.message ?? "", /malformed|inconsistent/);
          };
          const open = vi.spyOn(NodeFSP, "open");
          open.mockClear();
          yield* Effect.addFinalizer(() => Effect.sync(() => open.mockRestore()));
          const first = yield* UsageService.make;
          const cold = yield* first.readSummary(WINDOW);
          assert.isTrue(open.mock.calls.some(([path]) => path === resolvedTranscript));
          verify(cold, 20, 20, 1);
          yield* first.awaitPersisted;
          const restarted = yield* UsageService.make;
          open.mockClear();
          verify(yield* first.readSummary(WINDOW), 20, 20, 1);
          verify(yield* restarted.readSummary(WINDOW), 20, 20, 1);
          assert.isFalse(open.mock.calls.some(([path]) => path === resolvedTranscript));
          open.mockRestore();

          const append = "\n" + counted(10, 2, 140, 30) + "\n";
          content += append;
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, append));
          verify(yield* restarted.readSummary(WINDOW), 22, 24, 1);
          yield* restarted.awaitPersisted;
          const resumed = yield* UsageService.make;
          verify(yield* resumed.readSummary(WINDOW), 22, 24, 1);
          const next = tier("ultrafast") + "\n" + counted(10, 2, 150, 32) + "\n";
          content += next;
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, next));
          verify(yield* resumed.readSummary(WINDOW), 24, 36, 1);

          const repaired = content.replace(bad, counted(30, 8, 130, 28));
          assert.strictEqual(Buffer.byteLength(repaired), Buffer.byteLength(content));
          yield* Effect.promise(async () => {
            const stat = await NodeFSP.stat(transcript);
            await NodeFSP.writeFile(transcript, repaired);
            await NodeFSP.utimes(transcript, stat.atime, stat.mtimeMs / 1000 + 1);
          });
          verify(yield* resumed.readSummary(WINDOW), 32, 52, 0);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-codex-reconciliation",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect(
    "merges partial Claude copies through tail replacement, newline completion and restart",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const partial = claudeCopy(PARTIAL_USAGE);
        const complete = claudeCopy(COMPLETE_USAGE);
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, partial));
        yield* Effect.gen(function* () {
          const first = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* first.readSummary(WINDOW)), 3);
          yield* first.awaitPersisted;

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, complete.trimEnd()));
          const resumed = yield* UsageService.make;
          const tail = yield* resumed.readSummary(WINDOW);
          assert.deepStrictEqual(tail.buckets[0]?.totals, COMPLETE_TOTALS);
          assert.strictEqual(tail.buckets[0]?.records, 1);
          assert.closeTo(tail.buckets[0]?.costUsd ?? 0, COMPLETE_COST_USD, 1e-12);
          yield* resumed.awaitPersisted;
          const restarted = yield* UsageService.make;
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, tail.buckets);

          // Grow the file without changing its settled prefix: the old tail must be discarded.
          yield* Effect.promise(() =>
            NodeFSP.writeFile(transcript, partial + claudeLine(2, 7) + claudeLine(3, 5)),
          );
          const replaced = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(replaced), 3 + 7 + 5);
          assert.strictEqual(replaced.buckets[0]?.records, 3);

          yield* Effect.promise(() => NodeFSP.appendFile(transcript, complete.trimEnd()));
          const grown = yield* restarted.readSummary(WINDOW);
          assert.deepStrictEqual(grown.buckets[0]?.totals, {
            ...COMPLETE_TOTALS,
            uncachedInputTokens: 22,
            outputTokens: 264 + 7 + 5,
          });
          assert.strictEqual(grown.buckets[0]?.records, 3);
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, "\n"));
          assert.deepStrictEqual((yield* restarted.readSummary(WINDOW)).buckets, grown.buckets);
          yield* restarted.awaitPersisted;
          assert.deepStrictEqual(
            (yield* (yield* UsageService.make).readSummary(WINDOW)).buckets,
            grown.buckets,
          );
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-copy-lifecycle-test",
              home,
              settings,
              ratesDocument: COPY_RATES,
            }),
          ),
        );
      }),
  );

  it.effect.each([4, 14])(
    "upgrades a v%s cache: reparses live Codex usage, keeps deleted rollouts, removes the old file",
    (version) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rollout = (sessionId: string, outputTokens: number) =>
          [
            { type: "session_meta", timestamp: "2026-08-01T09:30:00Z", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              payload: {
                type: "thread_settings_applied",
                thread_settings: { service_tier: "ultrafast" },
              },
            },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: {
                  last_token_usage: { input_tokens: 0, output_tokens: outputTokens },
                  total_token_usage: { input_tokens: 100, output_tokens: outputTokens + 30 },
                },
              },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const live = NodePath.join(sessions, "live.jsonl");
        const deleted = NodePath.join(sessions, "deleted.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessions, { recursive: true });
          await NodeFSP.writeFile(live, rollout("live", 10));
          await NodeFSP.writeFile(deleted, rollout("deleted", 20));
        });

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const legacyPath = NodePath.join(
            stateDir,
            version === 4 ? "usage-scan-cache.json" : `usage-scan-cache-v${version}.json`,
          );
          const first = yield* UsageService.make;
          yield* first.readSummary(WINDOW);
          yield* first.awaitPersisted;

          yield* Effect.promise(async () => {
            const livePath = await NodeFSP.realpath(live);
            const document = decodeUnknownJsonString(await NodeFSP.readFile(cachePath, "utf8")) as {
              files: Record<string, { r: unknown[][]; mr: number; cs: Record<string, unknown> }>;
            };
            for (const [path, file] of Object.entries(document.files)) {
              file.r = file.r.map((row) => [
                ...row.slice(0, 6),
                path === livePath ? 99 : row[6],
                ...row.slice(7, 10),
                version === 4 ? 0 : 1,
              ]);
              if (version === 4) delete file.cs.speed;
              if (version < 6) {
                delete file.cs.lastCumulativeUsage;
                delete file.cs.malformedRecords;
              }
              if (version >= 8 && path === livePath) {
                file.r = [];
                file.mr = 1;
                file.cs.malformedRecords = 1;
              }
            }
            const text = encodeUnknownJsonString({ ...document, version });
            await NodeFSP.rm(cachePath);
            await NodeFSP.writeFile(legacyPath, text);
            if (version === 6) {
              for (const [name, olderVersion] of [
                ["usage-scan-cache-v5.json", 5],
                ["usage-scan-cache.json", 4],
              ] as const) {
                await NodeFSP.writeFile(
                  NodePath.join(stateDir, name),
                  encodeUnknownJsonString({ ...document, version: olderVersion, files: {} }),
                );
              }
            }
            await NodeFSP.rm(deleted);
            await NodeFSP.mkdir(`${cachePath}.stale`);
            await NodeFSP.utimes(`${cachePath}.stale`, 0, 0);
            await NodeFSP.mkdir(`${cachePath}.active`);
          });

          const upgraded = yield* UsageService.make;
          const summary = yield* upgraded.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 30);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            60 + 20 * (version === 4 ? 1 : 2),
          );
          yield* upgraded.awaitPersisted;
          assert.strictEqual(SCAN_CACHE_FILE_NAME, "usage-scan-cache-v18.json");
          assert.deepStrictEqual(
            (yield* Effect.promise(() => NodeFSP.readdir(stateDir)))
              .filter((name) => name.startsWith("usage-scan-cache"))
              .toSorted(),
            [SCAN_CACHE_FILE_NAME, `${SCAN_CACHE_FILE_NAME}.active`],
          );
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-cache-upgrade-test",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
                  input_cost_per_token_priority: 0,
                  output_cost_per_token_priority: 2,
                  input_cost_per_token_ultrafast: 0,
                  output_cost_per_token_ultrafast: 6,
                },
              },
            }),
          ),
        );
      }),
  );

  it.effect("preserves saved tokens, costs and sessions after transcript cleanup and restart", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const alias = NodePath.join(home, "claude-alias");
      yield* Effect.promise(() =>
        NodeFSP.symlink(NodePath.join(home, "claude"), alias, "junction"),
      );
      const content = claudeLine(1, 5);
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, content));
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 5);
        assert.isAbove(first.buckets[0]?.costUsd ?? 0, 0);

        yield* Effect.promise(() => NodeFSP.rm(transcript));
        const deleted = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(deleted.buckets, first.buckets);
        assert.deepStrictEqual(deleted.sources, first.sources);

        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        const restored = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, first.buckets);
        assert.deepStrictEqual(restored.sources, first.sources);

        yield* Effect.promise(() => NodeFSP.writeFile(transcript + ".jsonl", content));
        const moved = yield* restarted.readSummary(WINDOW);
        assert.deepStrictEqual(moved.buckets, first.buckets);
        assert.strictEqual(moved.sources[0]?.distinctSessions, 1);
        yield* restarted.awaitPersisted;

        const replacementProjects = NodePath.join(home, "replacement-projects");
        yield* Effect.promise(() => NodeFSP.mkdir(replacementProjects));
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
        );
        const afterRootCleanup = yield* UsageService.make;
        const missingRoot = yield* afterRootCleanup.readSummary(WINDOW);
        assert.deepStrictEqual(missingRoot.buckets, first.buckets);
        assert.strictEqual(missingRoot.sources[0]?.distinctSessions, 1);
        assert.strictEqual(missingRoot.sources[0]?.status, "ok");
        assert.deepStrictEqual(missingRoot.sources[0]?.fingerprint, first.sources[0]?.fingerprint);
        yield* Effect.promise(async () => {
          const projects = NodePath.join(home, "claude", "projects");
          await NodeFSP.rename(replacementProjects, projects);
          await NodeFSP.writeFile(NodePath.join(projects, "new.jsonl"), claudeLine(2, 7));
        });
        const recreated = yield* afterRootCleanup.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(recreated), 12);
        assert.deepStrictEqual(recreated.sources[0]?.fingerprint, first.sources[0]?.fingerprint);

        const merged = mergeUsage(
          [
            {
              environmentId: EnvironmentId.make("cleanup-test"),
              label: "test",
              summary: recreated,
            },
            {
              environmentId: EnvironmentId.make("other-environment"),
              label: "before cleanup",
              summary: first,
            },
          ],
          missingRoot.contractVersion,
        );
        assert.strictEqual(merged.outputTokens, 12);
        assert.strictEqual(merged.sessions, 1);
        assert.strictEqual(merged.costUsd, recreated.buckets[0]?.costUsd);

        const outsideWindow = yield* restarted.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
        });
        assert.deepStrictEqual(outsideWindow.buckets, []);
        assert.strictEqual(outsideWindow.sources[0]?.distinctSessions, 0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-cleanup-test",
            home,
            settings: {
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: alias },
                },
              },
            },
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
            },
          }),
        ),
      );
    }),
  );

  it.effect.each([
    { label: "the default 92 days", retention: undefined, expected: 1 },
    { label: "unlimited", retention: "unlimited" as const, expected: 15 },
  ])(
    "retains deleted transcripts according to $label across restart and settings changes",
    ({ retention, expected }) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const now = Date.parse("2026-08-02T12:00:00Z");
        yield* TestClock.setTime(now);
        const window = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
        const files = [92, 93, 180, 730].map((days, index) => ({
          path: `${transcript}-${index}.jsonl`,
          timestamp: now - days * 86400000,
          content: claudeLine(index, 2 ** index).replace(
            "2026-08-01T10:00:00Z",
            DateTime.formatIso(DateTime.makeUnsafe(now - days * 86400000)),
          ),
        }));
        yield* Effect.promise(async () => {
          for (const file of files) {
            await NodeFSP.writeFile(file.path, file.content);
            await NodeFSP.utimes(file.path, file.timestamp / 1000, file.timestamp / 1000);
          }
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(window);
          assert.strictEqual(totalOutputTokens(first), 15);
          yield* service.awaitPersisted;
          yield* Effect.promise(() => Promise.all(files.map((file) => NodeFSP.rm(file.path))));
          const restarted = yield* UsageService.make;
          const saved = yield* restarted.readSummary(window);
          assert.strictEqual(totalOutputTokens(saved), expected);
          assert.deepStrictEqual(saved.sources[0]?.fingerprint, first.sources[0]?.fingerprint);
          const narrow = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(narrow), 0);
          assert.strictEqual(narrow.sources[0]?.distinctSessions, 0);

          const config = yield* ServerSettings.ServerSettingsService;
          yield* config.updateSettings({ usageHistoryRetentionDays: 1 });
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(window)), 0);
          yield* restarted.awaitPersisted;
          yield* config.updateSettings({ usageHistoryRetentionDays: "unlimited" });
          const afterPruning = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* afterPruning.readSummary(window)), 0);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-retention",
              home,
              settings: {
                ...settings,
                ...(retention === undefined ? {} : { usageHistoryRetentionDays: retention }),
              },
            }),
          ),
        );
      }),
  );

  it.effect.each(["network", "http", "invalidJson", "empty"] as const)(
    "recovers pricing through the GitHub API after a %s failure",
    (failure) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const requests: HttpClientRequest.HttpClientRequest[] = [];
        const ratesDocument = {
          "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
        };
        const serviceLayer = layerService({
          prefix: `usage-service-rates-fallback-${failure}-test`,
          home,
          settings,
          onRatesFetch: (request) => requests.push(request),
          ratesResponse: (request) => {
            if (request.url.startsWith("https://api.github.com/")) {
              return Effect.succeed(Response.json(ratesDocument));
            }
            if (failure === "network") {
              return Effect.fail(
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({
                    request,
                    cause: new Error("getaddrinfo ENOTFOUND raw.githubusercontent.com"),
                  }),
                }),
              );
            }
            return Effect.succeed(
              failure === "invalidJson"
                ? new Response("not JSON")
                : Response.json({}, { status: failure === "http" ? 503 : 200 }),
            );
          },
        });
        const service = yield* UsageService.make.pipe(Effect.provide(serviceLayer));

        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(summary.pricing.status, "fresh");
        assert.strictEqual(summary.pricing.knownModels, 1);
        assert.closeTo(summary.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);
        assert.deepStrictEqual(
          requests.map((request) => request.url),
          [
            "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
            "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main",
          ],
        );
        assert.strictEqual(requests[1]?.headers.accept, "application/vnd.github.raw+json");

        const restarted = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
        const cached = yield* restarted.readSummary(WINDOW);
        assert.strictEqual(cached.pricing.status, "cached");
        assert.deepStrictEqual(cached.buckets, summary.buckets);
        assert.strictEqual(requests.length, 2);
      }),
  );

  it.effect("does not orphan an in-flight scan when its first caller is interrupted", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-interruption-test", home, settings })),
      );

      let orphanedAt: number | undefined;
      // oxlint-disable-next-line t3code/no-polling-loop-in-tests -- Fixed-count scheduler interruption matrix; each iteration exercises a different interruption point.
      for (let interruptAt = 1; interruptAt <= 31; interruptAt += 1) {
        const tasks: Array<() => void> = [];
        const dispatcher: Scheduler.SchedulerDispatcher = {
          scheduleTask: (task) => tasks.push(task),
          flush: () => {
            let task: (() => void) | undefined;
            while ((task = tasks.shift()) !== undefined) task();
          },
        };

        let requestFiber: Fiber.Fiber<unknown, unknown> | undefined;
        let requestChecks = 0;
        const scheduler: Scheduler.Scheduler = {
          executionMode: "async",
          makeDispatcher: () => dispatcher,
          shouldYield: (fiber) => {
            if (fiber !== requestFiber) return false;
            requestChecks += 1;
            if (requestChecks !== interruptAt) return false;
            fiber.interruptUnsafe();
            return true;
          },
        };

        const input: UsageSummaryInput = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-09-01"),
          untilDay: UsageDay.make(`2026-08-${String(interruptAt).padStart(2, "0")}`),
        };
        const first = yield* service
          .readSummary(input)
          .pipe(
            Effect.exit,
            Effect.provideService(Scheduler.Scheduler, scheduler),
            Effect.forkChild,
          );
        requestFiber = first;
        yield* Effect.yieldNow;
        dispatcher.flush();

        const second = yield* service.readSummary(input).pipe(
          Effect.match({
            onFailure: (error) => error.reason,
            onSuccess: () => "success" as const,
          }),
          Effect.provideService(Scheduler.Scheduler, scheduler),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        dispatcher.flush();
        const secondExit = second.pollUnsafe();
        if (secondExit === undefined) {
          second.interruptUnsafe();
          orphanedAt = interruptAt;
          break;
        }
        if (Exit.isFailure(secondExit)) {
          assert.fail("the matching request fiber was interrupted");
        }
        assert.strictEqual(secondExit.value, "invalidWindow");
      }

      assert.isUndefined(
        orphanedAt,
        `interruption left the next matching request pending at scheduler check ${orphanedAt}`,
      );
    }),
  );

  it.effect(
    "reuses fresh superset scans and cached summaries under maxStaleMs while bypassing them on explicit refresh",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        const earlier = NodePath.join(NodePath.dirname(transcript), "earlier.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(earlier, claudeLine(1, 5));
          await NodeFSP.writeFile(
            transcript,
            claudeLine(2, 7).replace("2026-08-01T10:00:00Z", "2026-08-02T12:00:00Z"),
          );
        });
        const maxStaleThreadId = ThreadId.make("max-stale-thread");
        const maxStaleProjection = {
          getThreadRecords: ((threadId: ThreadId) =>
            threadId === maxStaleThreadId
              ? Effect.succeed({
                  thread: { createdAt: DateTime.makeUnsafe("2026-08-01T09:00:00Z") },
                  runs: [],
                  providerThreads: [
                    {
                      appThreadId: maxStaleThreadId,
                      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                      nativeThreadRef: {
                        driver: ProviderDriverKind.make("claudeAgent"),
                        nativeId: "thread-session",
                        strength: "strong" as const,
                      },
                    },
                  ],
                  subagents: [],
                  attempts: [],
                  contextTransfers: [],
                })
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
                )) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
          listMessagesSentBy: () => Effect.succeed([]),
        };
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-max-stale",
              home,
              settings,
              projectionStore: maxStaleProjection,
            }),
          ),
        );

        const wide = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(wide), 12);

        // Append new usage on disk; a maxStaleMs read reuses the fresh scan without walking disk.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            claudeLine(3, 9).replace("2026-08-01T10:00:00Z", "2026-08-02T13:00:00Z"),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const cachedWide = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(totalOutputTokens(cachedWide), 12);
        // A reused answer keeps its scan time, so a newer scan of the same directory still wins a merge.
        assert.strictEqual(cachedWide.readAt, wide.readAt);

        // Narrower window reuses the fresh wide scan's cached files and pre-aggregated rollups.
        const narrow = yield* service.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
          untilDay: UsageDay.make("2026-08-02"),
          maxStaleMs: 60_000,
        });
        assert.strictEqual(totalOutputTokens(narrow), 7);
        assert.strictEqual(Date.parse(narrow.readAt), Date.parse(wide.readAt));

        // Explicit refresh (no maxStaleMs) scans disk immediately and sees the new record.
        const refreshed = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(refreshed), 21);

        // Once maxStaleMs expires, stale reuse stops and a fresh scan runs again.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            claudeLine(4, 4).replace("2026-08-01T10:00:00Z", "2026-08-02T14:00:00Z"),
          ),
        );
        yield* TestClock.adjust("65 seconds");
        const expired = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(totalOutputTokens(expired), 25);

        // Whole-window BEFORE thread request: scoped maxStaleMs bypasses summaryCache without evicting it.
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            claudeLine(5, 6, "claude-fable-5", "thread-session").replace(
              "2026-08-01T10:00:00Z",
              "2026-08-02T14:30:00Z",
            ),
          ),
        );
        const wholeBefore = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(wholeBefore), 31);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(
            transcript,
            claudeLine(6, 9).replace("2026-08-01T10:00:00Z", "2026-08-02T14:40:00Z"),
          ),
        );
        yield* TestClock.adjust("10 seconds");
        const scopedAfterWhole = yield* service.readSummary({
          ...WINDOW,
          threadId: maxStaleThreadId,
          maxStaleMs: 60_000,
        });
        assert.strictEqual(totalOutputTokens(scopedAfterWhole), 6);
        const wholeStillCached = yield* service.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
        assert.strictEqual(totalOutputTokens(wholeStillCached), 31);

        // Whole-window AFTER thread request: thread request does not populate summaryCache, so
        // a following unscoped maxStaleMs read computes the whole window from shared parsed records.
        yield* Effect.gen(function* () {
          const serviceAfterThread = yield* UsageService.make;
          const scopedFirst = yield* serviceAfterThread.readSummary({
            ...WINDOW,
            threadId: maxStaleThreadId,
            maxStaleMs: 60_000,
          });
          assert.strictEqual(totalOutputTokens(scopedFirst), 6);

          yield* Effect.promise(() =>
            NodeFSP.appendFile(
              transcript,
              claudeLine(7, 4).replace("2026-08-01T10:00:00Z", "2026-08-02T14:50:00Z"),
            ),
          );
          yield* TestClock.adjust("10 seconds");
          const wholeAfterThread = yield* serviceAfterThread.readSummary({
            ...WINDOW,
            maxStaleMs: 60_000,
          });
          assert.strictEqual(totalOutputTokens(wholeAfterThread), 40);
          assert.strictEqual(totalOutputTokens(yield* serviceAfterThread.readSummary(WINDOW)), 44);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-max-stale-after-thread",
              home,
              settings,
              projectionStore: maxStaleProjection,
            }),
          ),
        );
      }),
  );

  it.effect(
    "refreshes stale cached LiteLLM rates in the background without blocking readSummary",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, claudeLine(1, 5, "claude-fable-5")),
        );
        const releaseFetch = yield* Deferred.make<void>();
        const fetchStarted = yield* Deferred.make<void>();
        let fetchCount = 0;
        const serviceLayer = layerService({
          prefix: "usage-service-bg-rates",
          home,
          settings,
          ratesResponse: () => {
            fetchCount += 1;
            if (fetchCount === 1) {
              return Effect.succeed(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
                }),
              );
            }
            return Deferred.succeed(fetchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFetch)),
              Effect.as(
                Response.json({
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                }),
              ),
            );
          },
        });

        const first = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
        const initial = yield* first.readSummary(WINDOW);
        assert.strictEqual(initial.pricing.status, "fresh");
        assert.closeTo(initial.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        // Advance past the 24h TTL: the next scan answers immediately with cached rates while
        // the slow network refresh completes in the background.
        yield* TestClock.adjust(Duration.hours(25));
        const stale = yield* first.readSummary(WINDOW);
        assert.strictEqual(stale.pricing.status, "cached");
        assert.closeTo(stale.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.await(fetchStarted);
        // A concurrent read while the background fetch holds ratesLock also answers immediately
        // with cached rates instead of blocking on the slow HTTP request.
        const concurrent = yield* first.readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-01"),
        });
        assert.strictEqual(concurrent.pricing.status, "cached");
        assert.closeTo(concurrent.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);

        yield* Deferred.succeed(releaseFetch, undefined);
        // Waiting on refreshRates synchronizes on ratesLock without triggering a third HTTP fetch.
        const refreshedPricing = yield* first.refreshRates;
        assert.strictEqual(refreshedPricing.status, "fresh");
        assert.strictEqual(fetchCount, 2);
        const after = yield* first.readSummary(WINDOW);
        assert.strictEqual(after.pricing.status, "fresh");
        assert.closeTo(after.buckets[0]?.costUsd ?? -1, 0.0007, 1e-12);
      }),
  );

  it.effect(
    "matches exact aggregation with pre-aggregated daily rollups across duplicates, aliases, overrides, filters, and malformed lines",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-09-05T12:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        const dir = NodePath.dirname(transcript);
        const dupFile = NodePath.join(dir, "dup.jsonl");
        const isolatedFile = NodePath.join(dir, "isolated.jsonl");
        const malformedFile = NodePath.join(dir, "malformed.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 5, "model-a"));
          await NodeFSP.writeFile(
            dupFile,
            claudeLine(1, 8, "model-a") + claudeLine(2, 3, "model-b"),
          );
          await NodeFSP.writeFile(
            isolatedFile,
            claudeLine(10, 11, "model-alias") + claudeLine(11, 4, "model-b"),
          );
          await NodeFSP.writeFile(malformedFile, "{bad json\n" + claudeLine(12, 2, "model-a"));
        });
        const configuredSettings = {
          ...settings,
          usageModelAliases: { "model-alias": "model-a" },
          usagePriceOverrides: {
            "model-a": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 4 },
            "model-b": { inputCostPerMillionTokens: 1, outputCostPerMillionTokens: 2 },
          },
        };
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-rollup-equivalence",
              home,
              settings: configuredSettings,
            }),
          ),
        );

        const full = yield* service.readSummary(WINDOW);
        const filtered = yield* service.readSummary({
          ...WINDOW,
          modelFilter: { exclude: [{ model: "model-b" }] },
        });
        // Re-reading exercises the cached PreAggregatedFileRollup path on isolated files.
        const secondFull = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(secondFull.buckets, full.buckets);
        assert.deepStrictEqual(
          secondFull.sources.map((s) => [
            s.scannedFiles,
            s.skippedFiles,
            s.malformedRecords,
            s.distinctSessions,
          ]),
          full.sources.map((s) => [
            s.scannedFiles,
            s.skippedFiles,
            s.malformedRecords,
            s.distinctSessions,
          ]),
        );
        // Cross-file duplicate msg-1 merged max(5, 8) = 8; total = 8 + 3 + 11 + 4 + 2 = 28.
        assert.strictEqual(totalOutputTokens(full), 28);
        // model-a: 30 in * $2/1M + 21 out * $4/1M = 0.000144; model-b: 20 in * $1/1M + 7 out * $2/1M = 0.000034.
        assert.closeTo(
          full.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
          0.000178,
          1e-12,
        );
        assert.strictEqual(
          full.sources.find((source) => source.fingerprint.provider === "claude")?.distinctSessions,
          1,
        );
        // Filtered excludes model-b (3 + 4 = 7), keeping 8 + 11 + 2 = 21 and cost 0.000144.
        assert.strictEqual(totalOutputTokens(filtered), 21);
        assert.closeTo(
          filtered.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
          0.000144,
          1e-12,
        );
      }),
  );

  it.effect(
    "answers cold provisional reads from the persisted summary snapshot, omits secrets from its cache key, and invalidates it when rates change",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const secretToken = "sk-ant-super-secret-usage-test-token";
        const cursorSecret = "cur_live_secret_account_key_1";
        const mcpSecret = "mcp-header-super-secret-value";
        const piSessionDir = NodePath.join(home, "pi-custom-sessions");
        const settingsWithSecrets = {
          ...settings,
          providerInstances: {
            ...settings.providerInstances,
            [ProviderInstanceId.make("claudeAgent")]: {
              ...settings.providerInstances[ProviderInstanceId.make("claudeAgent")],
              environment: [
                { name: "ANTHROPIC_API_KEY", value: secretToken, sensitive: true },
                { name: "UNMARKED_SECRET_TOKEN", value: "unmarked-secret-token", sensitive: false },
                {
                  name: "CLAUDE_CONFIG_DIR",
                  value: NodePath.join(home, "claude"),
                  sensitive: false,
                },
              ],
            },
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              config: { launchArgs: `--session-dir ${piSessionDir} --no-mcp` },
            },
            [ProviderInstanceId.make("cursor")]: {
              driver: ProviderDriverKind.make("cursor"),
              enabled: false,
              environment: [{ name: "CURSOR_API_KEY", value: cursorSecret, sensitive: true }],
            },
          },
          mcpServers: {
            secretServer: {
              enabled: true,
              transport: {
                type: "stdio" as const,
                command: "node",
                args: [],
                env: [{ name: "MCP_SECRET_TOKEN", value: mcpSecret, sensitive: true }],
              },
            },
          },
        };
        const serviceLayer = layerService({
          prefix: "usage-service-persisted-summary",
          home,
          settings: settingsWithSecrets,
          ratesDocument: {
            "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
          },
        });

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const initial = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(initial), 5);
          yield* service.awaitPersisted;

          const { stateDir } = yield* ServerConfig.ServerConfig;
          const summaryPath = NodePath.join(stateDir, "usage-summary-cache-v1.json");
          const fileSystem = yield* FileSystem.FileSystem;
          assert.isTrue(yield* fileSystem.exists(summaryPath));
          const persistedText = yield* fileSystem.readFileString(summaryPath);
          assert.notInclude(persistedText, secretToken);
          assert.notInclude(persistedText, "unmarked-secret-token");
          assert.notInclude(persistedText, cursorSecret);
          assert.notInclude(persistedText, mcpSecret);
          assert.notInclude(persistedText, "--no-mcp");
          assert.include(persistedText, piSessionDir);
          assert.include(persistedText, "sha256:");

          // Restart serves provisional directly from usage-summary-cache-v1.json with refreshing: true.
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 9)));
          const restarted = yield* UsageService.make;
          const fast = yield* restarted.readSummary({ ...WINDOW, provisional: true });
          assert.strictEqual(totalOutputTokens(fast), 5);
          assert.strictEqual(
            fast.sources.find((source) => source.fingerprint.provider === "claude")?.refreshing,
            true,
          );

          // Changing usage-model-rates.json invalidates the persisted summary snapshot.
          const ratesPath = NodePath.join(stateDir, "usage-model-rates.json");
          const fetchedAtMs = yield* Clock.currentTimeMillis;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              ratesPath,
              JSON.stringify({
                fetchedAtMs,
                document: {
                  "claude-fable-5": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
                },
              }),
            ),
          );
          const repriced = yield* UsageService.make;
          const savedRepriced = yield* repriced.readSummary({ ...WINDOW, provisional: true });
          assert.strictEqual(totalOutputTokens(savedRepriced), 5);
          assert.closeTo(savedRepriced.buckets[0]?.costUsd ?? -1, 10 * 2e-5 + 5 * 1e-4, 1e-12);
        }).pipe(Effect.scoped, Effect.provide(serviceLayer));

        // Restart/provisional saved summary cache isolation in both startup orders on a mixed-session file.
        const scopedThreadId = ThreadId.make("persisted-summary-thread");
        const scopedProjection = {
          getThreadRecords: ((threadId: ThreadId) =>
            threadId === scopedThreadId
              ? Effect.succeed({
                  thread: { createdAt: DateTime.makeUnsafe("2026-08-01T09:00:00Z") },
                  runs: [],
                  providerThreads: [
                    {
                      appThreadId: scopedThreadId,
                      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
                      nativeThreadRef: {
                        driver: ProviderDriverKind.make("claudeAgent"),
                        nativeId: "session-1",
                        strength: "strong" as const,
                      },
                    },
                  ],
                  subagents: [],
                  attempts: [],
                  contextTransfers: [],
                })
              : Effect.fail(
                  new ProjectionStore.ProjectionStoreThreadNotFoundError({ threadId }),
                )) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
          listMessagesSentBy: () => Effect.succeed([]),
        };
        for (const order of ["unscoped-first", "scoped-first"] as const) {
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              transcript,
              claudeLine(1, 5, "claude-fable-5", "session-1") +
                claudeLine(2, 7, "claude-fable-5", "session-2"),
            ),
          );
          yield* Effect.gen(function* () {
            const seed = yield* UsageService.make;
            assert.strictEqual(totalOutputTokens(yield* seed.readSummary(WINDOW)), 12);
            yield* seed.awaitPersisted;

            yield* Effect.promise(() =>
              NodeFSP.appendFile(transcript, claudeLine(3, 9, "claude-fable-5", "session-2")),
            );
            const restarted = yield* UsageService.make;
            if (order === "unscoped-first") {
              const unscopedFast = yield* restarted.readSummary({ ...WINDOW, provisional: true });
              assert.strictEqual(totalOutputTokens(unscopedFast), 12);
              assert.isTrue(
                unscopedFast.sources.find((s) => s.fingerprint.provider === "claude")?.refreshing,
              );
              const scopedFast = yield* restarted.readSummary({
                ...WINDOW,
                provisional: true,
                threadId: scopedThreadId,
              });
              assert.strictEqual(totalOutputTokens(scopedFast), 5);
              assert.isTrue(
                scopedFast.sources.find((s) => s.fingerprint.provider === "claude")?.refreshing,
              );
              assert.strictEqual(
                totalOutputTokens(
                  yield* restarted.readSummary({ ...WINDOW, threadId: scopedThreadId }),
                ),
                5,
              );
              assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 21);
            } else {
              const scopedFirst = yield* restarted.readSummary({
                ...WINDOW,
                provisional: true,
                threadId: scopedThreadId,
              });
              assert.strictEqual(totalOutputTokens(scopedFirst), 5);
              assert.isTrue(
                scopedFirst.sources.find((s) => s.fingerprint.provider === "claude")?.refreshing,
              );
              const unscopedAfter = yield* restarted.readSummary({ ...WINDOW, provisional: true });
              assert.strictEqual(totalOutputTokens(unscopedAfter), 12);
              assert.isTrue(
                unscopedAfter.sources.find((s) => s.fingerprint.provider === "claude")?.refreshing,
              );
              yield* restarted.awaitPersisted;

              const restartedAgain = yield* UsageService.make;
              const unscopedPersisted = yield* restartedAgain.readSummary({
                ...WINDOW,
                provisional: true,
              });
              assert.strictEqual(totalOutputTokens(unscopedPersisted), 12);
              assert.strictEqual(totalOutputTokens(yield* restartedAgain.readSummary(WINDOW)), 21);
            }
          }).pipe(
            Effect.scoped,
            Effect.provide(
              layerService({
                prefix: `usage-service-persisted-summary-${order}`,
                home,
                settings,
                ratesDocument: {
                  "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
                },
                projectionStore: scopedProjection,
              }),
            ),
          );
        }
      }),
  );

  it.effect(
    "keeps distinct maxStaleMs bounds separate and preserves usage when two providers share a directory",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        const sharedDir = NodePath.join(home, "claude", "projects");
        const piTranscript = NodePath.join(sharedDir, "proj", "pi-session.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 5));
          await NodeFSP.writeFile(
            piTranscript,
            [
              { type: "session", id: "pi-session" },
              {
                type: "message",
                id: "pi-msg-1",
                timestamp: "2026-08-01T10:00:00Z",
                message: {
                  role: "assistant",
                  provider: "anthropic",
                  model: "claude-fable-5",
                  usage: { input: 10, output: 11 },
                },
              },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
        });
        const sharedSettings = {
          ...withDefaultInstances(settings, "pi"),
          providerInstances: {
            ...withDefaultInstances(settings, "pi").providerInstances,
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_SESSION_DIR", value: sharedDir, sensitive: false },
              ],
            },
          },
        };
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-max-stale-shared-dir",
              home,
              settings: sharedSettings,
            }),
          ),
        );

        const initial = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(initial), 16);

        // Append a new Claude record and advance 10s:
        // - maxStaleMs: 60_000 reuses the fresh scan for the wide summary (still includes both providers!)
        // - maxStaleMs: 1_000 is stricter than 10s and MUST NOT coalesce with the 60_000 scan.
        yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 9)));
        yield* TestClock.adjust("10 seconds");
        const [relaxed, strict] = yield* Effect.all(
          [
            service.readSummary({ ...WINDOW, maxStaleMs: 60_000 }),
            service.readSummary({ ...WINDOW, maxStaleMs: 1_000 }),
          ],
          { concurrency: "unbounded" },
        );
        assert.strictEqual(totalOutputTokens(relaxed), 16);
        assert.strictEqual(totalOutputTokens(strict), 25);
        assert.isTrue(
          strict.buckets.some((bucket) => bucket.provider === "claude"),
          "Claude usage must remain present when sharing a directory with Pi",
        );
        assert.isTrue(
          strict.buckets.some((bucket) => bucket.provider === "pi"),
          "Pi usage must remain present when sharing a directory with Claude",
        );
      }),
  );

  it.effect(
    "returns a deterministic revision, omits buckets on matching ifRevision, coalesces conditional and plain scans, and works with maxStaleMs",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T15:00:00Z"));
        const { transcript, home, settings } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.isString(first.revision);
          assert.isUndefined(first.notModified);
          assert.isAbove(first.buckets.length, 0);

          const unchanged = yield* service.readSummary({
            ...WINDOW,
            ifRevision: first.revision,
          });
          assert.strictEqual(unchanged.revision, first.revision);
          assert.strictEqual(unchanged.notModified, true);
          assert.deepStrictEqual(unchanged.buckets, []);
          assert.isAbove(unchanged.sources.length, 0);

          const [conditionalConcurrent, plainConcurrent] = yield* Effect.all(
            [
              service.readSummary({ ...WINDOW, ifRevision: first.revision }),
              service.readSummary(WINDOW),
            ],
            { concurrency: "unbounded" },
          );
          assert.strictEqual(conditionalConcurrent.notModified, true);
          assert.deepStrictEqual(conditionalConcurrent.buckets, []);
          assert.isUndefined(plainConcurrent.notModified);
          assert.deepStrictEqual(plainConcurrent.buckets, first.buckets);

          // Cached summary reuse under maxStaleMs preserves revision and honors ifRevision.
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 15)));
          yield* TestClock.adjust("10 seconds");
          const staleNotModified = yield* service.readSummary({
            ...WINDOW,
            maxStaleMs: 60_000,
            ifRevision: first.revision,
          });
          assert.strictEqual(staleNotModified.revision, first.revision);
          assert.strictEqual(staleNotModified.notModified, true);
          assert.deepStrictEqual(staleNotModified.buckets, []);

          // Explicit fresh read (no maxStaleMs) sees the new disk record and returns full buckets.
          const changed = yield* service.readSummary({
            ...WINDOW,
            ifRevision: first.revision,
          });
          assert.isString(changed.revision);
          assert.notStrictEqual(changed.revision, first.revision);
          assert.isUndefined(changed.notModified);
          assert.isAbove(changed.buckets.length, 0);
          assert.strictEqual(totalOutputTokens(changed), 20);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-service-revision-test", home, settings })),
        );
      }),
  );
});
