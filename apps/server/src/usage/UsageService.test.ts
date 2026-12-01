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
import { DESKTOP_HOST_SCOPE_ENV, physicalSourceIdOf } from "./usageTranscriptReader.ts";
import * as MuseSdk from "../../../../packages/provider-muse/src/server/sdk.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import { makeScanCacheWriter, SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";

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
const NARROW_WINDOW_MTIME = Date.parse("2026-09-01T10:00:00Z") / 1000;
const NARROW_WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-09-01"),
  untilDay: UsageDay.make("2026-09-02"),
};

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
    events: [] as { readonly timestampMs: number; readonly outputTokens: number }[],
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
        .map(({ timestampMs, outputTokens }): UsageRecord => {
          const key = `${timestampMs}:${outputTokens}`;
          const occurrence = occurrences.get(key) ?? 0;
          occurrences.set(key, occurrence + 1);
          return {
            provider: "cursor",
            timestampMs,
            model: "claude-fable-5",
            sessionId: "conversation-1",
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

function cursorSources(summary: { readonly sources: readonly UsageSource[] }) {
  return summary.sources.filter((source) => source.fingerprint.provider === "cursor");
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

  it.effect("leaves ambiguous, mismatched, and missing V2 evidence unresolved", () =>
    Effect.gen(function* () {
      for (const id of [
        "valid",
        "duplicate-model",
        "duplicate-session",
        "imported",
        "v1-event",
        "queued",
        "missing-selection",
      ]) {
        yield* seedCodexHistory({ id });
      }
      yield* seedCodexHistory({
        id: "second-model",
        nativeTurnId: "duplicate-model",
        model: "other-model",
      });
      yield* seedCodexHistory({
        id: "second-session",
        nativeTurnId: "duplicate-session",
        sessionId: "other-session",
      });
      yield* seedCodexHistory({ id: "wrong-model", model: "other-model" });
      yield* seedCodexHistory({ id: "wrong-session", sessionId: "other-session" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`UPDATE orchestration_v2_projection_provider_turns
        SET run_attempt_id = NULL WHERE provider_turn_id = 'turn-imported'`;
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE attempt_id = 'attempt-imported'`;
      yield* sql`UPDATE orchestration_events SET application_event_version = 1
        WHERE stream_id = 'thread-v1-event'`;
      yield* sql`UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.status', 'queued')
        WHERE stream_id = 'thread-queued'`;
      yield* sql`UPDATE orchestration_events
        SET payload_json = json_remove(payload_json, '$.modelSelection')
        WHERE event_id = 'event-missing-selection-2'`;
      const requests = [
        "valid",
        "duplicate-model",
        "duplicate-session",
        "wrong-model",
        "wrong-session",
        "missing-turn",
        "imported",
        "v1-event",
        "queued",
        "missing-selection",
      ].map(request);
      const history = yield* CodexUsageHistory.CodexUsageHistory;
      const resolved = yield* history.resolve(requests);
      assert.deepStrictEqual([...resolved], [[requests[0], "fast"]]);
    }).pipe(Effect.provide(historyLayer)),
  );

  it.effect(
    "reports SQL failures through the typed channel and can resolve again after repair",
    () =>
      Effect.gen(function* () {
        yield* seedCodexHistory({ id: "retry" });
        const history = yield* CodexUsageHistory.CodexUsageHistory;
        const sql = yield* SqlClient.SqlClient;
        const input = request("retry");
        yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
        const error = yield* Effect.flip(history.resolve([input]));
        assert.instanceOf(error, CodexUsageHistory.CodexUsageHistoryReadError);
        assert.strictEqual(error.requestedTurnCount, 1);
        yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
        assert.strictEqual((yield* history.resolve([input])).get(input), "fast");
      }).pipe(Effect.provide(historyLayer)),
  );
});

describe("UsageService", () => {
  it.effect("keeps pricing metadata paired with the rates used during a concurrent refresh", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(sessions, "session.jsonl"),
          [
            { type: "session_meta", payload: { id: "session", model_provider: "openai" } },
            { type: "turn_context", payload: { model: "gpt-6-astra", turn_id: "turn" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 0, output_tokens: 1 } },
              },
            },
          ]
            .map((record) => encodeUnknownJsonString(record))
            .join("\n") + "\n",
        );
      });
      let rate = 0;
      yield* Effect.gen(function* () {
        const resolving = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const service = yield* UsageService.make.pipe(
          Effect.provideService(CodexUsageHistory.CodexUsageHistory, {
            resolve: () =>
              Deferred.succeed(resolving, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(new Map()),
              ),
          }),
        );
        const initialPricing = yield* service.refreshRates;
        yield* TestClock.adjust(61_000);
        const pending = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(resolving);
        yield* service.refreshRates;
        yield* Deferred.succeed(release, undefined);
        const original = yield* Fiber.join(pending);
        assert.strictEqual(original.buckets[0]?.costUsd, 1);
        assert.strictEqual(original.pricing.fetchedAt, initialPricing.fetchedAt);
        const updated = yield* service.readSummary(WINDOW);
        assert.strictEqual(updated.buckets[0]?.costUsd, 2);
        assert.notStrictEqual(updated.pricing.fetchedAt, initialPricing.fetchedAt);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "concurrent-rates",
            home,
            settings,
            ratesResponse: () =>
              Effect.succeed(
                Response.json({
                  "gpt-6-astra": { input_cost_per_token: 0, output_cost_per_token: ++rate },
                }),
              ),
          }),
        ),
      );
    }).pipe(Effect.scoped),
  );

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

  it.effect("keeps the first host identity across recreation and explicit override removal", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      for (const [hostname, override, expected] of [
        ["container-a", undefined, "container-a"],
        ["container-b", undefined, "container-a"],
        ["container-c", "physical-host", "physical-host"],
        ["container-d", undefined, "container-a"],
      ] as const) {
        const summary = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* service.readSummary(WINDOW);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-host-id",
              home,
              settings,
              hostname,
              environment: override === undefined ? {} : { T3CODE_HOST_ID: override },
            }),
          ),
        );
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, expected);
      }
    }),
  );

  it.effect("concurrent initialization keeps one host identity across service recreation", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      const prefix = "usage-host-id-race";
      const hostIdPath = NodePath.join(home, prefix, "usage-host-id");
      const bothRead = yield* Deferred.make<void>();
      let reads = 0;
      const summaries = yield* Effect.forEach(
        ["container-a", "container-b"],
        (hostname) =>
          Effect.gen(function* () {
            const fileSystem = yield* FileSystem.FileSystem;
            let firstRead = true;
            const service = yield* UsageService.make.pipe(
              Effect.provideService(FileSystem.FileSystem, {
                ...fileSystem,
                readFileString: (path, encoding) =>
                  Effect.gen(function* () {
                    if (path !== hostIdPath || !firstRead) {
                      return yield* fileSystem.readFileString(path, encoding);
                    }
                    firstRead = false;
                    // Both instances observe the missing file before either can create it.
                    const result = yield* Effect.exit(fileSystem.readFileString(path, encoding));
                    reads += 1;
                    if (reads === 2) yield* Deferred.succeed(bothRead, undefined);
                    yield* Deferred.await(bothRead);
                    return yield* result;
                  }),
              }),
            );
            return yield* service.readSummary(WINDOW);
          }).pipe(
            Effect.scoped,
            Effect.provide(layerService({ prefix, home, settings, hostname })),
          ),
        { concurrency: "unbounded" },
      );
      const persisted = yield* Effect.promise(() => NodeFSP.readFile(hostIdPath, "utf8"));
      const hostId = persisted.trim();
      assert.include(["container-a", "container-b"], hostId);
      const restarted = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix, home, settings, hostname: "container-c" })),
      );
      for (const summary of [...summaries, restarted]) {
        const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
        assert.strictEqual(source?.fingerprint.hostId, hostId);
      }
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
    "keeps resolved Codex tiers when a grown pre-v15 cache entry re-parses without history",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rolloutPath = NodePath.join(sessions, "tier.jsonl");
        const context = (turn_id: string) => ({
          type: "turn_context",
          payload: { model: "gpt-6-astra", turn_id },
        });
        const usage = (output_tokens: number, total_output_tokens: number) => ({
          type: "event_msg",
          timestamp: "2026-08-01T10:00:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 0, output_tokens },
              total_token_usage: { input_tokens: 0, output_tokens: total_output_tokens },
            },
          },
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
            rolloutPath,
            lines([
              { type: "session_meta", payload: { id: "tier-session", model_provider: "openai" } },
              context("ultra-turn"),
              usage(1, 1),
              // An equal request at the same time, from a turn priced at the standard tier.
              context("standard-turn"),
              usage(1, 2),
            ]),
          );
        });
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          yield* seedCodexHistory({
            id: "ultra-turn",
            sessionId: "tier-session",
            options: [{ id: "serviceTier", value: "ultrafast" }],
          });
          yield* seedCodexHistory({ id: "standard-turn", sessionId: "tier-session", options: [] });
          const first = yield* UsageService.make;
          verify(yield* first.readSummary(WINDOW), 2, 7);
          yield* first.awaitPersisted;

          // Downgrade the saved cache to v14, whose clean Codex entries cannot resume.
          yield* Effect.promise(async () => {
            const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
            const document = JSON.parse(await NodeFSP.readFile(cachePath, "utf8"));
            await NodeFSP.rm(cachePath);
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "usage-scan-cache-v14.json"),
              encodeUnknownJsonString({ ...document, version: 14 }),
            );
            await NodeFSP.appendFile(rolloutPath, lines([context("later-turn"), usage(2, 4)]));
          });
          const sql = yield* SqlClient.SqlClient;
          yield* sql`ALTER TABLE orchestration_events RENAME TO unavailable_events`;
          const upgraded = yield* UsageService.make;
          verify(yield* upgraded.readSummary(WINDOW), 4, 9);
          yield* upgraded.awaitPersisted;
          const restarted = yield* UsageService.make;
          verify(yield* restarted.readSummary(WINDOW), 4, 9);
          yield* sql`ALTER TABLE unavailable_events RENAME TO orchestration_events`;
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-reparse-tier",
              home,
              settings,
              ratesDocument: {
                "gpt-6-astra": {
                  input_cost_per_token: 0,
                  output_cost_per_token: 1,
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

  it.effect("prices Pi usage mapped onto a Pi model at that model's rate", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const dir = NodePath.join(home, "pi", "sessions", "project");
      const message = (id: string, model: string) => ({
        type: "message",
        id,
        timestamp: "2026-08-01T10:00:00Z",
        message: {
          role: "assistant",
          provider: "anthropic",
          model,
          usage: { input: 10, output: 5 },
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(dir, "session.jsonl"),
          [
            { type: "session", id: "session" },
            message("released", "actual-model"),
            message("preview", "actual-model-preview"),
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n",
        );
      });
      const summary = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-pi-model-alias",
            home,
            ratesDocument: {
              "actual-model": { input_cost_per_token: 1, output_cost_per_token: 4 },
            },
            settings: {
              ...withDefaultInstances(settings, "pi"),
              usageModelAliases: { "anthropic/actual-model-preview": "anthropic/actual-model" },
            },
          }),
        ),
      );
      assert.deepStrictEqual(
        summary.buckets
          .filter((bucket) => bucket.provider === "pi")
          .map(({ model, records, unpricedRecords, costUsd, costSource }) => ({
            model,
            records,
            unpricedRecords,
            costUsd,
            costSource,
          })),
        [
          {
            model: "anthropic/actual-model",
            records: 2,
            unpricedRecords: 0,
            costUsd: 60,
            costSource: "modelPriced",
          },
        ],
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
      assert.deepStrictEqual(museSources(refreshed), [
        [NodePath.join(museHome, "sessions"), "ok", undefined],
      ]);
    }),
  );

  it.effect("identifies a transcript directory created after the server first read usage", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const scope = "0123456789abcdef0123456789abcdef";
      const dir = NodePath.join(home, "pi", "sessions");
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const piFingerprint = (summary: UsageSummary) =>
          summary.sources.find((source) => source.fingerprint.provider === "pi")?.fingerprint;
        const missing = piFingerprint(yield* service.readSummary(WINDOW));
        assert.strictEqual(missing?.resolvedHomePath, dir);
        assert.isUndefined(missing?.physicalSourceId);
        yield* Effect.promise(() => NodeFSP.mkdir(dir, { recursive: true }));
        assert.strictEqual(
          piFingerprint(yield* service.readSummary(WINDOW))?.physicalSourceId,
          physicalSourceIdOf(scope, yield* Effect.promise(() => NodeFSP.realpath(dir))),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-physical-source-created",
            home,
            settings: withDefaultInstances(settings, "pi"),
            // The native Windows server reads identity from realpath alone.
            platform: "win32",
            environment: { [DESKTOP_HOST_SCOPE_ENV]: scope },
          }),
        ),
      );
    }),
  );

  it.effect(
    "reports missing Pi history and skips malformed records without losing valid usage",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const missing = yield* service.readSummary(WINDOW);
          assert.strictEqual(
            missing.sources.find((source) => source.fingerprint.provider === "pi")?.status,
            "missing",
          );
          const dir = NodePath.join(home, "pi", "sessions");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(dir, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(dir, "session.jsonl"),
              [
                "{broken",
                "null",
                encodeUnknownJsonString({ type: "session", id: "valid" }),
                encodeUnknownJsonString({
                  type: "message",
                  id: "bad",
                  timestamp: "invalid",
                  message: {
                    role: "assistant",
                    provider: "openai",
                    model: "model",
                    usage: { input: 100 },
                  },
                }),
                encodeUnknownJsonString({
                  type: "message",
                  id: "valid",
                  timestamp: "2026-08-01T10:00:00Z",
                  message: {
                    role: "assistant",
                    provider: "openai",
                    model: "model",
                    usage: {
                      input: -1,
                      cacheRead: "100",
                      output: 7,
                      reasoning: 50,
                      cost: { total: -1 },
                    },
                  },
                }),
              ].join("\n") + "\n",
            );
          });
          const summary = yield* service.readSummary(WINDOW);
          const pi = summary.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(pi.length, 1);
          assert.strictEqual(pi[0] && totalTokens(pi[0].totals), 7);
          assert.strictEqual(pi[0]?.totals.reasoningTokens, 7);
          assert.strictEqual(pi[0]?.costSource, "unpriced");
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-pi-malformed",
              home,
              settings: withDefaultInstances(settings, "pi"),
            }),
          ),
        );
      }),
  );

  it.effect("discovers Pi history in its default home and directory overrides", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      for (const [agentDir, sessionDir, relativeDir, launchArgs, instanceHome, platform] of [
        [undefined, undefined, ".pi/agent/sessions", undefined],
        ["~/custom-pi", undefined, "custom-pi/sessions", undefined],
        ["~/ignored-pi", "~/custom-sessions", "custom-sessions", undefined],
        ["~/ignored-pi", NodePath.join(home, "absolute-sessions"), "absolute-sessions", undefined],
        ["~/ignored-pi", undefined, "launch-sessions", "--session-dir ~/launch-sessions"],
        [
          "~/ignored-pi",
          undefined,
          "instance-home /launch-sessions",
          "--session-dir ~/launch-sessions",
          "instance-home ",
        ],
        [
          "~/ignored-pi",
          undefined,
          "windows-profile/launch-sessions",
          "--session-dir ~/launch-sessions",
          "windows-profile",
          "win32",
        ],
        [undefined, undefined, "pi-home/.pi/agent/sessions", undefined, "pi-home"],
        ["~/custom-pi", undefined, "pi-agent-home/custom-pi/sessions", undefined, "pi-agent-home"],
        [
          "~/ignored-pi",
          "~/custom-sessions",
          "pi-session-home/custom-sessions",
          undefined,
          "pi-session-home",
        ],
      ] as const) {
        const dir = NodePath.join(home, relativeDir);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "session.jsonl"),
            [
              { type: "session", id: relativeDir },
              {
                type: "usage",
                id: "warm",
                timestamp: "2026-08-01T10:00:00Z",
                provider: "openai",
                model: "model",
                usage: { input: 7 },
              },
            ]
              .map((line) => encodeUnknownJsonString(line))
              .join("\n") + "\n",
          );
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const summary = yield* service.readSummary(WINDOW);
          const pi = summary.buckets.filter((bucket) => bucket.provider === "pi");
          assert.strictEqual(pi.length, 1);
          assert.strictEqual(pi[0]?.totals.uncachedInputTokens, 7);
          assert.strictEqual(
            summary.sources.find((source) => source.fingerprint.provider === "pi")?.fingerprint
              .resolvedHomePath,
            dir,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-pi-" + relativeDir.replaceAll("/", "-"),
              home,
              settings:
                launchArgs === undefined && instanceHome === undefined
                  ? withDefaultInstances(settings, "pi")
                  : {
                      ...settings,
                      providerInstances: {
                        ...settings.providerInstances,
                        [ProviderInstanceId.make("pi")]: {
                          driver: ProviderDriverKind.make("pi"),
                          config: launchArgs === undefined ? {} : { launchArgs },
                          environment:
                            instanceHome === undefined
                              ? []
                              : [
                                  {
                                    name: platform === "win32" ? "USERPROFILE" : "HOME",
                                    value: NodePath.join(home, instanceHome),
                                    sensitive: false,
                                  },
                                ],
                        },
                      },
                    },
              environment: {
                PI_CODING_AGENT_DIR: agentDir,
                PI_CODING_AGENT_SESSION_DIR: sessionDir,
              },
              platform: platform ?? "linux",
            }),
          ),
          Effect.provideService(HostProcess.HomeDirectory, home),
        );
      }
    }),
  );

  it.effect("reads shared managed default and disabled extra account history once", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const summary = yield* Effect.gen(function* () {
        for (const [id, output] of [
          ["codex", 17],
          ["codex-personal", 23],
        ] as const) {
          const sessions = NodePath.join(home, "shared-codex", "sessions");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(sessions, { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(sessions, `${id}-rollout.jsonl`),
              [
                { type: "session_meta", payload: { id } },
                { type: "turn_context", payload: { model: "gpt-5.6-sol" } },
                {
                  type: "event_msg",
                  timestamp: "2026-08-01T10:00:00Z",
                  payload: {
                    type: "token_count",
                    info: { last_token_usage: { input_tokens: 10, output_tokens: output } },
                  },
                },
              ]
                .map((line) => encodeUnknownJsonString(line))
                .join("\n") + "\n",
            );
          });
        }
        const service = yield* UsageService.make;
        return yield* service.readSummary(WINDOW);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-managed-accounts",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: {
                    setupMode: "managed",
                    homePath: NodePath.join(home, "shared-codex"),
                  },
                },
                [ProviderInstanceId.make("codex-personal")]: {
                  driver: ProviderDriverKind.make("codex"),
                  enabled: false,
                  config: {
                    setupMode: "managed",
                    homePath: NodePath.join(home, "shared-codex"),
                    shadowHomePath: NodePath.join(home, "personal-shadow"),
                  },
                  environment: [
                    {
                      name: "CODEX_HOME",
                      value: NodePath.join(home, "ignored-environment"),
                      sensitive: false,
                    },
                  ],
                },
              },
            },
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(summary), 40);
      assert.strictEqual(
        summary.sources.filter(
          (source) => source.fingerprint.provider === "codex" && source.status === "ok",
        ).length,
        1,
      );
    }),
  );

  it.effect.each([
    { label: "default", retention: undefined, cutoff: CURSOR_NOW - 92 * 24 * HOUR_MS },
    { label: "unlimited", retention: "unlimited" as const, cutoff: 0 },
    { label: "36500 days", retention: 36500, cutoff: 0 },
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

  it.effect("widens Cursor history after awaiting a shared narrower refresh", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.gate = yield* Deferred.make<void>();
      cursor.state.started = yield* Deferred.make<void>();
      cursor.state.events = [
        { timestampMs: CURSOR_NOW - 120 * 24 * HOUR_MS, outputTokens: 5 },
        { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 },
      ];
      const context = yield* Layer.build(
        layerCursorUsageAccounts(
          Layer.succeed(CursorAccountReader.CursorAccountReader, { read: cursor.read }),
        ).pipe(
          Layer.provide(
            layerService({
              prefix: "usage-service-cursor-shared-refresh",
              home,
              settings,
              platform: "darwin",
            }),
          ),
        ),
      );
      const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
      const input = {
        instances: [
          {
            instanceId: ProviderInstanceId.make("cursor"),
            environment: { CURSOR_API_KEY: "test-key" },
          },
        ],
        windowStartMs: 0,
        retentionCutoffMs: CURSOR_NOW - 92 * 24 * HOUR_MS,
        awaitRefresh: false,
      };
      const narrow = yield* accounts.scan(input);
      assert.isTrue(narrow[0]?.refreshing);
      yield* Deferred.await(cursor.state.started);
      const wider = yield* accounts
        .scan({ ...input, retentionCutoffMs: 0, awaitRefresh: true })
        .pipe(Effect.forkChild({ startImmediately: true }));
      assert.strictEqual(cursor.state.calls.length, 1);
      yield* Deferred.succeed(cursor.state.gate, undefined);
      const sources = yield* Fiber.join(wider);
      assert.deepStrictEqual(cursor.state.calls, [
        { sinceMs: input.retentionCutoffMs, untilMs: CURSOR_NOW },
        { sinceMs: 0, untilMs: input.retentionCutoffMs },
      ]);
      assert.strictEqual(sources[0]?.status, "ok");
      assert.deepStrictEqual(
        sources[0]?.files?.flatMap((file) =>
          file.records.map(({ timestampMs, totals }) => ({
            timestampMs,
            outputTokens: totals.outputTokens,
          })),
        ),
        cursor.state.events,
      );
      yield* accounts.awaitPersisted;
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

  it.effect("does not show a previous Cursor account's history after the API key changes", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      let apiKey = "first-account-key";
      const signIn = () =>
        Option.some(
          new TextEncoder().encode(
            encodeUnknownJsonString({
              version: 1,
              backendUrl: "https://api2.cursor.sh",
              apiKey,
              createdAtMs: 0,
            }),
          ),
        );
      const cursor = makeFakeCursor();
      cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor(cursor.read);
        const first = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.isTrue(first.buckets.some((bucket) => bucket.provider === "cursor"));

        apiKey = "second-account-key";
        cursor.state.error = "Cursor account usage could not be read.";
        const second = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.isFalse(second.buckets.some((bucket) => bucket.provider === "cursor"));
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-key-change",
            home,
            settings: withDefaultInstances(settings, "cursor"),
            platform: "darwin",
            environment: {},
            secretStore: { get: () => Effect.sync(signIn) },
          }),
        ),
      );
    }),
  );

  it.effect("loads Cursor history that cannot be read in one request within the deadline", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.events = [
        { timestampMs: CURSOR_NOW - 40 * HOUR_MS, outputTokens: 7 },
        { timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 5 },
      ];
      // A large account: a window wider than half a day has too many pages for the read deadlines.
      const read: CursorAccountReader.CursorAccountReader["Service"]["read"] = (
        credential,
        sinceMs,
        untilMs,
      ) =>
        untilMs - sinceMs > 12 * HOUR_MS
          ? Effect.succeed({
              accountKey: cursor.state.accountKey,
              records: [],
              missing: false,
              error: "Cursor account usage could not be read.",
            })
          : cursor.read(credential, sinceMs, untilMs);
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor(read);
        let summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        for (let attempt = 1; attempt < 10 && totalOutputTokens(summary) < 12; attempt++) {
          yield* TestClock.adjust("2 minutes");
          summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }
        assert.strictEqual(totalOutputTokens(summary), 12);

        // Failed reads during an outage narrow the span; it widens back once reads work again.
        cursor.state.error = "Cursor account usage could not be read.";
        for (let attempt = 0; attempt < 20; attempt++) {
          yield* TestClock.adjust("2 minutes");
          yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        }
        cursor.state.error = null;
        yield* TestClock.adjust("10 hours");
        cursor.state.events.push({ timestampMs: CURSOR_NOW + 10 * HOUR_MS, outputTokens: 3 });
        const callsBeforeRecovery = cursor.state.calls.length;
        summary = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.strictEqual(totalOutputTokens(summary), 15);
        assert.isBelow(cursor.state.calls.length - callsBeforeRecovery, 20);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-large-account",
            home,
            settings: withDefaultInstances(settings, "cursor"),
            platform: "darwin",
            environment: {},
            secretStore: {
              get: () =>
                Effect.succeedSome(
                  new TextEncoder().encode(
                    encodeUnknownJsonString({
                      version: 1,
                      backendUrl: "https://api2.cursor.sh",
                      apiKey: "large-account-key",
                      createdAtMs: 0,
                    }),
                  ),
                ),
            },
          }),
        ),
      );
    }),
  );

  it.effect("keeps a new Cursor key's refresh visible beside a failing key", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const cursor = makeFakeCursor();
      let inFlight = 0;
      let mostInFlight = 0;
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const context = yield* Layer.build(
          layerCursorUsageAccounts(
            Layer.succeed(CursorAccountReader.CursorAccountReader, {
              read: (credential, sinceMs, untilMs) =>
                Effect.gen(function* () {
                  inFlight++;
                  mostInFlight = Math.max(mostInFlight, inFlight);
                  if (credential.apiKey === "failing-key") {
                    yield* Deferred.await(started);
                    return {
                      accountKey: null,
                      records: [],
                      missing: false,
                      error: "Cursor account usage could not be read.",
                    };
                  }
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(gate);
                  return yield* cursor.read(credential, sinceMs, untilMs);
                }).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      inFlight--;
                    }),
                  ),
                ),
            }),
          ),
        );
        const accounts = Context.get(context, CursorUsageAccounts.CursorUsageAccounts);
        const scan = (awaitRefresh: boolean) =>
          accounts.scan({
            instances: [
              {
                instanceId: ProviderInstanceId.make("cursor"),
                environment: { CURSOR_API_KEY: "failing-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-work"),
                environment: { CURSOR_API_KEY: "new-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-third"),
                environment: { CURSOR_API_KEY: "third-key" },
              },
              {
                instanceId: ProviderInstanceId.make("cursor-fourth"),
                environment: { CURSOR_API_KEY: "fourth-key" },
              },
            ],
            windowStartMs: 0,
            retentionCutoffMs: 0,
            awaitRefresh,
          });
        const first = yield* Effect.forkChild(scan(true));
        yield* Deferred.await(started);
        const sources = yield* scan(false);
        assert.isTrue(sources.some((source) => source.refreshing === true));
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(first);
        assert.strictEqual(mostInFlight, 2);
        assert.strictEqual(inFlight, 0);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-new-key",
            home,
            settings,
            platform: "linux",
            environment: {},
          }),
        ),
      );
    }),
  );

  it.effect("reports one Cursor source when two API keys belong to the same account", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const cursor = makeFakeCursor();
      cursor.state.events = [{ timestampMs: CURSOR_NOW - 3 * HOUR_MS, outputTokens: 7 }];
      let revoked = false;
      yield* Effect.gen(function* () {
        const service = yield* makeWithCursor((credential, sinceMs, untilMs) =>
          revoked && (credential as { apiKey?: string }).apiKey === "second-key"
            ? Effect.succeed({
                accountKey: null,
                records: [],
                missing: false,
                error: "Cursor account usage could not be read.",
              })
            : cursor.read(credential, sinceMs, untilMs),
        );
        const first = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.strictEqual(cursor.state.credentials.length, 2);
        assert.deepStrictEqual(
          cursorSources(first).map((source) => source.distinctSessions),
          [1],
        );

        // The revoked key keeps its stale cache, which must not replace the working key's history.
        revoked = true;
        cursor.state.events.push({ timestampMs: CURSOR_NOW + 60 * 1000, outputTokens: 5 });
        yield* TestClock.adjust(Duration.minutes(2));
        const second = yield* service.readSummary({ ...WINDOW, awaitRefresh: true });
        assert.deepStrictEqual(
          cursorSources(second).map((source) => source.status),
          ["ok"],
        );
        assert.strictEqual(totalOutputTokens(second), 12);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cursor-shared-account",
            home,
            settings: {
              ...settings,
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("cursor")]: {
                  driver: ProviderDriverKind.make("cursor"),
                  environment: [{ name: "CURSOR_API_KEY", value: "first-key", sensitive: true }],
                },
                [ProviderInstanceId.make("cursor-work")]: {
                  driver: ProviderDriverKind.make("cursor"),
                  environment: [{ name: "CURSOR_API_KEY", value: "second-key", sensitive: true }],
                },
              },
            },
            platform: "darwin",
            environment: {},
          }),
        ),
      );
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

  it.effect("counts unpriced tokens from the unpriced records of a mixed model", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const message = (id: string, cost: number, input: number, output: number, minute: number) =>
        encodeUnknownJson({
          id,
          sessionID: "session-1",
          role: "assistant",
          modelID: "acme-coder-1",
          providerID: "acme",
          time: { created: Date.parse(`2026-08-01T10:0${minute}:00Z`) },
          cost,
          tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
        });
      const priced = yield* message("msg_priced", 1, 60, 40, 0);
      const unpriced = yield* message("msg_unpriced", 0, 9_000, 900, 1);
      yield* Effect.promise(async () => {
        const directory = NodePath.join(home, "opencode", "storage", "message", "session-1");
        await NodeFSP.mkdir(directory, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(directory, "msg_priced.json"), priced);
        await NodeFSP.writeFile(NodePath.join(directory, "msg_unpriced.json"), unpriced);
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-unpriced-tokens",
            home,
            settings: withDefaultInstances(settings, "opencode"),
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const model = mergeUsage(
        [{ environmentId: EnvironmentId.make("local"), label: "local", summary }],
        summary.contractVersion,
      ).models.find((entry) => entry.model === "acme-coder-1");

      assert.strictEqual(model?.costUsd, 1);
      assert.strictEqual(model?.totalTokens, 10_000);
      assert.strictEqual(model?.unpricedTokens, 9_900);
    }),
  );

  it.effect("includes host and merged OpenCode instance histories once across list aliases", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const hostRoot = NodePath.join(home, "opencode");
      const instanceRoot = NodePath.join(home, "opencode-work");
      const alias = NodePath.join(home, "opencode-alias");
      const dataHome = NodePath.join(home, "data");
      const xdgRoot = NodePath.join(dataHome, "opencode");
      const histories = [
        { root: hostRoot, id: "host", output: 5 },
        { root: instanceRoot, id: "work", output: 7 },
        { root: xdgRoot, id: "xdg", output: 11 },
      ];
      yield* Effect.promise(async () => {
        for (const { root, id, output } of histories) {
          const directory = NodePath.join(root, "storage", "message", "session-1");
          await NodeFSP.mkdir(directory, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(directory, `${id}.json`),
            encodeUnknownJsonString({
              role: "assistant",
              modelID: "example-model",
              time: { created: Date.parse("2026-08-01T10:00:00Z") },
              tokens: { input: 10, output },
            }),
          );
        }
        await NodeFSP.symlink(instanceRoot, alias, "junction");
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-opencode-instances",
            home,
            environment: { XDG_DATA_HOME: dataHome },
            settings: {
              ...settings,
              providerInstances: {
                ...withDefaultInstances(settings, "opencode").providerInstances,
                [ProviderInstanceId.make("opencode-work")]: {
                  driver: ProviderDriverKind.make("opencode"),
                  environment: [
                    {
                      name: "OPENCODE_DATA_DIR",
                      value: ` ${instanceRoot}, ${alias} `,
                      sensitive: false,
                    },
                  ],
                },
                [ProviderInstanceId.make("opencode-xdg")]: {
                  driver: ProviderDriverKind.make("opencode"),
                  environment: [{ name: "OPENCODE_DATA_DIR", value: "", sensitive: false }],
                },
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const sources = summary.sources.filter(
        (source) => source.fingerprint.provider === "opencode",
      );
      const expectedRoots = yield* Effect.promise(() =>
        Promise.all(histories.map(({ root }) => NodeFSP.realpath(root))),
      );
      assert.deepStrictEqual(
        sources.map((source) => source.fingerprint.resolvedHomePath).sort(),
        expectedRoots.sort(),
      );
      assert.deepStrictEqual(
        summary.buckets
          .filter((bucket) => bucket.provider === "opencode")
          .map((bucket) => bucket.totals.outputTokens)
          .sort((a, b) => a - b),
        [5, 7, 11],
      );
    }),
  );

  it.effect("counts aliased OpenCode and Antigravity directories once", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const opencode = NodePath.join(home, "opencode-store");
      const opencodeAlias = NodePath.join(home, "opencode-alias");
      const conversations = NodePath.join(home, "antigravity-conversations");
      const antigravityA = NodePath.join(home, "antigravity-a");
      const antigravityB = NodePath.join(home, "antigravity-b");
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(opencode);
        await NodeFSP.symlink(opencode, opencodeAlias, "junction");
        await NodeFSP.mkdir(conversations);
        await NodeFSP.mkdir(antigravityA);
        await NodeFSP.mkdir(antigravityB);
        await NodeFSP.symlink(
          conversations,
          NodePath.join(antigravityA, "conversations"),
          "junction",
        );
        await NodeFSP.symlink(
          conversations,
          NodePath.join(antigravityB, "conversations"),
          "junction",
        );
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-aliased-roots-test",
            home,
            settings: withDefaultInstances(settings, "opencode", "antigravity"),
            environment: {
              OPENCODE_DATA_DIR: `${opencode},${opencodeAlias}`,
              ANTIGRAVITY_DATA_DIR: `${antigravityA},${antigravityB}`,
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const sourcesFor = (provider: "opencode" | "antigravity") =>
        summary.sources.filter(
          (source) =>
            source.fingerprint.provider === provider &&
            !source.fingerprint.resolvedHomePath.endsWith("antigravity-acp"),
        );
      assert.strictEqual(sourcesFor("opencode").length, 1);
      assert.strictEqual(sourcesFor("antigravity").length, 1);
      assert.strictEqual(
        sourcesFor("opencode")[0]?.fingerprint.resolvedHomePath,
        yield* Effect.promise(() => NodeFSP.realpath(opencode)),
      );
      assert.strictEqual(
        sourcesFor("antigravity")[0]?.fingerprint.resolvedHomePath,
        yield* Effect.promise(() => NodeFSP.realpath(conversations)),
      );
    }),
  );

  it.effect("reads Antigravity history from each instance's data directory", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const first = NodePath.join(home, "antigravity-first");
      const second = NodePath.join(home, "antigravity-second");
      yield* Effect.promise(async () => {
        for (const [dir, outputTokens] of [
          [first, 7],
          [second, 11],
        ] as const) {
          await NodeFSP.mkdir(dir);
          const db = new NodeSqlite.DatabaseSync(
            NodePath.join(dir, `${NodePath.basename(dir)}.db`),
          );
          try {
            db.exec("CREATE TABLE steps (idx INTEGER, metadata BLOB)");
            // Step protobuf: 100 input tokens, distinct output tokens, and 2026-08-01T10:00Z.
            const metadata = new Uint8Array([
              0x4a,
              4,
              0x10,
              100,
              0x18,
              outputTokens,
              ...Buffer.from("420608a087b7d306", "hex"),
            ]);
            db.prepare("INSERT INTO steps VALUES (?, ?)").run(0, metadata);
          } finally {
            db.close();
          }
        }
      });
      const instance = (dataDir: string) => ({
        driver: ProviderDriverKind.make("antigravity"),
        environment: [{ name: "ANTIGRAVITY_DATA_DIR", value: dataDir, sensitive: false }],
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-antigravity-instances-test",
            home,
            settings: {
              providerInstances: {
                ...settings.providerInstances,
                [ProviderInstanceId.make("antigravity-first")]: instance(first),
                [ProviderInstanceId.make("antigravity-second")]: instance(` ${second}, `),
              },
            },
          }),
        ),
      );
      const summary = yield* service.readSummary(WINDOW);
      const roots = summary.sources
        .filter((source) => source.fingerprint.provider === "antigravity")
        .map((source) => source.fingerprint.resolvedHomePath);
      for (const [dir, outputTokens] of [
        [first, 7],
        [second, 11],
      ] as const) {
        const root = yield* Effect.promise(() => NodeFSP.realpath(dir));
        assert.include(roots, root);
        assert.strictEqual(
          summary.buckets
            .filter((bucket) => bucket.provider === "antigravity" && bucket.sourcePath === root)
            .reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0),
          outputTokens,
        );
      }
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

  it.effect("keeps Antigravity history from a removed instance's T3-managed profile", () =>
    Effect.gen(function* () {
      const { settings, home } = yield* setup;
      const prefix = "usage-service-antigravity-removed-profile-test";
      const stateDir = NodePath.join(home, prefix, "userdata");
      const conversations = NodePath.join(
        stateDir,
        "providers",
        "antigravity",
        // sha256("antigravity-2"), a profile whose instance is no longer in providerInstances.
        "97f81140feefaccf1e7435718682af520bf6d1a03bfba6ea2eed5c2cabf8be73",
        "antigravity-acp",
        "conversations",
      );
      yield* Effect.promise(() => writeAntigravityStep(conversations));
      yield* Effect.gen(function* () {
        assert.notProperty(settings.providerInstances, "antigravity-2");
        const service = yield* UsageService.make;
        const summary = yield* service.readSummary(WINDOW);
        const root = yield* Effect.promise(() => NodeFSP.realpath(conversations));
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

  it.effect("ignores default-home history after the default account moves to a custom home", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const defaultHome = NodePath.join(home, "default-claude");
      const defaultProjects = NodePath.join(defaultHome, "projects", "proj");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        await NodeFSP.mkdir(defaultProjects, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(defaultProjects, "earlier.jsonl"),
          claudeLine(2, 7, "claude-fable-5", "earlier-session"),
        );
      });
      const summary = yield* UsageService.make.pipe(
        Effect.flatMap((service) => service.readSummary(WINDOW)),
        Effect.provide(
          layerService({
            prefix: "usage-service-default-home-test",
            home,
            environment: { CLAUDE_CONFIG_DIR: defaultHome },
            settings,
          }),
        ),
      );
      assert.strictEqual(totalOutputTokens(summary), 5);
      assert.deepStrictEqual(summary.accessRequests, []);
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
    "uses inherited home variables when explicit default accounts have no home settings",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const service = yield* UsageService.make.pipe(
          Effect.provide(
            layerService({
              prefix: "usage-service-inherited-homes-test",
              home,
              environment: {
                CODEX_HOME: NodePath.join(home, "inherited-codex"),
                CLAUDE_CONFIG_DIR: NodePath.join(home, "claude"),
              },
              settings: {
                ...settings,
                providerInstances: {
                  [ProviderInstanceId.make("codex")]: {
                    driver: ProviderDriverKind.make("codex"),
                    config: {},
                  },
                  [ProviderInstanceId.make("claudeAgent")]: {
                    driver: ProviderDriverKind.make("claudeAgent"),
                    config: {},
                  },
                  [ProviderInstanceId.make("grok")]: { driver: ProviderDriverKind.make("grok") },
                },
              },
            }),
          ),
        );
        const summary = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(summary), 5);
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "codex")?.fingerprint
            .resolvedHomePath,
          NodePath.join(home, "inherited-codex", "sessions"),
        );
        assert.strictEqual(
          summary.sources.find((source) => source.fingerprint.provider === "grok")?.fingerprint
            .resolvedHomePath,
          NodePath.join(home, "grok", "sessions"),
        );
      }),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "reports unreadable transcripts as partial and recovers once they can be read",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const unreadable = NodePath.join(NodePath.dirname(transcript), "other.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 5));
          await NodeFSP.writeFile(unreadable, claudeLine(2, 7));
          await NodeFSP.chmod(unreadable, 0);
        });
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const partial = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(partial), 5);
          assert.strictEqual(partial.sources[0]?.status, "partial");

          yield* Effect.promise(() => NodeFSP.chmod(unreadable, 0o600));
          const healthy = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(healthy), 12);
          assert.strictEqual(healthy.sources[0]?.status, "ok");
          assert.isNull(healthy.sources[0]?.message);
        }).pipe(
          Effect.provide(layerService({ prefix: "usage-service-unreadable", home, settings })),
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
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { label: "a symlinked root", symlinkFile: false },
    { label: "a symlinked root and file", symlinkFile: true },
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

        runs.push(makeRun("completed-after-walk", DateTime.makeUnsafe(firstWalkMs + 1_000)));
        assert.strictEqual(totalOutputTokens(yield* read), 12);
        assert.strictEqual(walkCount(), 2);

        runs.push(makeRun("running", null));
        yield* writeUsage("running.jsonl", 3, 11);
        assert.strictEqual(totalOutputTokens(yield* read), 23);
        assert.strictEqual(walkCount(), 3);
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
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(transcript, content);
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
          assert.isTrue(open.mock.calls.some(([path]) => path === transcript));
          verify(cold, 20, 20, 1);
          yield* first.awaitPersisted;
          const restarted = yield* UsageService.make;
          open.mockClear();
          verify(yield* first.readSummary(WINDOW), 20, 20, 1);
          verify(yield* restarted.readSummary(WINDOW), 20, 20, 1);
          assert.isFalse(open.mock.calls.some(([path]) => path === transcript));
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

  it.effect("limits cached transcript work and diagnostics to the requested dates", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const dir = NodePath.join(home, "codex", "sessions");
      const transcript = NodePath.join(dir, "rollout.jsonl");
      const line = (timestamp: string, input: number, total: number) =>
        JSON.stringify({
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: input, output_tokens: 1 },
              total_token_usage: { input_tokens: total, output_tokens: total / 10 },
            },
          },
        });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(
          transcript,
          [
            JSON.stringify({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
            line("2026-08-01T10:00:00Z", 10, 10),
            line("2026-08-01T11:00:00Z", 10, 40),
          ].join("\n") + "\n",
        );
      });
      yield* Effect.gen(function* () {
        const first = yield* UsageService.make;
        const source = (summary: UsageSummary) =>
          summary.sources.find((s) => s.fingerprint.provider === "codex")!;
        assert.strictEqual(source(yield* first.readSummary(WINDOW)).malformedRecords, 1);
        const hour = {
          ...WINDOW,
          resolution: "hour" as const,
          sinceTime: "2026-08-01T10:00:00Z",
          untilTime: "2026-08-01T11:00:00Z",
        };
        assert.strictEqual(source(yield* first.readSummary(hour)).malformedRecords, 0);

        yield* first.awaitPersisted;
        const restarted = yield* UsageService.make;
        const nextDay = {
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
          untilDay: UsageDay.make("2026-08-02"),
        };
        const outside = source(yield* restarted.readSummary(nextDay));
        assert.strictEqual(outside.malformedRecords, 0);
        assert.strictEqual(outside.scannedFiles, 0);
        assert.strictEqual(outside.message, null);
        yield* Effect.promise(() =>
          NodeFSP.appendFile(transcript, line("2026-08-02T10:00:00Z", 10, 10)),
        );
        const mixed = yield* restarted.readSummary(nextDay);
        assert.strictEqual(totalOutputTokens(mixed), 1);
        assert.strictEqual(source(mixed).malformedRecords, 0);
        yield* restarted.awaitPersisted;
        const saved = yield* UsageService.make;
        assert.strictEqual(source(yield* saved.readSummary(nextDay)).malformedRecords, 0);
        assert.strictEqual(source(yield* saved.readSummary(WINDOW)).malformedRecords, 1);
      }).pipe(Effect.provide(layerService({ prefix: "usage-window-diagnostics", home, settings })));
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

  it.effect(
    "keeps large-record totals and costs exact through append, dedupe, restart and cleanup",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const large = claudeLine(1, 9900).replace(
          '"message":',
          '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"message":',
        );
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, large));
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 9900);
          assert.closeTo(
            first.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            0.4951,
            1e-12,
          );
          const warm = yield* service.readSummary(WINDOW);
          assert.deepStrictEqual(warm.buckets, first.buckets);
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, large + claudeLine(2, 100)));
          const appended = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(appended), 10000);
          assert.strictEqual(
            appended.buckets.reduce((sum, bucket) => sum + bucket.totals.uncachedInputTokens, 0),
            20,
          );
          yield* service.awaitPersisted;
          const restarted = yield* UsageService.make;
          const restored = yield* restarted.readSummary(WINDOW);
          assert.deepStrictEqual(restored.buckets, appended.buckets);
          yield* restarted.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.rm(transcript));
          const afterCleanup = yield* UsageService.make;
          assert.deepStrictEqual(
            (yield* afterCleanup.readSummary(WINDOW)).buckets,
            appended.buckets,
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-large-record-test",
              home,
              settings,
              ratesDocument: {
                "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
              },
            }),
          ),
        );
      }),
  );

  it.effect.each([4, 5, 6, 7, 8, 10, 11, 12, 13, 14])(
    "upgrades a v%s cache: reparses live Codex usage, keeps deleted rollouts, removes the old file",
    (version) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const sessions = NodePath.join(home, "codex", "sessions");
        const rollout = (sessionId: string, outputTokens: number) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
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

  it.effect("re-parses a clean v10 Codex rollout that grew after an interrupted request", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      const sessions = NodePath.join(home, "codex", "sessions");
      const live = NodePath.join(sessions, "live.jsonl");
      const usage = (input: number, output: number) => ({
        input_tokens: input,
        output_tokens: output,
        total_tokens: input + output,
      });
      const lines = (values: readonly unknown[]) =>
        values.map((value) => `${encodeUnknownJsonString(value)}\n`).join("");
      const request = (second: number, last: unknown) => ({
        type: "token_usage_record",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: { usage: last },
      });
      const tokenCount = (second: number, last: unknown, total: unknown) => ({
        type: "event_msg",
        timestamp: `2026-08-01T10:00:0${second}Z`,
        payload: {
          type: "token_count",
          info: { last_token_usage: last, total_token_usage: total },
        },
      });
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.writeFile(
          live,
          lines([
            { type: "session_meta", payload: { id: "live" } },
            { type: "turn_context", payload: { turn_id: "turn-1", model: "gpt-6-astra" } },
            request(1, usage(100, 20)),
            tokenCount(1, usage(100, 20), usage(100, 20)),
            // Interrupted after this request finished: no token_count reports it.
            request(2, usage(150, 10)),
          ]),
        );
      });

      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const tokens = (summary: UsageSummary) =>
          summary.buckets.reduce((sum, bucket) => sum + totalTokens(bucket.totals), 0);
        const first = yield* UsageService.make;
        assert.strictEqual(tokens(yield* first.readSummary(WINDOW)), 120);
        yield* first.awaitPersisted;

        yield* Effect.promise(async () => {
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const document = decodeUnknownJsonString(await NodeFSP.readFile(cachePath, "utf8")) as {
            files: Record<string, { cs: Record<string, unknown> }>;
          };
          // The v10 parser ignored `token_usage_record`, so its clean state held nothing pending.
          for (const file of Object.values(document.files)) {
            file.cs = Object.fromEntries(
              Object.entries(file.cs).filter(([key]) => !key.startsWith("unreported")),
            );
          }
          await NodeFSP.rm(cachePath);
          await NodeFSP.writeFile(
            NodePath.join(stateDir, "usage-scan-cache-v10.json"),
            encodeUnknownJsonString({ ...document, version: 10 }),
          );
          await NodeFSP.appendFile(
            live,
            lines([
              { type: "turn_context", payload: { turn_id: "turn-2", model: "gpt-6-astra" } },
              request(5, usage(200, 30)),
              tokenCount(5, usage(200, 30), usage(450, 60)),
            ]),
          );
        });

        const upgraded = yield* UsageService.make;
        const summary = yield* upgraded.readSummary(WINDOW);
        assert.deepStrictEqual(
          {
            tokens: tokens(summary),
            malformedRecords: summary.sources.find(
              (source) => source.fingerprint.provider === "codex",
            )?.malformedRecords,
          },
          { tokens: 510, malformedRecords: 0 },
        );
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "usage-service-cache-v10-interrupted-test",
            home,
            settings,
            ratesDocument: {
              "gpt-6-astra": { input_cost_per_token: 0, output_cost_per_token: 1 },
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

  it.effect("keeps retained history when an obsolete scan finishes after retention widens", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* TestClock.setTime(CURSOR_NOW);
      const timestamp = CURSOR_NOW - 180 * 24 * HOUR_MS;
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          transcript,
          claudeLine(1, 11).replace(
            "2026-08-01T10:00:00Z",
            DateTime.formatIso(DateTime.makeUnsafe(timestamp)),
          ),
        );
        await NodeFSP.utimes(transcript, timestamp / 1000, timestamp / 1000);
      });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let scans = 0;
      yield* Effect.gen(function* () {
        const config = yield* ServerSettings.ServerSettingsService;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(CursorUsageAccounts.CursorUsageAccounts, {
            scan: () =>
              Effect.gen(function* () {
                if (++scans === 1) {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                return [];
              }),
            awaitPersisted: Effect.void,
          }),
        );
        const window = { ...WINDOW, sinceDay: UsageDay.make("2024-01-01") };
        const oldScan = yield* service.readSummary(window).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* config.updateSettings({ usageHistoryRetentionDays: "unlimited" });
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(window)), 11);
        yield* service.awaitPersisted;
        yield* Effect.promise(() => NodeFSP.rm(transcript));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(oldScan);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(window)), 11);
      }).pipe(Effect.provide(layerService({ prefix: "usage-retention-race", home, settings })));
    }),
  );

  it.effect("credits the same copy of a duplicate after its transcripts are deleted", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      const [first = "", second = ""] = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        return (await NodeFSP.readdir(dir)).map((name) => NodePath.join(dir, name));
      });
      const forked = (line: string) => line.replace('"session-1"', '"session-2"');
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(
          first,
          claudeLine(1, 5).replace(
            '"message":',
            '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"message":',
          ),
        );
        await NodeFSP.writeFile(second, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const live = yield* service.readSummary(WINDOW);
        assert.strictEqual(live.buckets[0]?.sessions, 2);

        yield* Effect.promise(() => Promise.all([NodeFSP.rm(first), NodeFSP.rm(second)]));
        const saved = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(saved.buckets, live.buckets);
        assert.deepStrictEqual(saved.sources, live.sources);
        yield* service.awaitPersisted;
        const restored = yield* (yield* UsageService.make).readSummary(WINDOW);
        assert.deepStrictEqual(restored.buckets, live.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-copy-order-test", home, settings })),
      );
    }),
  );

  it.effect("leaves a duplicate uncounted when its first copy is before the window", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        const [first = "", second = ""] = (await NodeFSP.readdir(dir)).map((name) =>
          NodePath.join(dir, name),
        );
        const nextDay = (line: string) => line.replace("2026-08-01", "2026-08-02");
        await NodeFSP.writeFile(first, claudeLine(1, 5));
        await NodeFSP.writeFile(second, nextDay(claudeLine(1, 5)) + nextDay(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const summary = yield* (yield* UsageService.make).readSummary({
          ...WINDOW,
          sinceDay: UsageDay.make("2026-08-02"),
        });
        assert.strictEqual(totalOutputTokens(summary), 7);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-early-copy-test", home, settings })),
      );
    }),
  );

  it.effect("credits the same copy of a duplicate from the last scan as an exact read does", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-15T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      const dir = NodePath.dirname(transcript);
      const [first = "", second = ""] = yield* Effect.promise(async () => {
        await NodeFSP.writeFile(NodePath.join(dir, "a.jsonl"), "");
        await NodeFSP.writeFile(NodePath.join(dir, "b.jsonl"), "");
        return (await NodeFSP.readdir(dir)).map((name) => NodePath.join(dir, name));
      });
      const forked = (line: string) => line.replace('"session-1"', '"session-2"');
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(first, claudeLine(1, 5));
        await NodeFSP.utimes(first, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
        await NodeFSP.writeFile(second, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        // The narrow window saves the second copy before the wide one reads the first.
        yield* service.readSummary(NARROW_WINDOW);
        const exact = yield* service.readSummary(WINDOW);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        const saved = yield* restarted.readSummary({ ...WINDOW, provisional: true });
        assert.isTrue(saved.sources.some((source) => source.refreshing === true));
        assert.deepStrictEqual(saved.buckets, exact.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-saved-order-test", home, settings })),
      );

      // A narrow scan that first saves the earlier copy still puts it before a later file it skipped.
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(first, forked(claudeLine(1, 5)) + forked(claudeLine(2, 7)));
        await NodeFSP.utimes(
          first,
          Date.parse("2026-07-01T00:00:00Z") / 1000,
          Date.parse("2026-07-01T00:00:00Z") / 1000,
        );
        await NodeFSP.writeFile(second, claudeLine(1, 5));
        await NodeFSP.utimes(second, BEFORE_NARROW_WINDOW, BEFORE_NARROW_WINDOW);
      });
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        yield* service.readSummary(WINDOW);
        yield* Effect.promise(() =>
          NodeFSP.utimes(first, NARROW_WINDOW_MTIME, NARROW_WINDOW_MTIME),
        );
        yield* service.readSummary(NARROW_WINDOW);
        const saved = yield* service.readSummary({ ...WINDOW, provisional: true });
        assert.isTrue(saved.sources.some((source) => source.refreshing === true));
        const exact = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(saved.buckets, exact.buckets);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-narrow-order-test", home, settings })),
      );
    }),
  );

  it.effect("keeps a newer cached read when a slower scan of another window finishes later", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
      // The wide scan opens the old file, then waits until the narrow scan has cached the new one.
      const opened = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const { open: realOpen } = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      let held = false;
      const open = vi.spyOn(NodeFSP, "open").mockImplementation(async (path, flags, mode) => {
        const handle = await realOpen(path, flags, mode);
        if (path === transcript && !held) {
          held = true;
          opened.resolve();
          await release.promise;
        }
        return handle;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => open.mockRestore()));
      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const wide = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Effect.promise(() => opened.promise);
        yield* replaceFile(transcript, claudeLine(1, 5) + claudeLine(2, 7));
        yield* service.readSummary(NARROW_WINDOW);
        release.resolve();
        yield* Fiber.join(wide);

        yield* Effect.promise(() => NodeFSP.rm(transcript));
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 12);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-stale-read-test", home, settings })),
      );
    }),
  );

  it.effect(
    "keeps an absent directory missing when its cached files only contain diagnostics",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { transcript, settings, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
        );
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const mtimeMs = yield* Clock.currentTimeMillis;
          const cache = makeScanCacheWriter()(
            new Map([
              [
                transcript,
                {
                  size: 0,
                  mtimeMs,
                  provider: "claude" as const,
                  records: [],
                  tailRecords: [],
                  malformedRecords: [mtimeMs, mtimeMs],
                  position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
                },
              ],
            ]),
            {},
          );
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(stateDir, { recursive: true });
            await NodeFSP.writeFile(NodePath.join(stateDir, SCAN_CACHE_FILE_NAME), cache);
          });
          const summary = yield* (yield* UsageService.make).readSummary(WINDOW);
          const source = summary.sources.find((source) => source.fingerprint.provider === "claude");
          assert.strictEqual(source?.status, "missing");
          assert.strictEqual(source?.scannedFiles, 0);
          assert.strictEqual(source?.malformedRecords, 2);
        }).pipe(
          Effect.provide(
            layerService({ prefix: "usage-service-missing-diagnostics", home, settings }),
          ),
        );
      }),
  );

  it.effect("reports saved usage of a removed directory only for windows it reaches", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-12T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      // Saved usage is pruned after the retention window, so pin "now" near the write.
      yield* TestClock.setTime(Date.parse("2026-08-15T00:00:00Z"));
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 5));
        const lastWrite = Date.parse("2026-08-01T10:00:00Z") / 1000;
        await NodeFSP.utimes(transcript, lastWrite, lastWrite);
      });
      const service = yield* UsageService.make.pipe(
        Effect.provide(layerService({ prefix: "usage-service-saved-window-test", home, settings })),
      );
      const first = yield* service.readSummary(WINDOW);
      yield* Effect.promise(() =>
        NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true }),
      );

      const reached = yield* service.readSummary(WINDOW);
      assert.deepStrictEqual(reached.buckets, first.buckets);
      assert.strictEqual(reached.sources[0]?.status, "ok");

      const later = yield* service.readSummary({
        timeZone: "UTC",
        sinceDay: UsageDay.make("2026-08-10"),
        untilDay: UsageDay.make("2026-08-12"),
      });
      assert.deepStrictEqual(later.buckets, []);
      assert.strictEqual(later.sources[0]?.status, "missing");
      assert.strictEqual(later.sources[0]?.scannedFiles, 0);
    }),
  );

  it.effect("does not share an in-flight scan after custom prices change", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5, "example-model")));
      const transcriptDir = yield* Effect.promise(() =>
        NodeFSP.realpath(NodePath.join(home, "claude", "projects")),
      );

      yield* Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const fileSystem = yield* FileSystem.FileSystem;
        const firstScanStarted = yield* Deferred.make<void>();
        const secondScanStarted = yield* Deferred.make<void>();
        const releaseRates = yield* Deferred.make<void>();
        let homeProbes = 0;
        const service = yield* UsageService.make.pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            exists: (path) =>
              fileSystem.exists(path).pipe(
                Effect.tap(() => {
                  if (path !== transcriptDir) return Effect.void;
                  homeProbes += 1;
                  return Deferred.succeed(
                    homeProbes === 1 ? firstScanStarted : secondScanStarted,
                    undefined,
                  );
                }),
              ),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Deferred.await(releaseRates).pipe(
                Effect.as(
                  HttpClientResponse.fromWeb(
                    request,
                    Response.json({
                      "example-model": { input_cost_per_token: 1e-6, output_cost_per_token: 1e-5 },
                    }),
                  ),
                ),
              ),
            ),
          ),
        );

        const first = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(firstScanStarted);
        yield* settingsService.updateSettings({
          usagePriceOverrides: {
            "example-model": { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 },
          },
        });
        const second = yield* service.readSummary(WINDOW).pipe(Effect.forkChild);
        yield* Deferred.await(secondScanStarted);
        yield* Deferred.succeed(releaseRates, undefined);

        const original = yield* Fiber.join(first);
        const updated = yield* Fiber.join(second);
        // Fetched rates price the first read, so scans must start while the fetch is pending.
        assert.isAbove(original.buckets[0]?.costUsd ?? 0, 0);
        assert.closeTo(updated.buckets[0]?.costUsd ?? -1, 0.00006, 1e-12);
      }).pipe(
        Effect.provide(layerService({ prefix: "usage-service-price-race-test", home, settings })),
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

  it.effect("refetches cached rates early for a model they do not list", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      yield* Effect.promise(() =>
        NodeFSP.writeFile(
          transcript,
          claudeLine(1, 5, "claude-new-model") + claudeLine(2, 5, "claude-unknown-model"),
        ),
      );
      const requests: string[] = [];
      let ratesDocument: Record<string, unknown> = {
        "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
      };
      const serviceLayer = layerService({
        prefix: "usage-service-unlisted-model-test",
        home,
        settings,
        onRatesFetch: (request) => requests.push(request.url),
        ratesResponse: () => Effect.succeed(Response.json(ratesDocument)),
      });
      const newModelCost = (summary: UsageSummary) =>
        summary.buckets.find((bucket) => bucket.model === "claude-new-model")?.costUsd;

      // Rates fetched for this scan are fresh: no second request for the models they lack.
      const first = yield* (yield* UsageService.make.pipe(
        Effect.provide(serviceLayer),
      )).readSummary(WINDOW);
      assert.strictEqual(newModelCost(first), 0);
      assert.strictEqual(requests.length, 1);

      // An hour later LiteLLM lists the new model; a restarted server starts from the cached table.
      ratesDocument = {
        ...ratesDocument,
        "claude-new-model": { input_cost_per_token: 2e-5, output_cost_per_token: 1e-4 },
      };
      yield* TestClock.adjust(Duration.hours(1));
      const service = yield* UsageService.make.pipe(Effect.provide(serviceLayer));
      const refreshed = yield* service.readSummary(WINDOW);
      assert.strictEqual(refreshed.pricing.status, "fresh");
      assert.closeTo(newModelCost(refreshed) ?? -1, 10 * 2e-5 + 5 * 1e-4, 1e-12);
      assert.strictEqual(requests.length, 2);

      // A model the fresh table still lacks does not refetch again before the TTL.
      yield* TestClock.adjust(Duration.hours(1));
      yield* service.readSummary(WINDOW);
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
});
