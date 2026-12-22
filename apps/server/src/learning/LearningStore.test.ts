import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  DreamRunId,
  LearningId,
  type LearningEvidence,
  type LearningText,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";

import * as ServerConfig from "../config.ts";
import * as LearningStore from "./LearningStore.ts";

const layerStore = LearningStore.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-learning-store-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layerSecureRandom)),
);

const project = ProjectId.make("project-1");
const otherProject = ProjectId.make("project-2");

const day = (number: number) => `2026-01-0${number}T22:00:00.000Z`;

const text = (guidance: string): LearningText => ({
  situation: "Running the test suite",
  guidance,
  reason: "The other way failed",
});

const evidence = (sourceId: string): readonly [LearningEvidence] => [
  {
    threadId: ThreadId.make("thread-1"),
    sourceKind: "user_message",
    sourceId,
    quote: `quote from ${sourceId}`,
    observedAt: day(1),
  },
];

const create = (
  guidance: string,
  overrides: Partial<Extract<LearningStore.LearningOperation, { type: "create" }>> = {},
): LearningStore.LearningOperation => ({
  type: "create",
  kind: "correction",
  text: text(guidance),
  projectId: project,
  evidence: evidence(guidance),
  supersedes: null,
  ...overrides,
});

const run = (
  id: string,
  from: number,
  to: number,
  operations: ReadonlyArray<LearningStore.LearningOperation> = [],
) => ({
  id: DreamRunId.make(id),
  trigger: "scheduled" as const,
  windowStart: day(from),
  windowEnd: day(to),
  startedAt: day(to),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
  threadCount: 1,
  estimatedInputTokens: 100,
  rejectedCount: 0,
  clippedCount: 0,
  skippedThreadCount: 0,
  operations,
});

const guidanceOf = (result: { readonly learnings: ReadonlyArray<{ readonly guidance: string }> }) =>
  result.learnings.map((learning) => learning.guidance);

const created = Effect.fnUntraced(function* (
  ...operations: ReadonlyArray<LearningStore.LearningOperation>
) {
  const store = yield* LearningStore.LearningStore;
  const applied = yield* store.applyRun(run("seed", 1, 2, operations));
  return applied.changes
    .filter(({ change }) => change === "created")
    .map(({ learningId }) => learningId);
});

