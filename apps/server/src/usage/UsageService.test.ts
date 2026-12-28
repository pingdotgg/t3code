import * as CodexSampleUsage from "./CodexSampleUsage.ts";
// oxlint-disable effecttsgo/node-builtin-import -- the suite seeds and grows real
// transcript trees on disk, outside the service's Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  UsageDay,
  UsageReadError,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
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
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as CodexUsageHistory from "./CodexUsageHistory.ts";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as AntigravityUsage from "../provider/Drivers/AntigravityUsage.ts";
import * as ProviderHostLive from "../provider/ProviderHostLive.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as UsageService from "./UsageService.ts";
import { MuseUsageHome } from "@t3tools/provider-muse/server";
import { SCAN_CACHE_FILE_NAME } from "./usageScanCache.ts";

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
function claudeCopy(usage: Readonly<Record<string, unknown>>): string {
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
const COMPLETE_USAGE = {
  ...PARTIAL_USAGE,
  output_tokens: 264,
  output_tokens_details: { thinking_tokens: 120 },
};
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
  reasoningTokens: 120,
};

const WINDOW: UsageSummaryInput = {
  timeZone: "UTC",
  sinceDay: UsageDay.make("2026-07-31"),
  untilDay: UsageDay.make("2026-08-02"),
};

const HOURLY: UsageSummaryInput = {
  ...WINDOW,
  resolution: "hour",
  sinceTime: "2026-08-01T09:00:00Z",
  untilTime: "2026-08-01T11:00:00Z",
};

const OLD_TRANSCRIPT_MTIME = Date.parse("2026-08-01T10:00:00Z") / 1000;

async function seedOldTranscript(file: string, id: number, tokens: number, model?: string) {
  await NodeFSP.writeFile(file, claudeLine(id, tokens, model));
  await NodeFSP.utimes(file, OLD_TRANSCRIPT_MTIME, OLD_TRANSCRIPT_MTIME);
}

async function checkScanDelta(cachePath: string, base: { ino: number; size: number }) {
  const saved = await NodeFSP.stat(cachePath);
  assert.strictEqual(saved.ino, base.ino);
  assert.strictEqual(saved.size, base.size);
  assert.isBelow((await NodeFSP.stat(`${cachePath}.changes`)).size, base.size);
}

const setup = Effect.gen(function* () {
  const home = yield* Effect.promise(() =>
    NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-service-test-")).then((dir) =>
      NodeFSP.realpath(dir),
    ),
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
  readonly ratesResponse?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<Response>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly museUsageHome?: MuseUsageHome.MuseUsageHome["Service"];
}) =>
  layerCursorUsageAccounts(CursorAccountReader.layer).pipe(
    Layer.provideMerge(AntigravityUsage.layer),
    Layer.provideMerge(
      Layer.succeed(
        MuseUsageHome.MuseUsageHome,
        input.museUsageHome ??
          MuseUsageHome.MuseUsageHome.of({
            resolve: () => Effect.succeedSome(undefined),
          }),
      ),
    ),
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(CodexUsageHistory.layer.pipe(Layer.provideMerge(Sqlite.layerMemory))),
    Layer.provideMerge(
      BackgroundPolicy.layer.pipe(
        Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      ),
    ),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), NodePath.join(input.home, input.prefix)),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Platform, input.platform ?? "linux")),
    Layer.provideMerge(Layer.succeed(HostProcess.Hostname, "usage-test-host")),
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
              : Effect.succeed(Response.json(input.ratesDocument ?? {}));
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

/** Records the transcripts the reader opens; `beforeRead` can hold a read while a test acts. */
const watchTranscripts = (beforeRead?: (name: string) => Promise<void>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      // The reader opens files through node:fs/promises, whose ESM exports follow this object.
      const fsPromises: { open: typeof NodeFSP.open } = NodeModule.createRequire(import.meta.url)(
        "node:fs/promises",
      );
      const { open } = fsPromises;
      const watch = {
        opened: [] as Array<{ name: string; reads: number }>,
        openNow: 0,
        peakOpen: 0,
        restore: () => {
          fsPromises.open = open;
          NodeModule.syncBuiltinESMExports();
        },
      };
      fsPromises.open = async (path, ...rest) => {
        const handle = await open(path, ...rest);
        const name = NodePath.basename(String(path));
        if (!name.endsWith(".jsonl")) return handle;
        const file = { name, reads: 0 };
        watch.opened.push(file);
        watch.openNow += 1;
        watch.peakOpen = Math.max(watch.peakOpen, watch.openNow);
        const read = handle.read.bind(handle);
        const close = handle.close.bind(handle);
        return Object.assign(handle, {
          read: async (...args: Parameters<typeof read>) => {
            file.reads += 1;
            await beforeRead?.(name);
            return read(...args);
          },
          close: async () => {
            await close();
            watch.openNow -= 1;
          },
        });
      };
      NodeModule.syncBuiltinESMExports();
      return watch;
    }),
    ({ restore }) => Effect.sync(restore),
  );

function totalOutputTokens(summary: { buckets: readonly { totals: { outputTokens: number } }[] }) {
  return summary.buckets.reduce((sum, bucket) => sum + bucket.totals.outputTokens, 0);
}

const CURSOR_NOW = Date.parse("2026-08-02T12:00:00Z");
const HOUR_MS = 60 * 60 * 1000;

