import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  TextGenerationError,
  WARM_UP_INTERVAL_MS,
  WarmUpEntryId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as WarmUpService from "./WarmUpService.ts";

interface FakeInstanceOptions {
  readonly id: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly models: ServerProvider["models"];
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly supportsTextGeneration?: boolean;
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly status?: ServerProvider["status"];
  readonly message?: string;
  readonly onWarmUp?: (
    prompt: string,
    model: string,
  ) => Effect.Effect<{ ok: true }, TextGenerationError>;
}

const makeFakeInstance = (options: FakeInstanceOptions): ProviderInstance => {
  const snapshot: ServerProvider = {
    instanceId: options.id,
    driver: options.driver,
    enabled: options.enabled ?? true,
    installed: options.installed ?? true,
    version: "1.0.0",
    status: options.status ?? "ready",
    ...(options.message === undefined ? {} : { message: options.message }),
    auth: { status: options.authStatus ?? "authenticated" },
    checkedAt: "2026-12-21T00:00:00.000Z",
    models: options.models,
    supportsTextGeneration: options.supportsTextGeneration ?? true,
    slashCommands: [],
    skills: [],
  };
  const unsupported = (operation: keyof ProviderTextGeneration) =>
    Effect.fail(new TextGenerationError({ operation, detail: "unused" }));
  const textGeneration: ProviderTextGeneration = {
    generateWarmUp: (input) =>
      options.onWarmUp
        ? options.onWarmUp(input.prompt, input.modelSelection.model)
        : Effect.succeed({ ok: true as const }),
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
    generateTranscriptionPostProcessing: () => unsupported("generateTranscriptionPostProcessing"),
  };
  return {
    instanceId: options.id,
    driver: options.driver,
    snapshot: {
      getSnapshot: Effect.succeed(snapshot),
      streamChanges: Stream.empty,
      refresh: Effect.succeed(snapshot),
      setPresentation: () => Effect.void,
      getUsageLimits: Effect.undefined,
    },
    textGeneration,
  } as unknown as ProviderInstance;
};

const makeHarness = (instances: ReadonlyArray<FakeInstanceOptions>) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const runDueRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);
    const changes = yield* PubSub.unbounded<void>();
    const map = new Map(instances.map((opts) => [opts.id, makeFakeInstance(opts)]));

    const registryLayer = Layer.succeed(
      ProviderInstanceRegistry.ProviderInstanceRegistry,
      ProviderInstanceRegistry.ProviderInstanceRegistry.of({
        getInstance: (id) => Effect.succeed(map.get(id)),
        listInstances: Effect.succeed([...map.values()]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.fromPubSub(changes),
        subscribeChanges: PubSub.subscribe(changes),
      }),
    );

    const schedulerLayer = Layer.succeed(
      Scheduler.Scheduler,
      Scheduler.Scheduler.of({
        register: <E, R>(_name: string, runDueWork: Effect.Effect<void, E, R>) =>
          Effect.context<R>().pipe(
            Effect.flatMap((context) =>
              Ref.set(runDueRef, runDueWork.pipe(Effect.provideContext(context), Effect.ignore)),
            ),
          ),
      }),
    );

    const buildService = () =>
      WarmUpService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            registryLayer,
            schedulerLayer,
            NodeServices.layer,
            NodeCrypto.layerSecureRandom,
          ),
        ),
        Effect.provideService(Scope.Scope, scope),
      );

    const service = yield* buildService();
    return {
      service,
      runDue: () => Ref.get(runDueRef).pipe(Effect.flatten),
      rebuild: buildService,
      close: Scope.close(scope, Exit.void),
    };
  });

const withSqlite = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.mergeAll(Sqlite.layerMemory, NodeServices.layer)));

const codexId = ProviderInstanceId.make("codex-main");
const claudeId = ProviderInstanceId.make("claude-main");
const fxId = ProviderInstanceId.make("fx-main");
const agyId = ProviderInstanceId.make("agy-blocked");