it.effect("applies a run and its window once, however often it is retried", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    assert.isNull(yield* store.coveredUntil);

    const first = run("run-1", 1, 2, [create("Use the wrapper script")]);
    // The model answered, but the server stopped before the result was stored.
    yield* store.recordFailedRun({ ...first, error: "The server stopped." });
    assert.isNull(yield* store.coveredUntil);

    const applied = yield* store.applyRun(first);
    assert.deepStrictEqual(yield* store.applyRun(first), applied);
    // A failure reported late must not undo the success.
    yield* store.recordFailedRun({ ...first, error: "Timed out." });
    assert.strictEqual(yield* store.coveredUntil, day(2));

    // Another run over the same window, and one that would skip a day.
    for (const conflicting of [
      run("run-2", 1, 2, [create("Learned twice")]),
      run("run-3", 3, 4, [create("Skipped a day")]),
    ]) {
      const error = yield* Effect.flip(store.applyRun(conflicting));
      assert.strictEqual(error._tag, "DreamWindowTakenError");
    }
    assert.deepStrictEqual(guidanceOf(yield* store.list({})), ["Use the wrapper script"]);
    assert.deepStrictEqual(yield* store.recentRuns(10), [applied]);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("changes nothing and keeps the window when one operation cannot be stored", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const [learningId] = yield* created(create("Keep me"));
    const error = yield* Effect.flip(
      store.applyRun(
        run("run-2", 2, 3, [
          { type: "reinforce", learningId: learningId!, evidence: evidence("later") },
          // SQLite refuses the NULL, as it would refuse a write on a full disk.
          create("Broken", { kind: null as never }),
        ]),
      ),
    );
    assert.strictEqual(error._tag, "LearningStoreError");
    assert.strictEqual(yield* store.coveredUntil, day(2));
    const learning = yield* store.get(learningId!);
    assert.strictEqual(learning.reinforcedCount, 0);
    assert.strictEqual(learning.evidence.length, 1);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("supersedes a contradicted learning and restores it in its place", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const [oldId] = yield* created(create("Use tabs"));
    const contradicted = yield* store.applyRun(
      run("run-2", 2, 3, [create("Use spaces", { supersedes: oldId! })]),
    );
    const newId = contradicted.changes[0]!.learningId;
    assert.deepInclude(yield* store.get(oldId!), { status: "superseded", supersededBy: newId });

    // Never both active: agents would get two answers.
    yield* store.setStatus({ id: oldId!, status: "active" });
    assert.deepInclude(yield* store.get(oldId!), { status: "active", supersededBy: null });
    assert.deepInclude(yield* store.get(newId), { status: "superseded", supersededBy: oldId! });

    yield* store.setStatus({ id: newId, status: "active" });
    yield* store.delete(newId);
    assert.deepInclude(yield* store.get(oldId!), { status: "superseded", supersededBy: null });
    yield* store.setStatus({ id: oldId!, status: "active" });
    assert.deepStrictEqual(guidanceOf(yield* store.list({ status: "active" })), ["Use tabs"]);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("finds learnings by their current text, whatever syntax the query holds", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const [editedId, deletedId] = yield* created(
      create("Prefer pnpm over npm"),
      create("Migrations need a backup"),
    );
    const search = (query: string) => Effect.map(store.list({ query }), guidanceOf);
    assert.deepStrictEqual(yield* search("migrat"), ["Migrations need a backup"]);

    yield* store.update({ id: editedId!, ...text("Prefer bun") });
    yield* store.delete(deletedId!);
    assert.deepStrictEqual(yield* search("pnpm"), []);
    assert.deepStrictEqual(yield* search("migrat"), []);
    assert.deepStrictEqual(yield* search("bun"), ["Prefer bun"]);

    for (const query of ['"bun', "bun*", "(bun)", "guidance:bun", "^bun", "bun -", "bun\0"]) {
      assert.deepStrictEqual(
        yield* search(query),
        query === "guidance:bun" ? [] : ["Prefer bun"],
        query,
      );
    }
    assert.deepStrictEqual(yield* search("bun AND"), []);
    assert.deepStrictEqual(yield* search('"" OR *'), []);
    assert.deepStrictEqual(yield* search("-+*"), []);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("stores no text that holds a secret", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const secret = `ghp_${"a1".repeat(18)}`;
    const applied = yield* store.applyRun(
      run("run-1", 1, 2, [
        create(`Sign in with ${secret}`),
        create("Sign in first", { evidence: [{ ...evidence("m")[0], quote: `it is ${secret}` }] }),
        create("Set GITHUB_TOKEN=<token>"),
      ]),
    );
    assert.strictEqual(applied.rejectedCount, 2);
    const { learnings } = yield* store.list({});
    assert.deepStrictEqual(guidanceOf({ learnings }), ["Set GITHUB_TOKEN=<token>"]);
    const error = yield* Effect.flip(store.update({ id: learnings[0]!.id, ...text(secret) }));
    assert.strictEqual(error._tag, "LearningContainsSecretError");
  }).pipe(Effect.provide(layerStore)),
);

it.effect("gives a thread what fits it, and keeps what it gave", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const threadId = ThreadId.make("thread-new");
    const [, , , unrelated] = yield* created(
      create("Restart the relay tunnel after login", { projectId: otherProject }),
      create("The port is 4000", { kind: "project_fact" }),
      create("Answer briefly", { kind: "preference", projectId: otherProject }),
      create("Bake bread slowly", { projectId: otherProject }),
      create("The relay tunnel port is 5000", { kind: "project_fact", projectId: otherProject }),
    );
    const ranked = yield* store.rankForThread({
      projectId: project,
      firstMessage: "The relay tunnel drops after login",
      limit: 10,
    });
    assert.deepStrictEqual(guidanceOf({ learnings: ranked }), [
      "Answer briefly",
      "The port is 4000",
      "Restart the relay tunnel after login",
    ]);

    const given = { block: "first", learningIds: ranked.map((learning) => learning.id) };
    assert.deepStrictEqual(yield* store.recordDelivery({ threadId, ...given }), given);
    assert.deepStrictEqual(
      yield* store.recordDelivery({ threadId, block: "second", learningIds: [unrelated!] }),
      given,
    );
    assert.deepStrictEqual(yield* store.getDelivery(threadId), given);
  }).pipe(Effect.provide(layerStore)),
);

it.effect("archives what goes unused, except preferences, until it is seen again", () =>
  Effect.gen(function* () {
    const store = yield* LearningStore.LearningStore;
    const [staleId, preferenceId, deliveredId] = yield* created(
      create("Stale"),
      create("Preferred", { kind: "preference" }),
      create("Delivered"),
    );
    yield* TestClock.adjust("60 days");
    yield* store.recordDelivery({
      threadId: ThreadId.make("thread-new"),
      block: "block",
      learningIds: [deliveredId!],
    });
    yield* TestClock.adjust("60 days");
    const aged = yield* store.applyRun(run("run-2", 2, 3));
    assert.deepStrictEqual(aged.changes, [{ learningId: staleId!, change: "archived" }]);
    assert.strictEqual((yield* store.get(preferenceId!)).status, "active");

    yield* store.applyRun(
      run("run-3", 3, 4, [
        { type: "reinforce", learningId: staleId!, evidence: evidence("later") },
        // Deleted by the user while the run was going.
        { type: "reinforce", learningId: LearningId.make("gone"), evidence: evidence("later") },
      ]),
    );
    assert.deepInclude(yield* store.get(staleId!), { status: "active", reinforcedCount: 1 });
  }).pipe(Effect.provide(layerStore)),
);