function makeFakeCursor() {
  const accountKey = "account-a";
  const state = {
    events: [] as { readonly timestampMs: number; readonly outputTokens: number }[],
    calls: [] as { readonly sinceMs: number; readonly untilMs: number }[],
    credentials: [] as unknown[],
  };
  const read = (credential: unknown, sinceMs: number, untilMs: number) =>
    Effect.sync(() => {
      state.calls.push({ sinceMs, untilMs });
      state.credentials.push(credential);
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

const seedCodexHistory = (input: {
  id: string;
  sessionId?: string;
  options?: readonly { id: string; value: string | boolean }[];
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const { id } = input;
    const selection = {
      instanceId: "codex",
      model: "gpt-6-astra",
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
        nativeTurnRef: { driver: "codex", nativeId: id, strength: "strong" },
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
      yield* seedCodexHistory({ id: "missing-first" });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_remove(payload_json, '$.modelSelection')
        WHERE event_id = 'event-missing-first-2'
      `;
      const requests = [
        "fast",
        "ultrafast",
        "legacy-option",
        "standard",
        "fast",
        "missing-first",
      ].map(request);
      const history = yield* CodexUsageHistory.CodexUsageHistory;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      const resolved = yield* history.resolve(requests).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) => {
          statements.push(statement.compile());
          return Effect.succeed(statement);
        }),
      );
      assert.strictEqual(resolved.size, requests.length - 1);
      assert.deepStrictEqual(
        requests.map((item) => resolved.get(item)),
        ["fast", "ultrafast", "fast", "standard", "fast", undefined],
      );
      assert.strictEqual(statements.length, 1);
      const [query, params] = statements[0]!;
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        params,
      ))
        .map((row) => row.detail)
        .join("\n");
      assert.notInclude(plan, "CORRELATED SCALAR SUBQUERY");
      assert.match(
        plan,
        /SEARCH event USING INDEX orchestration_events_v2_run_updated_idx \(stream_id=\?\)/,
      );
    }).pipe(Effect.provide(historyLayer)),
  );
});

describe("UsageService", () => {
  it.effect(
    "isolates sample receipts when another Codex instance is unasked, denied or disabled",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        yield* TestClock.setTime(Date.parse("2026-08-01T10:00:00Z"));
        yield* Effect.gen(function* () {
          const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
            Effect.provide(CodexSampleUsage.layer),
          );
          // Differs from the allowed "codex" only by case.
          const hiddenId = ProviderInstanceId.make("Codex");
          const hidden = {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            config: { homePath: NodePath.join(home, "codex-hidden") },
          };
          const config = yield* ServerSettings.ServerSettingsService;
          const setHidden = (instance: ProviderInstanceConfig) =>
            Effect.flatMap(config.getSettings, (current) =>
              config.updateSettings({
                providerInstances: { ...current.providerInstances, [hiddenId]: instance },
              }),
            );
          for (const [instanceId, outputTokens] of [
            [ProviderInstanceId.make("codex"), 5],
            [hiddenId, 13],
          ] as const) {
            yield* receipts.record({
              instanceId,
              nativeThreadId: String(instanceId),
              nativeTurnId: "turn",
              model: "gpt-6-astra",
              serviceTier: undefined,
              response: {
                responseId: String(instanceId),
                inputTokens: 100,
                cachedInputTokens: 80,
                outputTokens,
              },
            });
          }
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const folded = (id: string) =>
            CodexSampleUsage.instanceDirectory(NodePath, stateDir, id).toLowerCase();
          assert.notStrictEqual(folded("codex"), folded(hiddenId));
          const service = yield* UsageService.make;
          yield* setHidden(hidden);
          const unasked = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(unasked), 5);
          assert.isTrue(unasked.accessRequests?.some((request) => request.instanceId === hiddenId));
          yield* setHidden({ ...hidden, enabled: false, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
          yield* setHidden({ ...hidden, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* setHidden({ ...hidden, usageAccess: "denied" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
          yield* setHidden({ ...hidden, enabled: false, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);

          // Sharing one Codex home still isolates each instance's retained sample root.
          const sharedHidden: ProviderInstanceConfig = {
            ...hidden,
            config: { homePath: NodePath.join(home, "codex") },
          };
          const codexId = ProviderInstanceId.make("codex");
          const setPair = (primary: ProviderInstanceConfig, secondary: ProviderInstanceConfig) =>
            Effect.flatMap(config.getSettings, (current) =>
              config.updateSettings({
                providerInstances: {
                  ...current.providerInstances,
                  [codexId]: primary,
                  [hiddenId]: secondary,
                },
              }),
            );
          const primary: ProviderInstanceConfig = {
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            usageAccess: "allowed",
            config: { homePath: NodePath.join(home, "codex") },
          };
          yield* setPair(primary, { ...sharedHidden, enabled: true, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* service.awaitPersisted;
          yield* setPair(
            { ...primary, enabled: false, usageAccess: "allowed" },
            { ...sharedHidden, enabled: false, usageAccess: "denied" },
          );
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
          yield* setPair(
            { ...primary, enabled: false, usageAccess: "allowed" },
            { ...sharedHidden, enabled: false, usageAccess: "allowed" },
          );
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* setPair(primary, { ...sharedHidden, enabled: false, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* setPair(
            { ...primary, enabled: false, usageAccess: "allowed" },
            { ...sharedHidden, enabled: false, usageAccess: "denied" },
          );
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 5);
        }).pipe(Effect.provide(layerService({ prefix: "sample-isolation", home, settings })));
      }).pipe(Effect.scoped),
  );

  it.effect("counts Codex samples once across refreshes, native copies, and cache restarts", () =>
    Effect.gen(function* () {
      const { home, settings } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-08-01T10:00:00Z"));
      yield* Effect.gen(function* () {
        const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
          Effect.provide(CodexSampleUsage.layer),
        );
        const sample = {
          instanceId: ProviderInstanceId.make("codex"),
          nativeThreadId: "sample-session",
          nativeTurnId: "sample-turn",
          model: "gpt-6-astra",
          serviceTier: "priority",
          response: {
            responseId: "sample-response",
            inputTokens: 100,
            cachedInputTokens: 80,
            outputTokens: 17,
            text: null,
          },
        };
        const service = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 0);
        // A sample that emits no suggestion still consumes tokens.
        yield* receipts.record(sample);
        const first = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(first), 17);
        const bucket = first.buckets.find((item) => item.provider === "codex");
        assert.ok(bucket);
        assert.strictEqual(bucket.totals.uncachedInputTokens, 20);
        assert.strictEqual(bucket.totals.cachedInputTokens, 80);
        assert.strictEqual(bucket.costUsd, 34);
        assert.strictEqual(bucket.fastCostUsd, 34);
        yield* receipts.record(sample);
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const receipt = yield* fs.readFileString(
          NodePath.join(
            CodexSampleUsage.instanceDirectory(NodePath, stateDir, "codex"),
            "sample-session.jsonl",
          ),
        );
        const sessions = NodePath.join(home, "codex", "sessions");
        yield* fs.makeDirectory(sessions, { recursive: true });
        yield* fs.writeFileString(NodePath.join(sessions, "native-copy.jsonl"), receipt);
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 17);
        yield* service.awaitPersisted;
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 17);
      }).pipe(
        Effect.provide(
          layerService({
            prefix: "sample-usage",
            home,
            settings,
            ratesDocument: {
              "gpt-6-astra": {
                input_cost_per_token: 0,
                output_cost_per_token: 1,
                input_cost_per_token_priority: 0,
                output_cost_per_token_priority: 2,
              },
            },
          }),
        ),
      );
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
              { cs: Record<string, unknown>; r: unknown[]; t: unknown[]; mr: number; mt: number[] }
            >;
          };
          const archived = document.files[await NodeFSP.realpath(compressedPath)];
          assert.ok(archived);
          document.files[originalPath] = {
            ...archived,
            r: [],
            t: [],
            mr: 1,
            mt: [Date.parse("2026-08-01T10:00:00Z")],
            cs: { ...archived.cs, malformedRecords: 1 },
          };
          await NodeFSP.writeFile(cachePath, encodeUnknownJsonString(document));
        });
        const base = yield* Effect.promise(() => NodeFSP.stat(cachePath));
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
          await checkScanDelta(cachePath, base);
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
          // Skipped, while the unattributed entries after them still count.
          { ...parent, id: "faux", message: { ...parent.message, provider: "faux" } },
          { type: "usage", id: "faux-usage", provider: "faux", model: "faux-1", usage },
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
    "counts Copilot calls once across forks and prices tokens independently of premium requests",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        const root = NodePath.join(home, "work-copilot", "session-state");
        const call = (id: string, sourceSessionId: string, model: string) =>
          encodeUnknownJsonString({
            type: "session.usage_record",
            id,
            timestamp: "2026-08-01T10:15:00Z",
            data: {
              usage: {
                accounting: { sourceSessionId },
                model,
                cost: 1,
                inputTokens: 100,
                cacheReadTokens: 60,
                cacheWriteTokens: 10,
                outputTokens: 20,
                reasoningTokens: 8,
              },
            },
          }) + "\n";
        const original = call("a", "parent", "claude-example-7.3");
        const child = call("b", "child", "unknown-model");
        const fork = NodePath.join(root, "fork", "events.jsonl");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.join(root, "parent"), { recursive: true });
          await NodeFSP.mkdir(NodePath.dirname(fork), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(root, "parent", "events.jsonl"), original + child);
          await NodeFSP.writeFile(fork, original + child + call("c", "fork", "claude-example-7.3"));
          await NodeFSP.writeFile(
            NodePath.join(root, "other.jsonl"),
            call("d", "other", "unexpected"),
          );
        });
        yield* Effect.gen(function* () {
          const id = ProviderInstanceId.make("copilot-work");
          const config = yield* ServerSettings.ServerSettingsService;
          const defaults = (yield* config.getSettings).providerInstances;
          const setAccess = (
            usageAccess?: "allowed" | "denied",
            directory = NodePath.dirname(root),
          ) =>
            config.updateSettings({
              providerInstances: {
                ...defaults,
                [id]: {
                  driver: ProviderDriverKind.make("githubCopilot"),
                  enabled: true,
                  environment: [{ name: "COPILOT_HOME", value: directory, sensitive: false }],
                  ...(usageAccess ? { usageAccess } : {}),
                },
              },
            });
          yield* setAccess();
          const service = yield* UsageService.make;
          const read = (reader: typeof service) =>
            reader.readSummary({ ...WINDOW, awaitRefresh: true });
          const pending = yield* read(service);
          assert.deepStrictEqual(pending.accessRequests?.find((r) => r.instanceId === id)?.paths, [
            root,
          ]);
          assert.isEmpty(pending.buckets);
          yield* setAccess("allowed");
          const first = yield* read(service);
          assert.lengthOf(first.buckets, 2);
          const priced = first.buckets.find((b) => b.model === "claude-example-7.3");
          assert.strictEqual(priced?.provider, "githubCopilot");
          assert.strictEqual(priced?.records, 2);
          assert.deepStrictEqual(priced?.totals, {
            uncachedInputTokens: 60,
            cachedInputTokens: 120,
            cacheCreationTokens: 20,
            outputTokens: 40,
            reasoningTokens: 16,
          });
          assert.closeTo(priced?.costUsd ?? NaN, 0.000352, 1e-12);
          assert.strictEqual(
            first.buckets.find((b) => b.model === "unknown-model")?.unpricedRecords,
            1,
          );
          yield* service.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.appendFile(fork, call("e", "fork", "unknown-model")));
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* read(restarted)), 80);
          yield* restarted.awaitPersisted;
          yield* setAccess("allowed", NodePath.join(home, "other-copilot"));
          const moved = yield* UsageService.make;
          assert.isEmpty((yield* moved.readSummary({ ...WINDOW, provisional: true })).buckets);
          yield* setAccess("denied");
          assert.isEmpty((yield* read(restarted)).buckets);
        }).pipe(
          Effect.provide(
            layerService({
              prefix: "usage-copilot",
              home,
              settings,
              ratesDocument: {
                "claude-example-7-3": {
                  input_cost_per_token: 0.000002,
                  output_cost_per_token: 0.000004,
                  cache_read_input_token_cost: 0.0000001,
                  cache_creation_input_token_cost: 0.000003,
                },
              },
            }),
          ),
        );
      }).pipe(Effect.scoped),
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
          Effect.provide(
            layerService({
              prefix: "usage-muse",
              home,
              environment: { XDG_DATA_HOME: NodePath.dirname(museHome) },
              museUsageHome: MuseUsageHome.MuseUsageHome.of({
                resolve: ({ environment }) =>
                  Effect.succeedSome(NodePath.join(environment.XDG_DATA_HOME ?? home, "muse")),
              }),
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
      const museReady = yield* Deferred.make<string>();
      const museHome = NodePath.join(home, "muse");
      yield* Effect.promise(() =>
        NodeFSP.mkdir(NodePath.join(museHome, "sessions"), { recursive: true }),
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
        yield* Deferred.succeed(museReady, museHome);
        return [pending, yield* Fiber.join(refresh)] as const;
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-muse-pending",
            home,
            museUsageHome: MuseUsageHome.MuseUsageHome.of({
              resolve: ({ awaitRefresh }) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(museStarted, undefined);
                  if (awaitRefresh) {
                    return Option.some(yield* Deferred.await(museReady));
                  }
                  const ready = yield* Deferred.poll(museReady);
                  return Option.isSome(ready) ? Option.some(yield* ready.value) : Option.none();
                }),
            }),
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
          if (Option.isSome(testCase.stored)) {
            const host = yield* ProviderHost.ProviderHost;
            const credentials = yield* host.credentials(
              "cursor",
              ProviderInstanceId.make("cursor"),
            );
            yield* credentials.set(testCase.stored.value);
          }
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

        yield* service.awaitPersisted;
        yield* setClaude({ ...claude, enabled: false, usageAccess: "allowed" });
        yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 17)));
        const paused = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(paused), 5);
        assert.deepStrictEqual(paused.accessRequests, []);

        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 5);
        yield* setClaude({ ...claude, enabled: false });
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 0);
        yield* setClaude({ ...claude, enabled: false, usageAccess: "denied" });
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 0);
        yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 22);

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
    "does not cache transcripts read by an in-flight scan after the instance is disabled",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, transcript, settings } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const claudeId = ProviderInstanceId.make("claudeAgent");
        const claude = settings.providerInstances[claudeId]!;
        let disableMidScan: (() => Effect.Effect<void>) | undefined;
        const baseLayer = layerService({
          prefix: "usage-service-inflight-disable-test",
          home,
          settings,
        });
        const wrappedFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            exists: (target) =>
              Effect.gen(function* () {
                if (disableMidScan !== undefined && target.includes("claude")) {
                  const run = disableMidScan;
                  disableMidScan = undefined;
                  yield* run();
                }
                return yield* fs.exists(target);
              }),
          })),
        ).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const setClaude = (instance: ProviderInstanceConfig) =>
            Effect.flatMap(settingsService.getSettings, (current) =>
              settingsService.updateSettings({
                providerInstances: { ...current.providerInstances, [claudeId]: instance },
              }),
            );
          const service = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
          yield* service.awaitPersisted;

          disableMidScan = () =>
            Effect.gen(function* () {
              yield* setClaude({ ...claude, enabled: false, usageAccess: "allowed" });
              yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 17)));
            }).pipe(Effect.orDie);
          const reading = Promise.withResolvers<void>();
          const resume = Promise.withResolvers<void>();
          let readingFiles = 0;
          const transcripts = yield* watchTranscripts(async (name) => {
            if (!name.startsWith("queued-")) return;
            if (++readingFiles === 2) reading.resolve();
            await resume.promise;
          });
          const inFlightDisabled = yield* service.readSummary(WINDOW);
          assert.deepStrictEqual(transcripts.opened, []);
          assert.strictEqual(totalOutputTokens(inFlightDisabled), 5);
          yield* service.awaitPersisted;

          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 5);
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 5);
          yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 22);

          // Revoking access mid-scan drops both fresh and cached data from the in-flight response.
          const hasClaudeSource = (summary: UsageSummary) =>
            summary.sources.some((source) => source.fingerprint.provider === "claude");
          disableMidScan = () =>
            Effect.gen(function* () {
              yield* setClaude({ ...claude, enabled: true, usageAccess: "denied" });
              yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(3, 11)));
            }).pipe(Effect.orDie);
          const inFlightRevokedFresh = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(inFlightRevokedFresh), 0);
          assert.isFalse(hasClaudeSource(inFlightRevokedFresh));
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 0);

          yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 33);

          disableMidScan = () =>
            setClaude({ ...claude, enabled: true, usageAccess: "denied" }).pipe(Effect.orDie);
          const inFlightRevokedCached = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(inFlightRevokedCached), 0);
          assert.isFalse(hasClaudeSource(inFlightRevokedCached));

          yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 33);
          disableMidScan = () =>
            setClaude({ ...claude, enabled: true, usageAccess: "denied" }).pipe(Effect.orDie);
          const inFlightRevokedProvisional = yield* restarted.readSummary({
            ...WINDOW,
            provisional: true,
          });
          assert.strictEqual(totalOutputTokens(inFlightRevokedProvisional), 0);
          assert.isFalse(hasClaudeSource(inFlightRevokedProvisional));

          // Revoke after both readers start. No queued transcript may open afterward.
          yield* setClaude({ ...claude, enabled: true, usageAccess: "allowed" });
          for (let i = 0; i < 3; i++) {
            yield* Effect.promise(() =>
              NodeFSP.writeFile(
                NodePath.join(NodePath.dirname(transcript), "queued-" + i + ".jsonl"),
                claudeLine(10 + i, 2),
              ),
            );
          }
          const pending = yield* Effect.forkChild(restarted.readSummary(WINDOW));
          yield* Effect.promise(() => reading.promise);
          const opened = transcripts.opened.length;
          yield* setClaude({ ...claude, enabled: true, usageAccess: "denied" });
          resume.resolve();
          assert.strictEqual(totalOutputTokens(yield* Fiber.join(pending)), 0);
          assert.strictEqual(transcripts.opened.length, opened);
          for (const file of transcripts.opened) {
            if (file.name.startsWith("queued-")) assert.strictEqual(file.reads, 1);
          }
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(baseLayer, wrappedFs)));
      }),
  );

  it.effect(
    "excludes a revoked shared-home Codex owner from the in-flight response while keeping allowed owners",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home } = yield* setup;
        const codexHome = NodePath.join(home, "codex");
        const sessionsDir = NodePath.join(codexHome, "sessions");
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(sessionsDir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(sessionsDir, "r1.jsonl"),
            [
              encodeUnknownJsonString({
                type: "session_meta",
                payload: { id: "codex-shared", model_provider: "openai" },
              }),
              encodeUnknownJsonString({
                type: "turn_context",
                payload: { model: "gpt-6-astra", turn_id: "shared-turn" },
              }),
              encodeUnknownJsonString({
                type: "event_msg",
                timestamp: "2026-08-01T10:00:00Z",
                payload: {
                  type: "token_count",
                  info: { last_token_usage: { input_tokens: 10, output_tokens: 10 } },
                },
              }),
            ].join("\n") + "\n",
          );
        });
        const codexAId = ProviderInstanceId.make("codex");
        const codexBId = ProviderInstanceId.make("codex-b");
        const codexA: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed",
          config: { homePath: codexHome },
        };
        const codexB: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed",
          config: { homePath: codexHome },
        };
        let onSampleBExists: (() => Effect.Effect<void>) | undefined;
        let sampleBDir = "";
        const baseLayer = layerService({
          prefix: "usage-service-shared-revoke-inflight",
          home,
          settings: { providerInstances: { [codexAId]: codexA, [codexBId]: codexB } },
        });
        const wrappedFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            exists: (target) =>
              Effect.gen(function* () {
                if (onSampleBExists !== undefined && sampleBDir && target === sampleBDir) {
                  const run = onSampleBExists;
                  onSampleBExists = undefined;
                  yield* run();
                }
                return yield* fs.exists(target);
              }),
          })),
        ).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          sampleBDir = CodexSampleUsage.instanceDirectory(NodePath, stateDir, codexBId);
          const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
            Effect.provide(CodexSampleUsage.layer),
          );
          for (const [instanceId, outputTokens] of [
            [codexAId, 20],
            [codexBId, 40],
          ] as const) {
            yield* receipts.record({
              instanceId,
              nativeThreadId: String(instanceId),
              nativeTurnId: "t1",
              model: "gpt-6-astra",
              serviceTier: undefined,
              response: {
                responseId: `resp-${instanceId}`,
                inputTokens: 100,
                cachedInputTokens: 0,
                outputTokens,
              },
            });
          }
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const setPair = (a: ProviderInstanceConfig, b: ProviderInstanceConfig) =>
            Effect.flatMap(settingsService.getSettings, (current) =>
              settingsService.updateSettings({
                providerInstances: {
                  ...current.providerInstances,
                  [codexAId]: a,
                  [codexBId]: b,
                },
              }),
            );
          let revokeDuringLookup = false;
          const history = yield* CodexUsageHistory.CodexUsageHistory;
          const service = yield* UsageService.make.pipe(
            Effect.provideService(CodexUsageHistory.CodexUsageHistory, {
              resolve: (requests) =>
                history
                  .resolve(requests)
                  .pipe(
                    Effect.tap(() =>
                      revokeDuringLookup
                        ? setPair(codexA, { ...codexB, usageAccess: "denied" }).pipe(Effect.orDie)
                        : Effect.void,
                    ),
                  ),
            }),
          );
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 70);

          // Revoking B mid-scan drops B's cached and fresh receipts while keeping active A and shared sessions.
          onSampleBExists = () =>
            Effect.gen(function* () {
              yield* setPair(codexA, { ...codexB, usageAccess: "denied" });
              yield* receipts.record({
                instanceId: codexBId,
                nativeThreadId: "codex-b-new",
                nativeTurnId: "t2",
                model: "gpt-6-astra",
                serviceTier: undefined,
                response: {
                  responseId: "resp-b2",
                  inputTokens: 100,
                  cachedInputTokens: 0,
                  outputTokens: 9,
                },
              });
            }).pipe(Effect.orDie);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 30);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 30);

          // Disabling A (allowed) while revoking B (denied) mid-scan keeps A's history and shared sessions.
          yield* setPair(codexA, codexB);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 79);
          onSampleBExists = () =>
            setPair(
              { ...codexA, enabled: false, usageAccess: "allowed" },
              { ...codexB, usageAccess: "denied" },
            ).pipe(Effect.orDie);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 30);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 30);

          // Revoking both owners mid-scan excludes every root and source from the in-flight response.
          yield* setPair(codexA, codexB);
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 79);
          onSampleBExists = () =>
            setPair(
              { ...codexA, usageAccess: "denied" },
              { ...codexB, usageAccess: "denied" },
            ).pipe(Effect.orDie);
          const noneAllowed = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(noneAllowed), 0);
          assert.deepStrictEqual(noneAllowed.sources, []);

          // Walk/stat failure inside a revoked sibling root does not mark remaining allowed roots partial or suppress scan coverage.
          yield* setPair(codexA, codexB);
          const badLink = NodePath.join(sampleBDir, "loop.jsonl");
          yield* Effect.promise(() => NodeFSP.symlink(badLink, badLink));
          const bothWithBadLink = yield* service.readSummary(WINDOW);
          assert.strictEqual(bothWithBadLink.sources[0]?.status, "partial");
          yield* TestClock.adjust("2 minutes");
          const scanAtMs = yield* Clock.currentTimeMillis;
          revokeDuringLookup = true;
          const afterRevokingBadRoot = yield* service.readSummary(WINDOW);
          revokeDuringLookup = false;
          assert.strictEqual(totalOutputTokens(afterRevokingBadRoot), 30);
          assert.strictEqual(afterRevokingBadRoot.sources.length, 1);
          assert.strictEqual(afterRevokingBadRoot.sources[0]?.status, "ok");
          assert.strictEqual(afterRevokingBadRoot.sources[0]?.message, null);
          yield* setPair(
            { ...codexA, enabled: false, usageAccess: "allowed" },
            { ...codexB, usageAccess: "denied" },
          );
          yield* TestClock.adjust("1 minute");
          const retainedCoverage = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(retainedCoverage), 30);
          assert.strictEqual(Date.parse(retainedCoverage.readAt), scanAtMs);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(baseLayer, wrappedFs)));
      }),
  );

  it.effect(
    "fails closed on retained snapshot errors and revalidates retained grants after async pricing",
    () =>
      Effect.gen(function* () {
        const { transcript, home } = yield* setup;
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            transcript,
            claudeLine(1, 5, "2026-08-01T12:00:00Z", "claude-unlisted-repro"),
          ),
        );
        const claudeId = ProviderInstanceId.make("claudeAgent");
        let failSnapshots = false;
        let onRatesRequest: (() => Effect.Effect<void>) | undefined;
        let ratesCalls = 0;
        const baseLayer = layerService({
          prefix: "usage-service-retained-fail-closed-pricing",
          home,
          settings: {
            providerInstances: {
              [claudeId]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: true,
                usageAccess: "allowed",
                config: { homePath: NodePath.join(home, "claude") },
              },
            },
          },
          ratesResponse: () =>
            Effect.gen(function* () {
              ratesCalls += 1;
              if (onRatesRequest !== undefined) {
                const run = onRatesRequest;
                onRatesRequest = undefined;
                yield* run();
              }
              return Response.json({
                "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
              });
            }),
        });
        const wrappedSettings = Layer.effect(
          ServerSettings.ServerSettingsService,
          Effect.map(ServerSettings.ServerSettingsService, (svc) => ({
            ...svc,
            withSettingsSnapshot: (use) =>
              failSnapshots
                ? Effect.fail(new Error("settings snapshot unavailable") as never)
                : svc.withSettingsSnapshot(use),
          })),
        ).pipe(Layer.provide(baseLayer));

        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const setClaude = (patch: Partial<ProviderInstanceConfig>) =>
            Effect.flatMap(settingsService.getSettings, (current) =>
              settingsService.updateSettings({
                providerInstances: {
                  ...current.providerInstances,
                  [claudeId]: { ...current.providerInstances[claudeId]!, ...patch },
                },
              }),
            );
          yield* Effect.gen(function* () {
            const first = yield* UsageService.make;
            assert.strictEqual(totalOutputTokens(yield* first.readSummary(WINDOW)), 5);
          }).pipe(Effect.scoped);

          // Disabled-but-allowed history fails closed on snapshot errors without caching, and recovers next read.
          yield* setClaude({ enabled: false, usageAccess: "allowed" });
          yield* Effect.gen(function* () {
            const service = yield* UsageService.make;
            failSnapshots = true;
            const failedRead = yield* service.readSummary(WINDOW);
            failSnapshots = false;
            assert.strictEqual(totalOutputTokens(failedRead), 0);
            assert.deepStrictEqual(failedRead.sources, []);
            const recoveredRead = yield* service.readSummary(WINDOW);
            assert.strictEqual(totalOutputTokens(recoveredRead), 5);
            assert.strictEqual(recoveredRead.sources.length, 1);
          }).pipe(Effect.scoped);

          // Revoking a retained instance during async pricing excludes it from the in-flight response and skips caching.
          yield* TestClock.adjust("10 minutes");
          yield* Effect.gen(function* () {
            const restarted = yield* UsageService.make;
            const callsBefore = ratesCalls;
            onRatesRequest = () =>
              setClaude({ enabled: false, usageAccess: "denied" }).pipe(Effect.orDie);
            const revokedDuringPricing = yield* restarted.readSummary(WINDOW);
            assert.isAbove(ratesCalls, callsBefore);
            assert.strictEqual(totalOutputTokens(revokedDuringPricing), 0);
            assert.deepStrictEqual(revokedDuringPricing.sources, []);

            // Re-allowing preserves retained history when grants stay allowed through pricing.
            yield* setClaude({ enabled: false, usageAccess: "allowed" });
            const allowedRead = yield* restarted.readSummary(WINDOW);
            assert.strictEqual(totalOutputTokens(allowedRead), 5);
            assert.strictEqual(allowedRead.sources.length, 1);
          }).pipe(Effect.scoped);
        }).pipe(Effect.provide(Layer.merge(baseLayer, wrappedSettings)));
      }),
  );

  it.effect(
    "asks without waiting on remote pricing when nothing is allowed, then prices once allowed",
    () =>
      Effect.gen(function* () {
        const { transcript, home } = yield* setup;
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const claude = {
          driver: ProviderDriverKind.make("claudeAgent"),
          config: { homePath: NodePath.join(home, "claude") },
          enabled: true,
        };
        const disabledAllowed = {
          driver: ProviderDriverKind.make("codex"),
          enabled: false,
          usageAccess: "allowed" as const,
        };
        const provisional = { ...WINDOW, provisional: true };
        const ratePayload = () =>
          Response.json({
            "claude-fable-5": { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 },
          });

        let coldFetches = 0;
        yield* Effect.gen(function* () {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const setInstances = (providerInstances: Record<string, ProviderInstanceConfig>) =>
            settingsService.updateSettings({ providerInstances });
          yield* setInstances({
            [ProviderInstanceId.make("claudeAgent")]: claude,
            [ProviderInstanceId.make("codex")]: disabledAllowed,
          });
          const service = yield* UsageService.make;
          const asked = yield* service.readSummary(provisional);
          assert.deepStrictEqual(asked.buckets, []);
          assert.strictEqual(asked.pricing.status, "unavailable");
          assert.isTrue(
            asked.accessRequests?.some((request) => request.instanceId === "claudeAgent"),
          );
          assert.strictEqual(coldFetches, 0);

          yield* setInstances({
            [ProviderInstanceId.make("claudeAgent")]: { ...claude, usageAccess: "allowed" },
            [ProviderInstanceId.make("codex")]: disabledAllowed,
          });
          const priced = yield* service.readSummary(provisional);
          assert.strictEqual(coldFetches, 1);
          assert.strictEqual(priced.pricing.status, "fresh");
          assert.closeTo(priced.buckets[0]?.costUsd ?? -1, 0.00035, 1e-12);
          assert.deepStrictEqual(priced.buckets, (yield* service.readSummary(WINDOW)).buckets);
        }).pipe(
          Effect.scoped,
          Effect.provide(
            layerService({
              prefix: "usage-service-ungranted-pricing",
              home,
              settings: { providerInstances: {} },
              ratesResponse: () => {
                coldFetches += 1;
                return Effect.succeed(ratePayload());
              },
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
        const firstUsage = counted(100, 20, 100, 20);
        const bad = counted(10, 2, 130, 28);
        // Cross the reader's projection threshold so cumulative fields must survive selection.
        const stale = counted(20, 5, 100, 20).replace(
          '"payload":',
          '"padding":' + encodeUnknownJsonString("x".repeat(9 * 1024 * 1024)) + ',"payload":',
        );
        let content = [
          encodeUnknownJsonString({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
          firstUsage,
          stale,
          tier("priority"),
          bad,
        ].join("\n");
        const initialMtimeSeconds = yield* Effect.promise(async () => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(transcript, content);
          const stat = await NodeFSP.stat(transcript);
          const wholeSecond = Math.floor(stat.mtimeMs / 1000);
          await NodeFSP.utimes(transcript, wholeSecond, wholeSecond);
          return wholeSecond;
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
          const first = yield* UsageService.make;
          const cold = yield* first.readSummary(WINDOW);
          verify(cold, 20, 20, 1);
          yield* first.awaitPersisted;
          const restarted = yield* UsageService.make;
          // Blank the file at the exact same size and mtime: any re-read would drop all 20 tokens.
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(transcript, Buffer.alloc(Buffer.byteLength(content), 0x20));
            await NodeFSP.utimes(transcript, initialMtimeSeconds, initialMtimeSeconds);
          });
          verify(yield* first.readSummary(WINDOW), 20, 20, 1);
          verify(yield* restarted.readSummary(WINDOW), 20, 20, 1);

          // Leave the earlier usage line blanked while restoring the guard bytes and appending:
          // only incremental resume from the persisted offset retains the original 20 tokens.
          const append = "\n" + counted(10, 2, 140, 30) + "\n";
          const resumedPrefix = content.replace(
            firstUsage,
            " ".repeat(Buffer.byteLength(firstUsage)),
          );
          content += append;
          yield* Effect.promise(() => NodeFSP.writeFile(transcript, resumedPrefix + append));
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
          assert.strictEqual(replaced.buckets[0]?.totals.reasoningTokens, 0);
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
    "keeps Claude fork sessions distinct when the original is replaced and the cache restarts",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const fork = NodePath.join(NodePath.dirname(transcript), "fork.jsonl");
        const line = (id: number, session: string) => claudeLine(id, id, "claude-fable-5", session);
        yield* Effect.promise(() =>
          NodeFSP.writeFile(transcript, line(1, "original") + line(2, "original")),
        );
        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          yield* service.readSummary(WINDOW);
          yield* Effect.promise(() =>
            NodeFSP.writeFile(fork, line(1, "fork") + line(2, "fork") + line(3, "fork")),
          );
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 6);
          yield* service.awaitPersisted;
          yield* Effect.promise(() => NodeFSP.writeFile(transcript, line(4, "replacement")));
          const summary = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 10);
          assert.strictEqual(summary.buckets[0]?.sessions, 2);
          assert.strictEqual(
            summary.sources.find((s) => s.fingerprint.provider === "claude")?.distinctSessions,
            2,
          );
          assert.closeTo(summary.buckets[0]?.costUsd ?? 0, 40 * 1e-5 + 10 * 5e-5, 1e-12);
          assert.strictEqual((yield* service.readSummary(HOURLY)).buckets[0]?.sessions, 2);
          yield* service.awaitPersisted;
          const restored = yield* UsageService.make;
          assert.deepStrictEqual((yield* restored.readSummary(WINDOW)).buckets, summary.buckets);
        }).pipe(
          Effect.provide(
            layerService({ prefix: "usage-fork", home, settings, ratesDocument: COPY_RATES }),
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
              if (version === 4) {
                delete file.cs.speed;
                delete file.cs.lastCumulativeUsage;
                delete file.cs.malformedRecords;
              } else if (path === livePath) {
                file.r = [];
                file.mr = 1;
                file.cs.malformedRecords = 1;
              }
            }
            const text = encodeUnknownJsonString({ ...document, version });
            await NodeFSP.rm(cachePath);
            await NodeFSP.writeFile(legacyPath, text);
            await NodeFSP.rm(deleted);
            await NodeFSP.mkdir(`${cachePath}.stale`);
            await NodeFSP.utimes(`${cachePath}.stale`, 0, 0);
            await NodeFSP.mkdir(`${cachePath}.active`);
            const abandonedWrite = NodePath.join(stateDir, "t3-write-abandoned");
            await NodeFSP.mkdir(abandonedWrite);
            await NodeFSP.writeFile(NodePath.join(abandonedWrite, "contents.tmp"), "partial");
            await NodeFSP.utimes(abandonedWrite, 0, 0);
          });

          const upgraded = yield* UsageService.make;
          const summary = yield* upgraded.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(summary), 30);
          assert.strictEqual(
            summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
            60 + 20 * (version === 4 ? 1 : 2),
          );
          yield* upgraded.awaitPersisted;
          assert.deepStrictEqual(
            (yield* Effect.promise(() => NodeFSP.readdir(stateDir)))
              .filter((name) => name.startsWith("usage-scan-cache"))
              .toSorted(),
            [SCAN_CACHE_FILE_NAME, `${SCAN_CACHE_FILE_NAME}.active`],
          );
          assert.deepStrictEqual(
            (yield* Effect.promise(() => NodeFSP.readdir(stateDir))).filter((name) =>
              name.startsWith("t3-write-"),
            ),
            [],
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
          yield* Effect.forEach(files, (file) => Effect.promise(() => NodeFSP.rm(file.path)), {
            concurrency: "unbounded",
            discard: true,
          });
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

  it.effect.each(["http", "empty"] as const)(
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
            return Effect.succeed(
              failure === "http"
                ? Response.json(ratesDocument, { status: 503 })
                : Response.json({}),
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
    "parses each cold or grown transcript once across overlapping windows and keeps the settled summary cached",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const paths = Array.from({ length: 12 }, (_, i) =>
          NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
        );
        yield* Effect.forEach(paths, (file, i) =>
          Effect.promise(() =>
            NodeFSP.writeFile(file, claudeLine(i, i + 1, "claude-fable-5", `session-${i % 5}`)),
          ),
        );
        const windows = ["2026-07-01", "2026-07-20", "2026-07-31"].map(
          (sinceDay): UsageSummaryInput => ({ ...WINDOW, sinceDay: UsageDay.make(sinceDay) }),
        );
        const serviceLayer = (prefix: string) =>
          layerService({ prefix, home, settings, ratesDocument: COPY_RATES });
        const sequential = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          return yield* Effect.forEach(windows, (input) => service.readSummary(input));
        }).pipe(Effect.provide(serviceLayer("overlap-sequential")));

        const parsedFiles: unknown[] = [];
        let dirScans = 0;
        const parseTracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (options.name === "UsageService.scanTranscriptDir") {
                dirScans += 1;
                const parsed = span.attributes.get("usage.files_parsed");
                if (parsed !== undefined) parsedFiles.push(parsed);
              }
            };
            return span;
          },
        });
        const { overlapping, followUpDirScans, grown, peakOpen } = yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const transcripts = yield* watchTranscripts();
          const readOverlapping = Effect.forEach(windows, (input) => service.readSummary(input), {
            concurrency: "unbounded",
          });
          const overlapping = yield* readOverlapping;
          // Every overlapping window reused the settled cold cache entries, so a follow-up maxStaleMs read hits summaryCache.
          const scansBefore = dirScans;
          const cached = yield* Effect.forEach(windows, (input) =>
            service.readSummary({ ...input, maxStaleMs: 60_000 }),
          );
          for (const [index, summary] of cached.entries()) {
            assert.strictEqual(summary.revision, overlapping[index]!.revision);
          }
          const followUpDirScans = dirScans - scansBefore;
          yield* Effect.forEach(paths, (file, i) =>
            Effect.promise(() =>
              NodeFSP.appendFile(file, claudeLine(20 + i, 1, "claude-fable-5", `session-${i % 5}`)),
            ),
          );
          const grown = yield* readOverlapping;
          return { overlapping, followUpDirScans, grown, peakOpen: transcripts.peakOpen };
        }).pipe(Effect.withTracer(parseTracer), Effect.provide(serviceLayer("overlap-concurrent")));

        // Each window scans the same 12 transcripts, cold and then grown; only one scan parses each.
        assert.strictEqual(
          parsedFiles.reduce((sum: number, count) => sum + Number(count), 0),
          paths.length * 2,
        );
        assert.isAtMost(peakOpen, 2);
        assert.strictEqual(followUpDirScans, 0);
        for (const summary of grown) assert.strictEqual(totalOutputTokens(summary), 90);
        for (const [index, summary] of overlapping.entries()) {
          assert.strictEqual(totalOutputTokens(summary), 78);
          assert.deepStrictEqual(summary.buckets, sequential[index]!.buckets);
          assert.deepStrictEqual(summary.sources, sequential[index]!.sources);
        }
      }).pipe(Effect.scoped),
  );

  it.effect(
    "stops reading when a scan fails, without delaying saved answers or the next scan",
    () =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const large = NodePath.join(NodePath.dirname(transcript), "large.jsonl");
        const reading = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        const transcripts = yield* watchTranscripts(async (name) => {
          if (name !== "large.jsonl") return;
          reading.resolve();
          await disk.promise;
        });
        let otherSource: Effect.Effect<[], UsageReadError> = Effect.succeed([]);
        const service = yield* UsageService.make.pipe(
          Effect.provideService(AntigravityUsage.AntigravityUsage, {
            scan: ({ fromMemory }) =>
              fromMemory ? Effect.succeed([]) : Effect.suspend(() => otherSource),
            awaitPersisted: Effect.void,
          }),
          Effect.provide(layerService({ prefix: "usage-service-failed-scan", home, settings })),
        );
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(0, 5)));
        yield* service.readSummary(WINDOW);

        // Each line fills a read of its own, so a read that nothing stops makes at least 40.
        const lines = Array.from(
          { length: 40 },
          (_, i) => `${" ".repeat(256 * 1024)}\n${claudeLine(i + 1, 1)}`,
        );
        yield* Effect.promise(() => NodeFSP.writeFile(large, lines.join("")));
        const failure = yield* Deferred.make<[], UsageReadError>();
        otherSource = Deferred.await(failure);
        const failed = yield* Effect.forkChild(Effect.flip(service.readSummary(WINDOW)));
        yield* Effect.promise(() => reading.promise);
        const saved = yield* service.readSummary({ ...WINDOW, provisional: true });
        assert.strictEqual(totalOutputTokens(saved), 5);

        yield* Deferred.fail(
          failure,
          new UsageReadError({ reason: "scanFailed", detail: "Another source could not be read." }),
        );
        disk.resolve();
        assert.strictEqual((yield* Fiber.join(failed)).reason, "scanFailed");
        assert.strictEqual(transcripts.openNow, 0);
        const stopped = transcripts.opened.find(({ name }) => name === "large.jsonl");
        assert.isBelow(stopped?.reads ?? Infinity, lines.length);

        otherSource = Effect.succeed([]);
        const next = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(next), 5 + lines.length);
      }).pipe(Effect.scoped),
  );

  it.effect("persists only changed transcripts and restores their usage after deletion", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const paths = Array.from({ length: 16 }, (_, i) =>
        NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
      );
      yield* Effect.forEach(paths, (file, i) =>
        Effect.promise(() => NodeFSP.writeFile(file, claudeLine(i, 1))),
      );
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const service = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 16);
        yield* service.awaitPersisted;
        const base = yield* Effect.promise(() => NodeFSP.stat(cachePath));
        for (const i of [0, 1]) {
          yield* Effect.promise(() => NodeFSP.appendFile(paths[i]!, claudeLine(20 + i, 2)));
          const current = i === 0 ? service : yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* current.readSummary(WINDOW)), 18 + i * 2);
          yield* current.awaitPersisted;
          const saved = yield* Effect.promise(() => NodeFSP.stat(cachePath));
          assert.strictEqual(saved.ino, base.ino);
          assert.strictEqual(saved.size, base.size);
          const changes = yield* Effect.promise(() => NodeFSP.stat(`${cachePath}.changes`));
          assert.isBelow(changes.size, base.size);
        }
        yield* Effect.forEach(paths, (file) => Effect.promise(() => NodeFSP.rm(file)));
        const restored = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restored.readSummary(WINDOW)), 20);
        yield* restored.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-incremental", home, settings })),
      );
    }),
  );

  it.effect("persists walked files ahead of deleted copies without replacing the base", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      yield* TestClock.setTime(Date.parse("2026-08-03T12:00:00Z"));
      const expired = `${transcript}-old.jsonl`;
      yield* Effect.promise(() => seedOldTranscript(expired, 2, 11));
      const paths = Array.from({ length: 16 }, (_, i) => `${transcript}-${i}.jsonl`);
      yield* Effect.forEach(paths, (file, i) =>
        Effect.promise(() => NodeFSP.writeFile(file, claudeLine(1, 5, `copy-${i}`))),
      );
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const service = yield* UsageService.make;
        const first = yield* service.readSummary(HOURLY);
        yield* service.awaitPersisted;
        const base = yield* Effect.promise(() => NodeFSP.stat(cachePath));
        const firstPath = paths.find((_, i) => first.buckets.some((b) => b.model === `copy-${i}`));
        assert.ok(firstPath);
        yield* Effect.promise(() => NodeFSP.rm(firstPath));
        const reordered = yield* service.readSummary(HOURLY);
        assert.notDeepEqual(reordered.buckets, first.buckets);
        yield* service.awaitPersisted;
        const checkDelta = Effect.promise(() => checkScanDelta(cachePath, base));
        yield* checkDelta;
        yield* Effect.promise(async () => {
          for (const file of paths) if (file !== firstPath) await NodeFSP.rm(file);
          await NodeFSP.rm(expired);
          await seedOldTranscript(transcript, 1, 7, "new-owner");
        });
        const next = yield* UsageService.make;
        const exact = yield* next.readSummary(HOURLY);
        assert.strictEqual(totalOutputTokens(exact), 18);
        assert.isTrue(exact.buckets.some((bucket) => bucket.model === "new-owner"));
        yield* next.awaitPersisted;
        yield* checkDelta;
        const restarted = yield* UsageService.make;
        const restored = yield* restarted.readSummary({ ...HOURLY, provisional: true });
        assert.isTrue(restored.sources.some((source) => source.refreshing));
        assert.deepStrictEqual(restored.buckets, exact.buckets);
        assert.deepStrictEqual((yield* restarted.readSummary(HOURLY)).buckets, exact.buckets);
        const config = yield* ServerSettings.ServerSettingsService;
        yield* config.updateSettings({ usageHistoryRetentionDays: 1 });
        yield* Effect.promise(() => NodeFSP.rm(transcript));
        const pruned = yield* restarted.readSummary(HOURLY);
        assert.strictEqual(totalOutputTokens(pruned), 5);
        assert.deepStrictEqual(
          pruned.buckets,
          reordered.buckets.filter((b) => b.model.startsWith("copy-")),
        );
        yield* restarted.awaitPersisted;
        yield* checkDelta;
        yield* config.updateSettings({ usageHistoryRetentionDays: "unlimited" });
        const widened = yield* UsageService.make;
        assert.deepStrictEqual((yield* widened.readSummary(HOURLY)).buckets, pruned.buckets);
        yield* widened.awaitPersisted;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-delta-order", home, settings })),
      );
    }),
  );

  it.effect.each(["readable", "malformed", "unreadable"] as const)(
    "merges deleted history from v22, v21 and v20 caches and their %s changes files",
    (changesFile) =>
      Effect.gen(function* () {
        const { transcript, settings, home } = yield* setup;
        const paths = Array.from({ length: 16 }, (_, i) =>
          NodePath.join(NodePath.dirname(transcript), `session-${i}.jsonl`),
        );
        yield* Effect.forEach(paths, (file, i) =>
          Effect.promise(() =>
            i === 0 ? seedOldTranscript(file, i, 100) : NodeFSP.writeFile(file, claudeLine(i, 1)),
          ),
        );
        yield* Effect.gen(function* () {
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const cacheFiles = Effect.promise(async () =>
            (await NodeFSP.readdir(stateDir))
              .filter((name) => /^usage-scan-cache-v2[012]\./.test(name))
              .toSorted(),
          );
          const service = yield* UsageService.make;
          yield* service.readSummary(WINDOW);
          yield* service.awaitPersisted;
          yield* Effect.promise(async () => {
            // The same mtime and a smaller size still replace the snapshot.
            await seedOldTranscript(paths[0]!, 0, 3);
            await NodeFSP.appendFile(paths[1]!, claudeLine(21, 4));
          });
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 22);
          yield* service.awaitPersisted;

          const readable = changesFile === "readable";
          const patches = yield* Effect.promise(async () => {
            const saved = new Map<string, string>();
            for (const suffix of ["", ".changes"]) {
              const document = decodeUnknownJsonString(
                await NodeFSP.readFile(`${cachePath}${suffix}`, "utf8"),
              ) as { files: Record<string, unknown> };
              for (const version of [22, 21, 20]) {
                const files = Object.fromEntries(
                  Object.entries(document.files).filter(([path]) => {
                    const name = NodePath.basename(path);
                    return (
                      version ===
                      (name === "session-0.jsonl" ? 22 : name === "session-1.jsonl" ? 21 : 20)
                    );
                  }),
                );
                const text = encodeUnknownJsonString({
                  ...document,
                  files,
                  version,
                  baseId: String(version),
                });
                const target = NodePath.join(
                  stateDir,
                  `usage-scan-cache-v${version}.json${suffix}`,
                );
                if (suffix === ".changes" && !readable) {
                  saved.set(target, text);
                  if (changesFile === "malformed") await NodeFSP.writeFile(target, "{");
                  else await NodeFSP.mkdir(target);
                } else await NodeFSP.writeFile(target, text);
              }
              await NodeFSP.rm(`${cachePath}${suffix}`);
            }
            for (const file of paths) await NodeFSP.rm(file);
            return saved;
          });

          if (!readable) {
            const upgraded = yield* UsageService.make;
            assert.strictEqual(totalOutputTokens(yield* upgraded.readSummary(WINDOW)), 115);
            yield* upgraded.awaitPersisted;
            yield* Effect.promise(() => NodeFSP.stat(cachePath));
            assert.deepStrictEqual(yield* cacheFiles, [
              "usage-scan-cache-v20.json",
              "usage-scan-cache-v20.json.changes",
              "usage-scan-cache-v21.json",
              "usage-scan-cache-v21.json.changes",
              "usage-scan-cache-v22.json",
              "usage-scan-cache-v22.json.changes",
            ]);
            yield* Effect.promise(async () => {
              for (const [path, text] of patches) {
                await NodeFSP.rm(path, { recursive: true });
                await NodeFSP.writeFile(path, text);
              }
            });
          }

          const merged = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* merged.readSummary(WINDOW)), 22);
          yield* merged.awaitPersisted;
          assert.deepStrictEqual(yield* cacheFiles, []);
          const restarted = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 22);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-changes-upgrade", home, settings })),
        );
      }),
  );

  it.effect("keeps usage that only an older server's v20 snapshot holds", () =>
    Effect.gen(function* () {
      const { transcript, settings, home } = yield* setup;
      const deleted = NodePath.join(NodePath.dirname(transcript), "deleted.jsonl");
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(transcript, claudeLine(1, 10));
        await NodeFSP.writeFile(deleted, claudeLine(2, 5));
      });
      yield* Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const cachePath = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
        const legacyPath = NodePath.join(stateDir, "usage-scan-cache-v20.json");
        const older = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* older.readSummary(WINDOW)), 15);
        yield* older.awaitPersisted;
        const legacySnapshot = yield* Effect.promise(async () => {
          const document = decodeUnknownJsonString(
            await NodeFSP.readFile(cachePath, "utf8"),
          ) as object;
          await NodeFSP.rm(cachePath);
          await NodeFSP.rm(deleted);
          await NodeFSP.writeFile(legacyPath, "{");
          return encodeUnknownJsonString({ ...document, version: 20 });
        });

        const current = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* current.readSummary(WINDOW)), 10);
        yield* current.awaitPersisted;
        yield* Effect.promise(async () => {
          assert.strictEqual(await NodeFSP.readFile(legacyPath, "utf8"), "{");
          await NodeFSP.writeFile(legacyPath, legacySnapshot);
        });

        const merged = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* merged.readSummary(WINDOW)), 15);
        yield* merged.awaitPersisted;
        assert.notInclude(
          yield* Effect.promise(() => NodeFSP.readdir(stateDir)),
          "usage-scan-cache-v20.json",
        );
        const restarted = yield* UsageService.make;
        assert.strictEqual(totalOutputTokens(yield* restarted.readSummary(WINDOW)), 15);
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-v20-snapshot-merge", home, settings })),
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
        const service = yield* UsageService.make.pipe(
          Effect.provide(layerService({ prefix: "usage-service-max-stale", home, settings })),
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
      }),
  );

  it.effect("keeps daily rollups when a rates refresh returns the same prices", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T00:00:00Z"));
      const { transcript, settings, home } = yield* setup;
      const prefix = "usage-service-identical-rates";
      yield* Effect.promise(() =>
        NodeFSP.writeFile(transcript, claudeLine(1, 5) + claudeLine(2, 7)),
      );
      const fable = { input_cost_per_token: 1e-5, output_cost_per_token: 5e-5 };
      const other = { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 };
      // Same prices in a different key order, then a real price change.
      const documents = [
        { "claude-fable-5": fable, "other-model": other },
        { "other-model": other, "claude-fable-5": fable },
        { "claude-fable-5": { ...fable, output_cost_per_token: 1e-4 }, "other-model": other },
      ];
      let fetchCount = 0;
      const scans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          if (options.name === "UsageService.scanSummary") scans.push(span);
          return span;
        },
      });
      const { service, stateDir } = yield* Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const service = yield* UsageService.make;
        return { service, stateDir: config.stateDir };
      }).pipe(
        Effect.provide(
          layerService({
            prefix,
            home,
            settings,
            ratesResponse: () => Effect.succeed(Response.json(documents[fetchCount++])),
          }),
        ),
      );
      const read = Effect.gen(function* () {
        const summary = yield* service.readSummary(WINDOW).pipe(Effect.withTracer(tracer));
        return { summary, rollupsBuilt: scans.at(-1)?.attributes.get("usage.rollups_built") };
      });
      const totalCost = (summary: UsageSummary) =>
        summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0);
      const refresh = Effect.gen(function* () {
        yield* TestClock.adjust("61 seconds");
        return yield* service.refreshRates;
      });
      const readSavedRates = Effect.promise(async () =>
        JSON.parse(
          await NodeFSP.readFile(NodePath.join(stateDir, "usage-model-rates.json"), "utf8"),
        ),
      );

      assert.strictEqual((yield* read).rollupsBuilt, 1);
      const { summary: warm, rollupsBuilt: warmBuilt } = yield* read;
      assert.strictEqual(warmBuilt, 0);

      const identicalPricing = yield* refresh;
      assert.strictEqual(fetchCount, 2);
      const { summary: identical, rollupsBuilt: identicalBuilt } = yield* read;
      assert.strictEqual(identicalBuilt, 0);
      assert.deepStrictEqual(identical.buckets, warm.buckets);
      assert.strictEqual(identical.revision, warm.revision);
      assert.deepStrictEqual(identical.pricing, identicalPricing);
      assert.isAbove(Date.parse(identical.pricing.fetchedAt!), Date.parse(warm.pricing.fetchedAt!));
      const savedIdentical = yield* readSavedRates;
      assert.strictEqual(savedIdentical.fetchedAtMs, Date.parse(identicalPricing.fetchedAt!));
      assert.deepStrictEqual(savedIdentical.document, documents[1]);

      yield* refresh;
      const { summary: changed, rollupsBuilt: changedBuilt } = yield* read;
      assert.strictEqual(changedBuilt, 1);
      assert.closeTo(totalCost(warm), 20 * 1e-5 + 12 * 5e-5, 1e-12);
      assert.closeTo(totalCost(changed), 20 * 1e-5 + 12 * 1e-4, 1e-12);
      assert.notStrictEqual(changed.revision, warm.revision);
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
    "counts archived Codex rollouts once across active, archived, copied, and moved sessions",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
        const { home, settings } = yield* setup;
        const codexHome = NodePath.join(home, "codex");
        const sessions = NodePath.join(codexHome, "sessions");
        const archived = NodePath.join(codexHome, "archived_sessions");
        const copied = NodePath.join(sessions, "copied.jsonl");
        const subagent = NodePath.join(sessions, "subagent.jsonl");
        const legacy = NodePath.join(sessions, "2026", "08", "01", "legacy.jsonl");
        const usageLine = (outputTokens: number, timestamp = "2026-08-01T10:00:00Z") =>
          encodeUnknownJsonString({
            type: "event_msg",
            timestamp,
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          }) + "\n";
        const header = (sessionId: string) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const rollout = (sessionId: string, outputTokens: number) =>
          header(sessionId) + usageLine(outputTokens);
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(NodePath.dirname(legacy), { recursive: true });
          await NodeFSP.mkdir(archived, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(sessions, "live.jsonl"), rollout("live", 10));
          await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
          await NodeFSP.writeFile(copied, rollout("copy", 40));
          await NodeFSP.copyFile(copied, NodePath.join(archived, "copied.jsonl"));
          await NodeFSP.writeFile(subagent, rollout("subagent", 15));
          await NodeFSP.writeFile(legacy, rollout("legacy", 30));
        });
        const realSessions = yield* Effect.promise(() => NodeFSP.realpath(sessions));

        yield* Effect.gen(function* () {
          const service = yield* UsageService.make;
          const first = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(first), 115);
          const codexSources = first.sources.filter(
            (source) => source.fingerprint.provider === "codex",
          );
          assert.strictEqual(codexSources.length, 1);
          assert.strictEqual(codexSources[0]?.status, "ok");
          assert.strictEqual(codexSources[0]?.distinctSessions, 5);
          assert.strictEqual(codexSources[0]?.fingerprint.resolvedHomePath, realSessions);
          yield* service.awaitPersisted;

          // Delegated subagents often write a final turn and move to archived_sessions before the next scan.
          yield* Effect.promise(async () => {
            await NodeFSP.appendFile(subagent, usageLine(25, "2026-08-01T10:05:00Z"));
            await NodeFSP.rename(subagent, NodePath.join(archived, "subagent.jsonl"));
            await NodeFSP.unlink(copied);
            // The archived copy reports the same request by response ID, at its own earlier time.
            await NodeFSP.unlink(legacy);
            await NodeFSP.writeFile(
              NodePath.join(archived, "legacy.jsonl.zst"),
              NodeZlib.zstdCompressSync(
                header("legacy") +
                  encodeUnknownJsonString({
                    type: "token_usage_record",
                    timestamp: "2026-08-01T09:59:58Z",
                    payload: {
                      response_id: "resp_legacy",
                      usage: { input_tokens: 0, output_tokens: 30 },
                    },
                  }) +
                  "\n",
              ),
            );
          });

          const moved = yield* service.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(moved), 140);
          assert.strictEqual(
            moved.sources.find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            5,
          );
          yield* service.awaitPersisted;

          const restarted = yield* UsageService.make;
          const afterRestart = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(afterRestart), 140);
          assert.strictEqual(
            afterRestart.sources.find((source) => source.fingerprint.provider === "codex")
              ?.distinctSessions,
            5,
          );
          yield* restarted.awaitPersisted;

          // Removing archived_sessions still retains cached archived rollouts within the retention window.
          yield* Effect.promise(() => NodeFSP.rm(archived, { recursive: true }));
          const retained = yield* restarted.readSummary(WINDOW);
          assert.strictEqual(totalOutputTokens(retained), 140);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-codex-archived", home, settings })),
        );
      }),
  );

  it.effect("reads each archive when two Codex homes share one sessions directory", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
      const { home } = yield* setup;
      const first = NodePath.join(home, "codex-first");
      const second = NodePath.join(home, "codex-second");
      const rollout = (sessionId: string, outputTokens: number) =>
        [
          { type: "session_meta", payload: { id: sessionId } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          {
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(NodePath.join(first, "sessions"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(first, "archived_sessions"), { recursive: true });
        await NodeFSP.mkdir(NodePath.join(second, "archived_sessions"), { recursive: true });
        await NodeFSP.symlink(
          NodePath.join(first, "sessions"),
          NodePath.join(second, "sessions"),
          "junction",
        );
        await NodeFSP.writeFile(
          NodePath.join(first, "sessions", "live.jsonl"),
          rollout("live", 10),
        );
        await NodeFSP.writeFile(
          NodePath.join(first, "archived_sessions", "a.jsonl"),
          rollout("first-archived", 20),
        );
        await NodeFSP.writeFile(
          NodePath.join(second, "archived_sessions", "b.jsonl"),
          rollout("second-archived", 40),
        );
      });
      const settings = {
        providerInstances: {
          [ProviderInstanceId.make("codex-first")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: first },
          },
          [ProviderInstanceId.make("codex-second")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { homePath: second },
          },
        },
      };

      const summary = yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const original = yield* service.readSummary(WINDOW);
        const preferences = yield* ServerSettings.ServerSettingsService;
        const pause = Effect.fn("UsageService.test.pause")(function* (name: string) {
          const id = ProviderInstanceId.make(name);
          const current = yield* preferences.getSettings;
          yield* preferences.updateSettings({
            providerInstances: {
              ...current.providerInstances,
              [id]: { ...current.providerInstances[id]!, enabled: false },
            },
          });
        });
        yield* pause("codex-second");
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            NodePath.join(second, "archived_sessions", "late.jsonl"),
            rollout("late", 80),
          ),
        );
        assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 70);
        yield* pause("codex-first");
        const paused = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(paused.buckets, original.buckets);
        return paused;
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-codex-shared-sessions", home, settings })),
      );
      assert.strictEqual(totalOutputTokens(summary), 70);
      const codexSources = summary.sources.filter(
        (source) => source.fingerprint.provider === "codex",
      );
      assert.strictEqual(codexSources.length, 1);
      assert.strictEqual(codexSources[0]?.distinctSessions, 3);
    }),
  );

  it.effect("marks Codex partial when archived_sessions is unreadable or sessions is missing", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-08-02T12:00:00Z"));
      const { home, settings } = yield* setup;
      const codexHome = NodePath.join(home, "codex");
      const sessions = NodePath.join(codexHome, "sessions");
      const archived = NodePath.join(codexHome, "archived_sessions");
      const rollout = (sessionId: string, outputTokens: number) =>
        [
          { type: "session_meta", payload: { id: sessionId } },
          { type: "turn_context", payload: { model: "gpt-6-astra" } },
          {
            type: "event_msg",
            timestamp: "2026-08-01T10:00:00Z",
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
            },
          },
        ]
          .map((line) => encodeUnknownJsonString(line))
          .join("\n") + "\n";
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(sessions, { recursive: true });
        await NodeFSP.mkdir(archived, { recursive: true });
        await NodeFSP.writeFile(NodePath.join(sessions, "live.jsonl"), rollout("live", 10));
        await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
      });

      yield* Effect.gen(function* () {
        const service = yield* UsageService.make;
        const complete = yield* service.readSummary(WINDOW);
        assert.strictEqual(totalOutputTokens(complete), 30);
        assert.strictEqual(
          complete.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "ok",
        );
        yield* service.awaitPersisted;

        yield* Effect.promise(async () => {
          await NodeFSP.rm(archived, { recursive: true });
          await NodeFSP.writeFile(archived, "not a directory");
        });
        const unreadable = yield* service.readSummary(WINDOW);
        assert.strictEqual(
          unreadable.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "partial",
        );
        assert.strictEqual(totalOutputTokens(unreadable), 30);

        // An archive-only scan without the active sessions directory reports partial, not ok.
        yield* Effect.promise(async () => {
          await NodeFSP.rm(archived, { force: true });
          await NodeFSP.mkdir(archived, { recursive: true });
          await NodeFSP.writeFile(NodePath.join(archived, "old.jsonl"), rollout("old", 20));
          await NodeFSP.rm(sessions, { recursive: true });
        });
        const archiveOnly = yield* Effect.gen(function* () {
          return yield* (yield* UsageService.make).readSummary(WINDOW);
        }).pipe(
          Effect.scoped,
          Effect.provide(layerService({ prefix: "usage-codex-archive-only", home, settings })),
        );
        assert.strictEqual(totalOutputTokens(archiveOnly), 20);
        assert.strictEqual(
          archiveOnly.sources.find((source) => source.fingerprint.provider === "codex")?.status,
          "partial",
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(layerService({ prefix: "usage-codex-partial", home, settings })),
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

  it.effect(
    "recovers paused Codex sample history from a pre-upgrade legacy shared home across sibling denial and migration without reading disabled archives",
    () =>
      Effect.gen(function* () {
        const { home, settings } = yield* setup;
        yield* TestClock.setTime(Date.parse("2026-08-01T10:00:00Z"));
        const codexHome = NodePath.join(home, "codex");
        const codexId = ProviderInstanceId.make("codex");
        const siblingId = ProviderInstanceId.make("codex-sibling");
        const primary: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed",
          config: { homePath: codexHome },
        };
        const sibling: ProviderInstanceConfig = {
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          usageAccess: "allowed",
          config: { homePath: codexHome },
        };
        const initSettings = {
          ...settings,
          providerInstances: {
            [codexId]: primary,
            [siblingId]: sibling,
          },
        };
        const rollout = (sessionId: string, outputTokens: number) =>
          [
            { type: "session_meta", payload: { id: sessionId } },
            { type: "turn_context", payload: { model: "gpt-6-astra" } },
            {
              type: "event_msg",
              timestamp: "2026-08-01T10:00:00Z",
              payload: {
                type: "token_count",
                info: { last_token_usage: { input_tokens: 0, output_tokens: outputTokens } },
              },
            },
          ]
            .map((line) => encodeUnknownJsonString(line))
            .join("\n") + "\n";
        const sessionsDir = NodePath.resolve(codexHome, "sessions");
        const archivedDir = NodePath.resolve(codexHome, "archived_sessions");
        yield* Effect.promise(() => NodeFSP.mkdir(archivedDir, { recursive: true }));

        yield* Effect.gen(function* () {
          const receipts = yield* CodexSampleUsage.CodexSampleUsage.pipe(
            Effect.provide(CodexSampleUsage.layer),
          );
          yield* receipts.record({
            instanceId: codexId,
            nativeThreadId: "t-primary",
            nativeTurnId: "turn",
            model: "gpt-6-astra",
            serviceTier: undefined,
            response: {
              responseId: "r-primary",
              inputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 5,
            },
          });
          yield* receipts.record({
            instanceId: siblingId,
            nativeThreadId: "t-sibling",
            nativeTurnId: "turn",
            model: "gpt-6-astra",
            serviceTier: undefined,
            response: {
              responseId: "r-sibling",
              inputTokens: 100,
              cachedInputTokens: 0,
              outputTokens: 13,
            },
          });
          const service = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* service.readSummary(WINDOW)), 18);
          yield* service.awaitPersisted;

          const { stateDir } = yield* ServerConfig.ServerConfig;
          const cacheFile = NodePath.join(stateDir, SCAN_CACHE_FILE_NAME);
          const siblingSampleDir = CodexSampleUsage.instanceDirectory(
            NodePath,
            stateDir,
            siblingId,
          );
          const rewritePreUpgrade = Effect.promise(async () => {
            const doc = decodeUnknownJsonString(
              await NodeFSP.readFile(cacheFile, "utf8"),
            ) as Record<string, unknown>;
            const sources = doc.sources as Record<string, Record<string, unknown>>;
            const siblingEntry = Object.values(sources).find((s) => {
              const td = s.transcriptDirs as Record<string, string> | undefined;
              return td !== undefined && Object.hasOwn(td, siblingSampleDir);
            })!;
            const td = siblingEntry.transcriptDirs as Record<string, string>;
            doc.sources = {
              [`codex\0${sessionsDir}`]: {
                dir: siblingEntry.dir,
                volumeId: siblingEntry.volumeId,
                transcriptDirs: {
                  [sessionsDir]: td[sessionsDir],
                  [archivedDir]: td[archivedDir],
                  [siblingSampleDir]: td[siblingSampleDir],
                },
              },
            };
            await NodeFSP.writeFile(cacheFile, encodeUnknownJsonString(doc));
            await NodeFSP.rm(`${cacheFile}.changes`, { force: true });
          });

          // 1. Pre-upgrade legacy cache with only sibling sample root; sibling denied, primary paused.
          yield* rewritePreUpgrade;
          yield* Effect.promise(() =>
            NodeFSP.writeFile(NodePath.join(archivedDir, "late.jsonl"), rollout("late", 80)),
          );
          const cfg = yield* ServerSettings.ServerSettingsService;
          yield* cfg.updateSettings({
            providerInstances: {
              [codexId]: { ...primary, enabled: false, usageAccess: "allowed" },
              [siblingId]: { ...sibling, enabled: false, usageAccess: "denied" },
            },
          });
          const deniedRestart = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* deniedRestart.readSummary(WINDOW)), 5);

          // 2. Sibling migrates legacy key while primary is paused, then sibling is denied across restart.
          yield* Effect.promise(() =>
            NodeFSP.rm(NodePath.join(archivedDir, "late.jsonl"), { force: true }),
          );
          yield* rewritePreUpgrade;
          yield* cfg.updateSettings({
            providerInstances: {
              [codexId]: { ...primary, enabled: false, usageAccess: "allowed" },
              [siblingId]: { ...sibling, enabled: true, usageAccess: "allowed" },
            },
          });
          const migrated = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* migrated.readSummary(WINDOW)), 18);
          yield* migrated.awaitPersisted;

          yield* cfg.updateSettings({
            providerInstances: {
              [codexId]: { ...primary, enabled: false, usageAccess: "allowed" },
              [siblingId]: { ...sibling, enabled: false, usageAccess: "denied" },
            },
          });
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              NodePath.join(archivedDir, "late-after-migrate.jsonl"),
              rollout("late-after-migrate", 80),
            ),
          );
          assert.strictEqual(totalOutputTokens(yield* migrated.readSummary(WINDOW)), 5);
          const afterMigrateRestart = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* afterMigrateRestart.readSummary(WINDOW)), 5);
        }).pipe(
          Effect.provide(
            layerService({ prefix: "legacy-shared-codex", home, settings: initSettings }),
          ),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "keeps retained freshness scoped to covered scan windows across narrow scans, missing roots, and restarts",
    () =>
      Effect.gen(function* () {
        const { transcript, home, settings } = yield* setup;
        const t1 = Date.parse("2026-08-01T12:00:00Z");
        const t2 = Date.parse("2026-08-02T12:00:00Z");
        const t3 = Date.parse("2026-08-10T10:00:00Z");
        const t4 = Date.parse("2026-08-10T12:00:00Z");
        const t5 = Date.parse("2026-08-10T14:00:00Z");
        const t6 = Date.parse("2026-08-10T16:00:00Z");
        const wideWindow: UsageSummaryInput = {
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-08-01"),
          untilDay: UsageDay.make("2026-08-10"),
        };
        const narrowWindow: UsageSummaryInput = {
          timeZone: "UTC",
          sinceDay: UsageDay.make("2026-08-10"),
          untilDay: UsageDay.make("2026-08-10"),
        };
        const claudeId = ProviderInstanceId.make("claudeAgent");
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(transcript, claudeLine(1, 10));
          await NodeFSP.utimes(transcript, t1 / 1000, t1 / 1000);
        });
        yield* TestClock.setTime(t1);
        const envALayer = layerService({ prefix: "narrow-freshness-a", home, settings });
        const envBLayer = layerService({ prefix: "narrow-freshness-b", home, settings });

        // Environment A caches 10 tokens on Aug 1.
        const summaryA1 = yield* Effect.gen(function* () {
          const svc = yield* UsageService.make;
          const s = yield* svc.readSummary(wideWindow);
          yield* svc.awaitPersisted;
          return s;
        }).pipe(Effect.scoped, Effect.provide(envALayer));
        assert.strictEqual(totalOutputTokens(summaryA1), 10);

        // Transcript grows to 20 tokens on Aug 2; Environment B scans wide on Aug 10.
        yield* Effect.promise(async () => {
          await NodeFSP.appendFile(transcript, claudeLine(2, 10));
          await NodeFSP.utimes(transcript, t2 / 1000, t2 / 1000);
        });
        yield* TestClock.setTime(t3);
        const summaryB = yield* Effect.gen(function* () {
          const svc = yield* UsageService.make;
          return yield* svc.readSummary(wideWindow);
        }).pipe(Effect.scoped, Effect.provide(envBLayer));
        assert.strictEqual(totalOutputTokens(summaryB), 20);

        // Environment A scans only Aug 10 at t4, pauses, and is read across a restart.
        yield* TestClock.setTime(t4);
        const {
          inMemoryWide,
          inMemoryNarrow,
          restartedWide,
          restartedNarrow,
          afterWideScan,
          afterMissingRootWide,
          afterMissingRootNarrow,
        } = yield* Effect.gen(function* () {
          const svc = yield* UsageService.make;
          yield* svc.readSummary(narrowWindow);
          yield* svc.awaitPersisted;
          const cfg = yield* ServerSettings.ServerSettingsService;
          const setEnabled = (enabled: boolean) =>
            Effect.flatMap(cfg.getSettings, (cur) =>
              cfg.updateSettings({
                providerInstances: {
                  ...cur.providerInstances,
                  [claudeId]: {
                    ...cur.providerInstances[claudeId]!,
                    enabled,
                    usageAccess: "allowed",
                  },
                },
              }),
            );
          yield* setEnabled(false);
          const inMemoryWide = yield* svc.readSummary(wideWindow);
          const inMemoryNarrow = yield* svc.readSummary(narrowWindow);

          const restarted = yield* UsageService.make;
          const restartedWide = yield* restarted.readSummary(wideWindow);
          const restartedNarrow = yield* restarted.readSummary(narrowWindow);

          // Re-enable and run a full wider scan at t5: wider freshness now advances and persists.
          yield* setEnabled(true);
          yield* TestClock.setTime(t5);
          yield* restarted.readSummary(wideWindow);
          yield* restarted.awaitPersisted;
          yield* setEnabled(false);
          const restartedAfterWide = yield* UsageService.make;
          const afterWideScan = yield* restartedAfterWide.readSummary(wideWindow);

          // Remove the root and run a narrow scan at t6: missing-root branch keeps wide freshness at t5.
          yield* Effect.promise(() =>
            NodeFSP.rm(NodePath.join(home, "claude", "projects"), { recursive: true, force: true }),
          );
          yield* setEnabled(true);
          yield* TestClock.setTime(t6);
          yield* restartedAfterWide.readSummary(narrowWindow);
          yield* restartedAfterWide.awaitPersisted;
          yield* setEnabled(false);
          const restartedAfterMissing = yield* UsageService.make;
          const afterMissingRootWide = yield* restartedAfterMissing.readSummary(wideWindow);
          const afterMissingRootNarrow = yield* restartedAfterMissing.readSummary(narrowWindow);
          return {
            inMemoryWide,
            inMemoryNarrow,
            restartedWide,
            restartedNarrow,
            afterWideScan,
            afterMissingRootWide,
            afterMissingRootNarrow,
          };
        }).pipe(Effect.scoped, Effect.provide(envALayer));

        assert.strictEqual(Date.parse(inMemoryWide.readAt), t1);
        assert.strictEqual(Date.parse(restartedWide.readAt), t1);
        assert.strictEqual(Date.parse(inMemoryNarrow.readAt), t4);
        assert.strictEqual(Date.parse(restartedNarrow.readAt), t4);
        assert.strictEqual(Date.parse(afterWideScan.readAt), t5);
        assert.strictEqual(totalOutputTokens(afterWideScan), 20);
        assert.strictEqual(Date.parse(afterMissingRootWide.readAt), t5);
        assert.strictEqual(Date.parse(afterMissingRootNarrow.readAt), t6);

        for (const summaryA of [inMemoryWide, restartedWide]) {
          const merged = mergeUsage(
            [
              { environmentId: EnvironmentId.make("env-a"), label: "A", summary: summaryA },
              { environmentId: EnvironmentId.make("env-b"), label: "B", summary: summaryB },
            ],
            summaryB.contractVersion,
          );
          assert.strictEqual(merged.outputTokens, 20);
        }
      }),
  );

  it.effect(
    "reuses cached summaries under maxStaleMs with active Codex and an older paused Claude source while preserving exported readAt",
    () =>
      Effect.gen(function* () {
        const { transcript, home, settings } = yield* setup;
        const t0 = Date.parse("2026-08-01T10:00:00Z");
        yield* TestClock.setTime(t0);
        yield* Effect.promise(() => NodeFSP.writeFile(transcript, claudeLine(1, 5)));
        const codexSessions = NodePath.join(home, "codex", "sessions");
        const codexRollout = NodePath.join(codexSessions, "r.jsonl");
        const codexEvent = (timestamp: string, outputTokens: number) =>
          encodeUnknownJsonString({
            type: "event_msg",
            timestamp,
            payload: {
              type: "token_count",
              info: { last_token_usage: { input_tokens: 10, output_tokens: outputTokens } },
            },
          }) + "\n";
        yield* Effect.promise(async () => {
          await NodeFSP.mkdir(codexSessions, { recursive: true });
          await NodeFSP.writeFile(
            codexRollout,
            [
              encodeUnknownJsonString({ type: "session_meta", payload: { id: "codex-1" } }),
              encodeUnknownJsonString({ type: "turn_context", payload: { model: "gpt-6-astra" } }),
            ].join("\n") +
              "\n" +
              codexEvent("2026-08-01T10:00:00Z", 7),
          );
        });
        let fsCalls = 0;
        const baseLayer = layerService({ prefix: "max-stale-retained-claude", home, settings });
        const wrappedFs = Layer.effect(
          FileSystem.FileSystem,
          Effect.map(FileSystem.FileSystem, (fs) => ({
            ...fs,
            realPath: (target) =>
              Effect.sync(() => {
                fsCalls += 1;
              }).pipe(Effect.andThen(fs.realPath(target))),
            exists: (target) =>
              Effect.sync(() => {
                fsCalls += 1;
              }).pipe(Effect.andThen(fs.exists(target))),
            readDirectory: (target) =>
              Effect.sync(() => {
                fsCalls += 1;
              }).pipe(Effect.andThen(fs.readDirectory(target))),
          })),
        ).pipe(Layer.provide(NodeServices.layer));

        yield* Effect.gen(function* () {
          const svc = yield* UsageService.make;
          assert.strictEqual(totalOutputTokens(yield* svc.readSummary(WINDOW)), 12);
          const cfg = yield* ServerSettings.ServerSettingsService;
          const cur = yield* cfg.getSettings;
          const claudeId = ProviderInstanceId.make("claudeAgent");
          yield* cfg.updateSettings({
            providerInstances: {
              ...cur.providerInstances,
              [claudeId]: {
                ...cur.providerInstances[claudeId]!,
                enabled: false,
                usageAccess: "allowed",
              },
            },
          });

          // Pause Claude past maxStaleMs; first read scans active Codex, second after 5s hits summaryCache.
          yield* TestClock.adjust("120 seconds");
          const first = yield* svc.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
          assert.strictEqual(totalOutputTokens(first), 12);
          assert.strictEqual(Date.parse(first.readAt), t0);

          yield* TestClock.adjust("5 seconds");
          fsCalls = 0;
          const second = yield* svc.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
          assert.strictEqual(fsCalls, 0);
          assert.strictEqual(totalOutputTokens(second), 12);
          assert.strictEqual(Date.parse(second.readAt), t0);

          // A peer sees new Claude activity while this server is paused for Claude only.
          yield* Effect.promise(() => NodeFSP.appendFile(transcript, claudeLine(2, 9)));
          const peer = yield* Effect.flatMap(UsageService.make, (other) =>
            other.readSummary(WINDOW),
          ).pipe(
            Effect.scoped,
            Effect.provide(layerService({ prefix: "usage-peer", home, settings })),
          );
          assert.strictEqual(totalOutputTokens(peer), 21);

          // Once active Codex exceeds maxStaleMs, the next read rescans Codex and sees new usage.
          yield* Effect.promise(() =>
            NodeFSP.appendFile(codexRollout, codexEvent("2026-08-01T10:03:00Z", 8)),
          );
          yield* TestClock.adjust("65 seconds");
          const expired = yield* svc.readSummary({ ...WINDOW, maxStaleMs: 60_000 });
          assert.isAbove(fsCalls, 0);
          assert.strictEqual(totalOutputTokens(expired), 20);
          assert.strictEqual(Date.parse(expired.readAt), t0);

          const merged = mergeUsage(
            [
              { environmentId: EnvironmentId.make("a"), label: "A", summary: expired },
              { environmentId: EnvironmentId.make("b"), label: "B", summary: peer },
            ],
            expired.contractVersion,
          );
          assert.strictEqual(merged.outputTokens, 29);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(baseLayer, wrappedFs)));
      }),
  );

  it.effect("counts a Pi session as T3 Code's by its stored file, for Pi's records only", () =>
    Effect.gen(function* () {
      const { home, settings, transcript } = yield* setup;
      const dir = NodePath.join(home, "pi", "sessions", "project");
      const file = (id: string) => NodePath.join(dir, `2026-08-01T09-00-00-000Z_${id}.jsonl`);
      yield* Effect.promise(async () => {
        await NodeFSP.mkdir(dir, { recursive: true });
        await NodeFSP.writeFile(transcript, claudeLine(1, 5, "claude-fable-5", "ran-by-t3"));
        for (const id of ["ran-by-t3", "left-by-t3", "ran-in-terminal"]) {
          await NodeFSP.writeFile(
            file(id),
            [
              { type: "session", id },
              {
                type: "message",
                id: `entry-${id}`,
                timestamp: "2026-08-01T10:00:00Z",
                message: {
                  role: "assistant",
                  provider: "openai",
                  model: "gpt-test",
                  usage: { input: 100, output: 20, cost: { total: 1.5 } },
                },
              },
            ]
              .map((entry) => `${encodeUnknownJsonString(entry)}\n`)
              .join(""),
          );
        }
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const thread = (id: string) =>
          encodeUnknownJsonString({ nativeThreadRef: { nativeId: file(id) } });
        yield* sql`
          INSERT INTO orchestration_v2_projection_provider_threads
            (provider_thread_id, thread_id, provider, driver, status, updated_at, payload_json)
          VALUES
            ('pi-thread', 'thread', 'my-pi', 'pi', 'idle', '2026-08-01T10:00:00Z', ${thread("ran-by-t3")}),
            ('claude-thread', 'thread', 'claudeAgent', 'claudeAgent', 'idle', '2026-08-01T10:00:00Z', ${thread("ran-in-terminal")})
        `;
        yield* sql`INSERT INTO orchestration_v2_projection_run_attempts ${sql.insert({
          attempt_id: "attempt",
          thread_id: "thread",
          run_id: "run",
          attempt_ordinal: 1,
          root_node_id: "node",
          provider: "my-pi",
          provider_thread_id: "pi-thread",
          status: "completed",
          payload_json: encodeUnknownJsonString({ nativeThreadId: file("left-by-t3") }),
        })}`;
        const service = yield* UsageService.make;
        const { buckets } = yield* service.readSummary(WINDOW);
        assert.deepStrictEqual(
          buckets.map(({ provider, costUsd, t3CostUsd }) => ({ provider, costUsd, t3CostUsd })),
          [
            { provider: "claude", costUsd: 5, t3CostUsd: undefined },
            { provider: "pi", costUsd: 4.5, t3CostUsd: 3 },
          ],
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          layerService({
            prefix: "usage-service-pi-t3-sessions-test",
            home,
            settings: withDefaultInstances(settings, "pi"),
            ratesDocument: {
              "claude-fable-5": { input_cost_per_token: 0, output_cost_per_token: 1 },
            },
          }),
        ),
      );
    }),
  );
});