it.effect(
  "defaults prompt to ping, resolves lowest model, persists across rebuild, and respects selection",
  () =>
    withSqlite(
      Effect.gen(function* () {
        const sent: Array<{ id: string; prompt: string; model: string }> = [];
        const harness = yield* makeHarness([
          {
            id: codexId,
            driver: ProviderDriverKind.make("codex"),
            models: [
              {
                slug: "gpt-6.3-astra",
                name: "Astra",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
              { slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: null },
            ],
            onWarmUp: (prompt, model) =>
              Effect.sync(() => {
                sent.push({ id: codexId, prompt, model });
                return { ok: true as const };
              }),
          },
          {
            id: claudeId,
            driver: ProviderDriverKind.make("claudeAgent"),
            models: [
              {
                slug: "claude-opus-5-5",
                name: "Opus",
                isCustom: false,
                isDefault: true,
                capabilities: null,
              },
            ],
            onWarmUp: (prompt, model) =>
              Effect.sync(() => {
                sent.push({ id: claudeId, prompt, model });
                return { ok: true as const };
              }),
          },
          {
            id: fxId,
            driver: ProviderDriverKind.make("fx"),
            models: [{ slug: "default", name: "Default", isCustom: false, capabilities: null }],
          },
          {
            id: agyId,
            driver: ProviderDriverKind.make("antigravity"),
            supportsTextGeneration: false,
            models: [
              {
                slug: "antigravity-default",
                name: "Default",
                isCustom: false,
                capabilities: null,
              },
            ],
          },
        ]);

        const initial = yield* harness.service.getState();
        assert.strictEqual(initial.config.prompt, "ping");
        assert.deepStrictEqual(initial.entries, []);

        yield* harness.service.setPrompt({ prompt: "warm hello" });
        yield* harness.service.upsertEntry({ instanceId: codexId });
        yield* harness.service.upsertEntry({ instanceId: claudeId });
        yield* harness.service.upsertEntry({ instanceId: fxId });
        const added = yield* harness.service.upsertEntry({ instanceId: agyId });

        assert.strictEqual(added.entries[0]?.model, "gpt-6-luna");
        assert.strictEqual(added.entries[1]?.model, "claude-opus-5-5");
        assert.isDefined(added.entries[2]?.unsupportedReason);
        assert.isDefined(added.entries[3]?.unsupportedReason);

        yield* harness.service.setAllSelected({ selected: false });
        yield* harness.service.upsertEntry({
          entryId: added.entries[0]!.entryId,
          instanceId: codexId,
          selected: true,
        });

        const rebuilt = yield* harness.rebuild();
        const persisted = yield* rebuilt.getState();
        assert.strictEqual(persisted.config.prompt, "warm hello");
        assert.strictEqual(persisted.entries.length, 4);

        const subscribed = yield* Deferred.make<void>();
        const targetId = added.entries[0]!.entryId;
        const settled = yield* rebuilt.subscribe().pipe(
          Stream.tap(() => Deferred.succeed(subscribed, undefined)),
          Stream.takeUntil(
            (snap) => snap.entries.find((e) => e.entryId === targetId)?.lastStatus === "succeeded",
          ),
          Stream.runDrain,
          Effect.forkChild,
        );
        yield* Deferred.await(subscribed);

        const result = yield* rebuilt.runNow({});
        assert.deepStrictEqual(result.startedEntryIds, [targetId]);
        yield* Fiber.join(settled);

        assert.deepStrictEqual(sent, [{ id: codexId, prompt: "warm hello", model: "gpt-6-luna" }]);
        yield* harness.close;
      }),
    ),
);

it.effect(
  "skips startup if warmed within 5h, advances per-entry 5h timer, and retries failures with backoff",
  () =>
    withSqlite(
      Effect.gen(function* () {
        const calls: Array<string> = [];
        let failClaude = true;
        const harness = yield* makeHarness([
          {
            id: codexId,
            driver: ProviderDriverKind.make("codex"),
            models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: null }],
            onWarmUp: () =>
              Effect.sync(() => {
                calls.push("codex");
                return { ok: true as const };
              }),
          },
          {
            id: claudeId,
            driver: ProviderDriverKind.make("claudeAgent"),
            models: [
              { slug: "claude-haiku-5-5", name: "Haiku", isCustom: false, capabilities: null },
            ],
            onWarmUp: () => {
              calls.push("claude");
              return failClaude
                ? Effect.fail(
                    new TextGenerationError({
                      operation: "generateWarmUp",
                      detail: "auth expired",
                    }),
                  )
                : Effect.succeed({ ok: true as const });
            },
          },
        ]);

        const sql = yield* SqlClient.SqlClient;
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const twoHoursAgo = DateTime.formatIso(DateTime.makeUnsafe(now - 2 * 60 * 60 * 1000));
        const sixHoursAgo = DateTime.formatIso(DateTime.makeUnsafe(now - 6 * 60 * 60 * 1000));

        const afterAdd = yield* harness.service.upsertEntry({
          entryId: WarmUpEntryId.make("e-codex"),
          instanceId: codexId,
          model: "gpt-6-luna",
          warmOnStart: true,
          warmEvery5h: true,
        });
        yield* harness.service.upsertEntry({
          entryId: WarmUpEntryId.make("e-claude"),
          instanceId: claudeId,
          model: "claude-haiku-5-5",
          warmOnStart: true,
          warmEvery5h: true,
        });
        assert.strictEqual(afterAdd.entries.length, 1);

        yield* sql`
        UPDATE provider_warm_up_entries
        SET last_success_at = ${twoHoursAgo},
            last_status = 'running',
            next_run_at = ${DateTime.formatIso(DateTime.makeUnsafe(now + 3 * 60 * 60 * 1000))}
        WHERE entry_id = 'e-codex'
      `;
        yield* sql`
        UPDATE provider_warm_up_entries
        SET last_success_at = ${sixHoursAgo},
            next_run_at = ${sixHoursAgo}
        WHERE entry_id = 'e-claude'
      `;

        const restarted = yield* harness.rebuild();
        const afterReset = yield* restarted.getState();
        assert.strictEqual(afterReset.entries[0]?.lastStatus, "idle");

        const waitStatus = (status: "failed" | "succeeded") =>
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const fiber = yield* restarted.subscribe().pipe(
              Stream.tap(() => Deferred.succeed(ready, undefined)),
              Stream.takeUntil(
                (snap) => snap.entries.find((e) => e.entryId === "e-claude")?.lastStatus === status,
              ),
              Stream.runDrain,
              Effect.forkChild,
            );
            yield* Deferred.await(ready);
            return fiber;
          });

        const failedFiber = yield* waitStatus("failed");
        yield* harness.runDue();
        yield* Fiber.join(failedFiber);

        assert.deepStrictEqual(calls, ["claude"]);
        const afterFailure = yield* restarted.getState();
        const claudeEntry = afterFailure.entries.find((e) => e.entryId === "e-claude")!;
        assert.strictEqual(claudeEntry.lastStatus, "failed");
        assert.strictEqual(claudeEntry.lastError, "auth expired");
        assert.strictEqual(claudeEntry.lastSuccessAt, sixHoursAgo);
        assert.strictEqual(claudeEntry.consecutiveFailures, 1);
        assert.isNotNull(claudeEntry.nextRunAt);
        const retryDeltaMs = Date.parse(claudeEntry.nextRunAt!) - now;
        assert.isAtLeast(retryDeltaMs, 4 * 60 * 1000);
        assert.isAtMost(retryDeltaMs, 6 * 60 * 1000);

        failClaude = false;
        const succeededFiber = yield* waitStatus("succeeded");
        yield* TestClock.adjust("6 minutes");
        yield* harness.runDue();
        yield* Fiber.join(succeededFiber);
        const afterSuccess = yield* restarted.getState();
        const claudeOk = afterSuccess.entries.find((e) => e.entryId === "e-claude")!;
        assert.strictEqual(claudeOk.lastStatus, "succeeded");
        assert.strictEqual(claudeOk.consecutiveFailures, 0);
        assert.isNull(claudeOk.lastError);
        const nextDeltaMs = Date.parse(claudeOk.nextRunAt!) - Date.parse(claudeOk.lastSuccessAt!);
        assert.strictEqual(nextDeltaMs, WARM_UP_INTERVAL_MS);
        yield* harness.close;
      }),
    ),
);

it.effect("guards concurrent runs for the same entry (single-flight)", () =>
  withSqlite(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      let runs = 0;
      const harness = yield* makeHarness([
        {
          id: codexId,
          driver: ProviderDriverKind.make("codex"),
          models: [{ slug: "gpt-6-luna", name: "Luna", isCustom: false, capabilities: null }],
          onWarmUp: () =>
            Effect.gen(function* () {
              runs += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(gate);
              return { ok: true as const };
            }),
        },
      ]);

      const state = yield* harness.service.upsertEntry({ instanceId: codexId });
      const entryId = state.entries[0]!.entryId;
      const ready = yield* Deferred.make<void>();
      const done = yield* harness.service.subscribe().pipe(
        Stream.tap(() => Deferred.succeed(ready, undefined)),
        Stream.takeUntil(
          (snap) => snap.entries.find((e) => e.entryId === entryId)?.lastStatus === "succeeded",
        ),
        Stream.runDrain,
        Effect.forkChild,
      );
      yield* Deferred.await(ready);

      const first = yield* harness.service.runNow({ entryIds: [entryId] });
      assert.deepStrictEqual(first.startedEntryIds, [entryId]);
      const second = yield* harness.service.runNow({ entryIds: [entryId] });
      assert.deepStrictEqual(second.startedEntryIds, []);

      yield* Deferred.await(started);
      assert.strictEqual(runs, 1);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(done);
      yield* harness.close;
    }),
  ),
);

it("uses bounded retry backoff capped at 60 minutes", () => {
  assert.strictEqual(WarmUpService.warmUpRetryBackoffMs(1), 5 * 60 * 1000);
  assert.strictEqual(WarmUpService.warmUpRetryBackoffMs(2), 15 * 60 * 1000);
  assert.strictEqual(WarmUpService.warmUpRetryBackoffMs(3), 30 * 60 * 1000);
  assert.strictEqual(WarmUpService.warmUpRetryBackoffMs(4), 60 * 60 * 1000);
  assert.strictEqual(WarmUpService.warmUpRetryBackoffMs(10), 60 * 60 * 1000);
});

it.effect(
  "reports accurate unsupportedReason copy for Antigravity unauthenticated, not-installed, and fallback states",
  () =>
    withSqlite(
      Effect.gen(function* () {
        const unauthId = ProviderInstanceId.make("agy-unauth");
        const checkingId = ProviderInstanceId.make("agy-checking");
        const errorMsgId = ProviderInstanceId.make("agy-error-msg");
        const errorDefaultId = ProviderInstanceId.make("agy-error-default");
        const fallbackId = ProviderInstanceId.make("agy-fallback");
        const model = { slug: "gemini-test", name: "Gemini", isCustom: false, capabilities: null };

        const harness = yield* makeHarness([
          {
            id: unauthId,
            driver: ProviderDriverKind.make("antigravity"),
            supportsTextGeneration: false,
            authStatus: "unauthenticated",
            models: [model],
          },
          {
            id: checkingId,
            driver: ProviderDriverKind.make("antigravity"),
            installed: false,
            status: "warning",
            supportsTextGeneration: false,
            authStatus: "unknown",
            models: [model],
          },
          {
            id: errorMsgId,
            driver: ProviderDriverKind.make("antigravity"),
            installed: false,
            status: "error",
            message: "Antigravity CLI missing.",
            supportsTextGeneration: false,
            authStatus: "unknown",
            models: [model],
          },
          {
            id: errorDefaultId,
            driver: ProviderDriverKind.make("antigravity"),
            installed: false,
            status: "error",
            supportsTextGeneration: false,
            authStatus: "unknown",
            models: [model],
          },
          {
            id: fallbackId,
            driver: ProviderDriverKind.make("antigravity"),
            installed: true,
            status: "ready",
            supportsTextGeneration: false,
            authStatus: "authenticated",
            models: [model],
          },
        ]);

        for (const id of [unauthId, checkingId, errorMsgId, errorDefaultId, fallbackId]) {
          yield* harness.service.upsertEntry({ instanceId: id, model: model.slug });
        }
        const state = yield* harness.service.getState();
        const reasonFor = (id: ProviderInstanceId) =>
          state.entries.find((entry) => entry.instanceId === id)?.unsupportedReason;

        assert.strictEqual(
          reasonFor(unauthId),
          "Sign in to this Antigravity account before warming it up.",
        );
        assert.strictEqual(reasonFor(checkingId), "Checking Antigravity availability.");
        assert.strictEqual(reasonFor(errorMsgId), "Antigravity CLI missing.");
        assert.strictEqual(reasonFor(errorDefaultId), "Antigravity runtime is not installed.");
        assert.strictEqual(
          reasonFor(fallbackId),
          "Antigravity one-shot text generation is unavailable for this account.",
        );
        yield* harness.close;
      }),
    ),
);
