import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { assert, it } from "@effect/vitest";
import { type DispatchDecisionCard, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ExternalSessionHolds } from "../../orchestration-v2/ExternalSessionHolds.ts";
import * as ProcessRunner from "../../processRunner.ts";
import type { RecognizableCommand } from "../core/PluginCardSource.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { decisionCardId, makeDispatchDecisionSource } from "./decisionSource.ts";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_C = ThreadId.make("thread-c");
const THREAD_D = ThreadId.make("thread-d");
const THREAD_E = ThreadId.make("thread-e");
const SESSIONS: Record<string, ThreadId> = {
  "session-a": THREAD_A,
  "session-b": THREAD_B,
  "session-c": THREAD_C,
  "session-d": THREAD_D,
  "session-e": THREAD_E,
};
const RAISED_AT = "2026-11-21T10:00:00.123456789Z";

const decisionRecord = (id: string, overrides: Record<string, unknown> = {}) => ({
  schema: "decision/1",
  id,
  kind: "batch-approval",
  part: "core",
  wave: 1,
  phase: "",
  question: `Approve ${id}?`,
  options: [
    { key: "go", label: "Go", command: "" },
    { key: "stop", label: "Stop", command: "dp stop" },
  ],
  default: "stop",
  defaultReason: "",
  raisedAt: RAISED_AT,
  applyAfter: "2026-11-21T10:05:00Z",
  state: "open",
  choice: "",
  chosenBy: "",
  resolvedAt: "",
  ...overrides,
});

/** A decision thread A's own Claude session raised. */
const raisedByA = (id: string, overrides: Record<string, unknown> = {}) =>
  decisionRecord(id, { grantSession: "session-a", ...overrides });

const registryEntry = (slug: string, overrides: Record<string, unknown>) => ({
  slug,
  closed: false,
  totalWave: 1,
  totalRunning: 1,
  totalSettled: 0,
  totalCostUsd: 0,
  reportedCostUsd: 0,
  started: "2026-11-21T09:00:00Z",
  touched: "2026-11-21T09:00:00Z",
  liveUntil: "2026-11-21T11:00:00Z",
  ...overrides,
});

/** Real file watching, reporting each installed watcher on `ready` and each event on `events`. */
const watchingFileSystem = (ready: Queue.Queue<string>, events: Queue.Queue<string>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return {
        ...fs,
        watch: (path: string, options?: FileSystem.WatchOptions) =>
          fs
            .watch(path, {
              ...options,
              onReady: () => {
                options?.onReady?.();
                Queue.offerUnsafe(ready, path);
              },
            })
            .pipe(Stream.tap(() => Queue.offer(events, path))),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(NodeFileSystem.layer));

/**
 * Checkout `a` is only thread A's working directory and checkout `b` is shared by A and B. Only a
 * proven link maps a decision: `session-a` to `session-d` are threads A to D, `pids` names chats by
 * process, and `commands` are each chat's finished commands.
 */
const setup = Effect.fnUntraced(function* (options?: {
  readonly transcriptFor?: ThreadId;
  /** Chats whose Claude session a terminal holds; the test adds and removes entries. */
  readonly held?: Map<ThreadId, "terminal" | "other">;
  readonly firstRaise?: boolean;
  /** Passes the root as DISPATCH_INITIATIVES_ROOT instead of as an option. */
  readonly rootFromEnv?: boolean;
  /** Written to checkout `a` before any watcher starts. */
  readonly seed?: ReadonlyArray<ReturnType<typeof decisionRecord>>;
  readonly commands?: (checkouts: {
    readonly checkoutA: string;
    readonly checkoutB: string;
  }) => Partial<Record<ThreadId, ReadonlyArray<RecognizableCommand>>>;
  readonly pids?: Record<number, ThreadId>;
  /** Each chat's event revision; a missing entry is unknown. */
  readonly commandsRevision?: ReadonlyMap<ThreadId, number>;
  /** Run feed text, given the checkouts. */
  readonly runFeed?: (checkouts: { readonly checkoutA: string }) => string;
}) {
  const ready = yield* Queue.unbounded<string>();
  const events = yield* Queue.unbounded<string>();
  const fsLayer = watchingFileSystem(ready, events);
  return yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-decision-source-" });
    const checkoutA = path.join(root, "a");
    const checkoutB = path.join(root, "b");
    const initiativesRoot = path.join(root, "initiatives");
    const decisionsDir = (checkout: string) => path.join(checkout, ".claude", "work", "decisions");
    for (const dir of [
      options?.firstRaise === true ? checkoutA : decisionsDir(checkoutA),
      decisionsDir(checkoutB),
      path.join(initiativesRoot, ".live"),
    ]) {
      yield* fs.makeDirectory(dir, { recursive: true });
    }
    const makeDecisionsDir = (checkout: string) =>
      fs.makeDirectory(decisionsDir(checkout), { recursive: true });
    const write = (checkout: string, record: ReturnType<typeof decisionRecord>) =>
      fs.writeFileString(
        path.join(decisionsDir(checkout), `${record.id}.json`),
        JSON.stringify(record),
      );

    for (const record of options?.seed ?? []) yield* write(checkoutA, record);
    const runFeedPath = path.join(root, "state", "runs.jsonl");
    yield* fs.makeDirectory(path.dirname(runFeedPath), { recursive: true });
    yield* fs.writeFileString(runFeedPath, options?.runFeed?.({ checkoutA }) ?? "");
    const commands = options?.commands?.({ checkoutA, checkoutB }) ?? {};
    let commandReads = 0;

    const lookup = {
      threadForClaudeSession: (session: string) => Effect.succeed(SESSIONS[session] ?? null),
      threadsForDir: (dir: string) =>
        Effect.succeed(
          dir === checkoutA ? [THREAD_A] : dir === checkoutB ? [THREAD_A, THREAD_B] : [],
        ),
    };
    let lookupReads = 0;
    const index = Layer.succeed(PluginThreadIndex, {
      ...lookup,
      decisionLookup: Effect.sync(() => {
        lookupReads++;
        return { ...lookup, checkouts: [checkoutA, checkoutB] };
      }),
      decisionMappingChanges: Stream.empty,
      threadForPid: (pid: number) => Effect.succeed(options?.pids?.[pid] ?? null),
      claudeTranscript: (threadId) =>
        Effect.succeed(
          threadId === options?.transcriptFor
            ? { sessionId: "s-1", transcriptPath: path.join(root, "s-1.jsonl") }
            : null,
        ),
      checkouts: Effect.succeed([checkoutA, checkoutB]),
    });
    const source = yield* makeDispatchDecisionSource({
      ...(options?.rootFromEnv === true ? {} : { initiativesRoot }),
      runFeedPath,
      commandsOf: (threadId) =>
        Effect.sync(() => {
          commandReads++;
          return commands[threadId] ?? [];
        }),
      commandsRevision: (threadId) =>
        Effect.sync(() => options?.commandsRevision?.get(threadId) ?? null),
    }).pipe(
      Effect.provide(Layer.mergeAll(index, Layer.mock(ProcessRunner.ProcessRunner)({}))),
      Effect.provideService(ExternalSessionHolds, {
        heldBy: (threadId) => {
          const owner = options?.held?.get(threadId);
          return owner === undefined ? null : { owner, name: null };
        },
      }),
      Effect.provideService(
        HostProcess.Environment,
        options?.rootFromEnv === true ? { DISPATCH_INITIATIVES_ROOT: initiativesRoot } : {},
      ),
    );
    const writeRegistry = (entry: ReturnType<typeof registryEntry>) =>
      fs.writeFileString(
        path.join(initiativesRoot, ".live", `${entry.slug}.json`),
        JSON.stringify(entry),
      );
    return {
      source,
      writeRegistry,
      checkoutA,
      checkoutB,
      initiativesRoot,
      decisionsDir,
      makeDecisionsDir,
      write,
      ready,
      events,
      lookupReads: () => lookupReads,
      commands,
      commandReads: () => commandReads,
    };
  }).pipe(Effect.provide(Layer.mergeAll(fsLayer, NodePath.layer)));
});

const command = (
  text: string,
  output: string | null = null,
  cwd = "/repo",
): RecognizableCommand => ({
  threadId: THREAD_A,
  turnItemId: TurnItemId.make("item-1"),
  command: text,
  output,
  exitCode: 0,
  cwd,
  completedAt: null,
});

const decisionCards = (cards: ReadonlyArray<unknown>) =>
  cards as ReadonlyArray<DispatchDecisionCard>;

it.effect("recognises dp decision raise, wait, answer and show, keyed by directory and id", () =>
  Effect.gen(function* () {
    const { source } = yield* setup();
    const keys = (text: string, output: string | null = null) =>
      source.recognize(command(text, output)).map((ref) => `${ref.kind} ${ref.key}`);

    assert.deepStrictEqual(
      keys(
        "dp decision raise --dir /work/x --kind batch-approval --option go=Go",
        "decision batch-approval-core-w1: default stop after 2026-11-21T10:05:00Z\n",
      ),
      ["dispatch.decision /work/x#batch-approval-core-w1"],
    );
    assert.deepStrictEqual(
      keys(
        "dp decision raise -needs-person -kind guard-failure",
        "decision guard-np-1: needs a person, no default (options retry, abort)\n",
      ),
      ["dispatch.decision /repo#guard-np-1"],
    );
    assert.deepStrictEqual(
      keys(
        "dp decision raise --json",
        JSON.stringify({ id: "raised-json", state: "open" }, null, 2),
      ),
      ["dispatch.decision /repo#raised-json"],
    );
    assert.deepStrictEqual(
      keys("dp decision raise --kind x", "dp: no options\nERROR_CODE=arg_error\n"),
      [],
    );
    assert.deepStrictEqual(keys("cd /repo && dp decision wait d-1 --dir=sub"), [
      "dispatch.decision /repo/sub#d-1",
    ]);
    assert.deepStrictEqual(keys("dp decision answer d-2 go -dir /abs --actor person"), [
      "dispatch.decision /abs#d-2",
    ]);
    assert.deepStrictEqual(keys(`~/.local/bin/dp decision show d-3 --dir "/a b"`), [
      "dispatch.decision /a b#d-3",
    ]);
    assert.deepStrictEqual(keys("dp decision wait d-4; dp decision answer d-5 stop --dir /o"), [
      "dispatch.decision /repo#d-4",
      "dispatch.decision /o#d-5",
    ]);
    assert.deepStrictEqual(keys("dp decision list --open"), []);
    assert.deepStrictEqual(keys("dp decision due"), []);
    assert.deepStrictEqual(keys("mydp decision wait d-6"), []);
    assert.deepStrictEqual(keys("dp decision wait --deadline-seconds 5"), []);
  }),
);

it.effect("gives a chat only the decisions that map to it, placed when they were raised", () =>
  Effect.gen(function* () {
    const { source, checkoutA, checkoutB, write, lookupReads } = yield* setup({
      transcriptFor: THREAD_A,
    });
    yield* write(
      checkoutA,
      raisedByA("mine-open", {
        kind: "design-review",
        question: "Which design should continue?",
        initiative: "alpha",
        part: "part-a",
      }),
    );
    yield* write(
      checkoutA,
      raisedByA("mine-answered", {
        state: "answered",
        choice: "go",
        chosenBy: "person",
        raisedAt: "2026-11-21T09:00:00Z",
        resolvedAt: "2026-11-21T09:01:00Z",
      }),
    );
    yield* write(
      checkoutB,
      decisionRecord("theirs", {
        grantSession: "session-b",
        needsPerson: true,
        initiative: "",
        applyAfter: "0001-01-01T00:00:00Z",
      }),
    );
    yield* write(checkoutB, decisionRecord("theirs-extra", { applyAfter: "" }));
    yield* write(checkoutB, decisionRecord("malformed", { question: null }));

    const mine = decisionCards(yield* source.cardsForThread(THREAD_A));
    assert.deepStrictEqual(
      mine.map((card) => [card.id, card.threadId, card.placement, card.updatedAt, card.data.state]),
      [
        [
          `dispatch.decision:${checkoutA}#mine-answered`,
          THREAD_A,
          { type: "time", at: "2026-11-21T09:00:00Z" },
          "2026-11-21T09:01:00Z",
          "answered",
        ],
        [
          `dispatch.decision:${checkoutA}#mine-open`,
          THREAD_A,
          { type: "time", at: RAISED_AT },
          RAISED_AT,
          "open",
        ],
      ],
    );
    assert.deepStrictEqual(
      mine.map((card) => card.data.answerable),
      ["yes", "yes"],
    );

    const theirs = decisionCards(yield* source.cardsForThread(THREAD_B));
    assert.deepStrictEqual(
      theirs.map((card) => [card.id, card.data.answerable]),
      [[`dispatch.decision:${checkoutB}#theirs`, "terminal-only"]],
    );

    const [live, concurrentLive] = yield* Effect.all([source.live, source.live], {
      concurrency: 2,
    });
    assert.deepStrictEqual(live.decisions, [
      {
        cardId: `dispatch.decision:${checkoutA}#mine-open`,
        decisionId: "mine-open",
        dir: checkoutA,
        kind: "design-review",
        question: "Which design should continue?",
        initiative: "alpha",
        part: "part-a",
        threadId: THREAD_A,
        needsPerson: false,
        raisedAt: RAISED_AT,
        applyAfter: "2026-11-21T10:05:00Z",
        waitsOnPerson: false,
      },
      {
        cardId: `dispatch.decision:${checkoutB}#theirs`,
        decisionId: "theirs",
        dir: checkoutB,
        kind: "batch-approval",
        question: "Approve theirs?",
        initiative: null,
        part: "core",
        threadId: null,
        needsPerson: true,
        raisedAt: RAISED_AT,
        applyAfter: null,
        waitsOnPerson: true,
      },
      {
        cardId: `dispatch.decision:${checkoutB}#theirs-extra`,
        decisionId: "theirs-extra",
        dir: checkoutB,
        kind: "batch-approval",
        question: "Approve theirs-extra?",
        initiative: null,
        part: "core",
        threadId: null,
        needsPerson: false,
        raisedAt: RAISED_AT,
        applyAfter: null,
        waitsOnPerson: true,
      },
    ]);
    assert.strictEqual(
      decisionCardId(checkoutA, "mine-open"),
      `dispatch.decision:${checkoutA}#mine-open`,
    );
    assert.deepStrictEqual(live.waitingThreadIds, [THREAD_B]);
    assert.deepStrictEqual(concurrentLive, live);
    assert.strictEqual(lookupReads(), 1);
  }),
);

it.effect("resolves a recognised decision, answerable only in the chat it maps to", () =>
  Effect.gen(function* () {
    const { source, checkoutA, checkoutB, write } = yield* setup({ transcriptFor: THREAD_A });
    yield* write(checkoutA, raisedByA("mine", { applyAfter: "0001-01-01T00:00:00Z" }));
    yield* write(checkoutB, decisionRecord("theirs", { grantSession: "session-b" }));
    const ref = (dir: string, id: string) => ({
      kind: "dispatch.decision" as const,
      key: `${dir}#${id}`,
    });

    const mine = yield* source.resolve(ref(checkoutA, "mine"), THREAD_A);
    assert.strictEqual(mine?.kind, "dispatch.decision");
    if (mine?.kind !== "dispatch.decision") return;
    assert.deepStrictEqual(
      [
        mine.data.decisionId,
        mine.data.dir,
        mine.data.applyAfter,
        mine.data.answerable,
        mine.data.answer,
      ],
      ["mine", checkoutA, null, "yes", null],
    );
    assert.deepStrictEqual(mine.actions, []);
    const found = yield* source.findDecision(`dispatch.decision:${checkoutA}/.#mine`);
    assert.strictEqual(found?.record.dir, checkoutA);
    assert.strictEqual(found?.threadId, THREAD_A);

    const elsewhere = yield* source.resolve(ref(checkoutB, "theirs"), THREAD_A);
    assert.strictEqual(
      elsewhere?.kind === "dispatch.decision" ? elsewhere.data.answerable : null,
      "terminal-only",
    );
    assert.isNull(yield* source.resolve(ref(checkoutA, "missing"), THREAD_A));
    assert.isNull(
      yield* source.resolve({ kind: "gitty.push", key: `${checkoutA}#mine` }, THREAD_A),
    );
  }),
);

it.effect("marks a mapped chat with no Claude transcript terminal-only", () =>
  Effect.gen(function* () {
    const { source, checkoutA, write } = yield* setup();
    yield* write(checkoutA, raisedByA("mine"));
    const cards = decisionCards(yield* source.cardsForThread(THREAD_A));
    assert.deepStrictEqual(
      cards.map((card) => card.data.answerable),
      ["terminal-only"],
    );
    const live = yield* source.live;
    assert.deepStrictEqual(
      live.decisions.map(({ threadId }) => threadId),
      [null],
    );
    assert.deepStrictEqual(live.waitingThreadIds, []);
  }),
);

it.effect("shows a synced chat's decision terminal-only while a terminal holds its session", () =>
  Effect.gen(function* () {
    const held = new Map<ThreadId, "terminal" | "other">();
    const { source, checkoutA, write } = yield* setup({ transcriptFor: THREAD_A, held });
    yield* write(checkoutA, raisedByA("mine", { needsPerson: true }));
    const answerable = Effect.map(source.cardsForThread(THREAD_A), (cards) =>
      decisionCards(cards).map((card) => card.data.answerable),
    );
    const resolved = Effect.map(
      source.resolve({ kind: "dispatch.decision", key: `${checkoutA}#mine`, owns: true }, THREAD_A),
      (card) => (card?.kind === "dispatch.decision" ? card.data.answerable : null),
    );

    assert.deepStrictEqual(yield* answerable, ["yes"]);
    assert.deepStrictEqual(
      (yield* source.live).decisions.map(({ threadId }) => threadId),
      [THREAD_A],
    );
    held.set(THREAD_A, "terminal");
    assert.deepStrictEqual(yield* answerable, ["terminal-only"]);
    assert.strictEqual(yield* resolved, "terminal-only");
    const live = yield* source.live;
    assert.deepStrictEqual(
      live.decisions.map(({ threadId }) => threadId),
      [null],
    );
    assert.deepStrictEqual(live.waitingThreadIds, [THREAD_A]);
    held.delete(THREAD_A);
    assert.deepStrictEqual(yield* answerable, ["yes"]);
    assert.strictEqual(yield* resolved, "yes");
    assert.deepStrictEqual(
      (yield* source.live).decisions.map(({ threadId }) => threadId),
      [THREAD_A],
    );
  }),
);

it.effect("keeps a held chat's hold from touching another chat's decision", () =>
  Effect.gen(function* () {
    const held = new Map<ThreadId, "terminal" | "other">([[THREAD_B, "terminal"]]);
    const { source, checkoutA, write } = yield* setup({ transcriptFor: THREAD_A, held });
    yield* write(checkoutA, raisedByA("mine"));
    assert.deepStrictEqual(
      decisionCards(yield* source.cardsForThread(THREAD_A)).map((card) => card.data.answerable),
      ["yes"],
    );
  }),
);

it.effect("shows answer progress on an open decision's card and drops it once resolved", () =>
  Effect.gen(function* () {
    const { source, checkoutA, write, ready, events } = yield* setup({
      transcriptFor: THREAD_A,
      seed: [raisedByA("mine")],
    });
    for (let count = 0; count < 3; count++) yield* Queue.take(ready);
    const changed = yield* Queue.unbounded<void>();
    yield* Stream.runForEach(source.changes, () => Queue.offer(changed, undefined)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    const cardId = `dispatch.decision:${checkoutA}#mine`;
    const progress = {
      optionKey: "go",
      status: "failed" as const,
      reason: "chat-quote-invalid" as const,
      detail: "dp: line is marked isMeta",
    };
    const progressThreads = yield* Queue.unbounded<ThreadId>();
    yield* Stream.runForEach(source.progressChanges, (threadId) =>
      Queue.offer(progressThreads, threadId),
    ).pipe(Effect.forkScoped({ startImmediately: true }));
    yield* source.setProgress(THREAD_A, cardId, progress);
    assert.strictEqual(yield* Queue.take(progressThreads), THREAD_A);
    assert.strictEqual(yield* Queue.size(changed), 0);
    assert.deepStrictEqual(
      decisionCards(yield* source.cardsForThread(THREAD_A))[0]?.data.answer,
      progress,
    );

    yield* write(
      checkoutA,
      raisedByA("mine", { state: "answered", choice: "go", chosenBy: "person" }),
    );
    yield* Queue.take(events);
    yield* TestClock.adjust("250 millis");
    yield* Queue.take(changed);
    assert.isNull(decisionCards(yield* source.cardsForThread(THREAD_A))[0]?.data.answer);

    yield* source.setProgress(THREAD_A, cardId, null);
    yield* write(checkoutA, raisedByA("mine"));
    yield* Queue.take(events);
    yield* TestClock.adjust("250 millis");
    yield* Queue.take(changed);
    assert.isNull(decisionCards(yield* source.cardsForThread(THREAD_A))[0]?.data.answer);
  }),
);

it.effect.each(["answered", "defaulted", "superseded"] as const)(
  "signals a change and removes a decision after its record becomes %s",
  (state) =>
    Effect.gen(function* () {
      const { source, checkoutA, decisionsDir, initiativesRoot, write, ready, events } =
        yield* setup({
          transcriptFor: THREAD_A,
          seed: [raisedByA("mine", { needsPerson: true })],
        });
      const watched = new Set<string>();
      for (let count = 0; count < 3; count++) watched.add(yield* Queue.take(ready));
      assert.isTrue(watched.has(decisionsDir(checkoutA)));
      assert.isTrue(watched.has(`${initiativesRoot}/.live`));

      const initial = yield* source.live;
      assert.deepStrictEqual(
        initial.decisions.map(({ decisionId }) => decisionId),
        ["mine"],
      );
      assert.deepStrictEqual(initial.waitingThreadIds, [THREAD_A]);
      const changed = yield* Queue.unbounded<void>();
      yield* Stream.runForEach(source.changes, () => Queue.offer(changed, undefined)).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* write(
        checkoutA,
        raisedByA("mine", { state, needsPerson: true, choice: "go", chosenBy: "person" }),
      );
      assert.strictEqual(yield* Queue.take(events), decisionsDir(checkoutA));
      yield* TestClock.adjust("249 millis");
      assert.strictEqual(yield* Queue.size(changed), 0);
      yield* TestClock.adjust("1 millis");
      yield* Queue.take(changed);

      assert.deepStrictEqual(
        decisionCards(yield* source.cardsForThread(THREAD_A)).map((card) => card.data.state),
        [state],
      );
      const live = yield* source.live;
      assert.deepStrictEqual([live.decisions, live.waitingThreadIds], [[], []]);
    }),
);

it.effect("notices a checkout's first decision raised outside the chat", () =>
  Effect.gen(function* () {
    const { source, checkoutA, makeDecisionsDir, write, ready, events } = yield* setup({
      firstRaise: true,
    });
    yield* Queue.take(ready);
    assert.strictEqual(yield* Queue.take(ready), checkoutA);

    const initial = yield* source.live;
    assert.deepStrictEqual([initial.decisions, initial.waitingThreadIds], [[], []]);
    const changed = yield* Queue.unbounded<void>();
    yield* Stream.runForEach(source.changes, () => Queue.offer(changed, undefined)).pipe(
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* makeDecisionsDir(checkoutA);
    yield* write(checkoutA, raisedByA("first", { needsPerson: true }));
    yield* Queue.take(events);
    yield* TestClock.adjust("250 millis");
    yield* Queue.take(changed);
    const live = yield* source.live;
    assert.deepStrictEqual(
      live.decisions.map(({ decisionId, threadId }) => [decisionId, threadId]),
      [["first", null]],
    );
    assert.deepStrictEqual(live.waitingThreadIds, [THREAD_A]);
  }),
);

it.effect("watches the registry under DISPATCH_INITIATIVES_ROOT, like the live source", () =>
  Effect.gen(function* () {
    const { checkoutA, decisionsDir, initiativesRoot, ready } = yield* setup({
      rootFromEnv: true,
      seed: [raisedByA("mine")],
    });
    const watched = new Set<string>();
    for (let count = 0; count < 3; count++) watched.add(yield* Queue.take(ready));
    assert.isTrue(watched.has(decisionsDir(checkoutA)));
    assert.isTrue(watched.has(`${initiativesRoot}/.live`));
  }),
);

it.effect(
  "gives a chat that is the only thread in a checkout none of the decisions other sessions raised there",
  () =>
    Effect.gen(function* () {
      const { source, checkoutA, write, writeRegistry } = yield* setup({
        transcriptFor: THREAD_A,
      });
      yield* writeRegistry(
        registryEntry("alpha", {
          orchestratorSession: "cli-orchestrator",
          orchestratorCwd: checkoutA,
          repos: [{ root: checkoutA, worktrees: [] }],
        }),
      );
      yield* write(
        checkoutA,
        decisionRecord("cli-needs", { grantSession: "cli-session", needsPerson: true }),
      );
      yield* write(checkoutA, decisionRecord("cli-initiative", { initiative: "alpha" }));
      yield* write(
        checkoutA,
        decisionRecord("cli-answered", { state: "answered", choice: "go", chosenBy: "person" }),
      );

      assert.deepStrictEqual(yield* source.cardsForThread(THREAD_A), []);
      const live = yield* source.live;
      assert.deepStrictEqual(
        live.decisions.map(({ decisionId, threadId }) => [decisionId, threadId]),
        [
          ["cli-initiative", null],
          ["cli-needs", null],
        ],
      );
      assert.deepStrictEqual(live.waitingThreadIds, []);
    }),
);

it.effect("uses the mapped owner or the first chat with an owning command", () =>
  Effect.gen(function* () {
    const { source, checkoutB, write } = yield* setup({
      transcriptFor: THREAD_B,
      commands: ({ checkoutB }) => ({
        [THREAD_A]: [command("dp decision wait shared", null, checkoutB)],
        [THREAD_B]: [
          command("dp decision wait shared", null, checkoutB),
          command("dp decision wait mapped", null, checkoutB),
          command("dp decision wait raised", null, checkoutB),
          command("dp decision show inspected", null, checkoutB),
        ],
      }),
    });
    yield* write(checkoutB, decisionRecord("raised"));
    yield* write(checkoutB, decisionRecord("shared", { needsPerson: true }));
    yield* write(checkoutB, decisionRecord("mapped", { grantSession: "session-a" }));
    yield* write(checkoutB, decisionRecord("inspected"));

    const live = yield* source.live;
    assert.deepStrictEqual(
      live.decisions.map(({ decisionId, threadId }) => [decisionId, threadId]),
      [
        ["inspected", null],
        ["mapped", null],
        ["raised", THREAD_B],
        ["shared", null],
      ],
    );
    assert.deepStrictEqual(live.waitingThreadIds, [THREAD_A, THREAD_B]);
  }),
);

it.effect("reads a chat's commands again only once its event revision moves", () =>
  Effect.gen(function* () {
    const revisions = new Map<ThreadId, number>([[THREAD_B, 1]]);
    const { source, checkoutB, write, commands, commandReads } = yield* setup({
      transcriptFor: THREAD_B,
      commandsRevision: revisions,
    });
    yield* write(checkoutB, decisionRecord("unclaimed"));
    const owners = Effect.map(source.live, (live) =>
      live.decisions.map(({ decisionId, threadId }) => [decisionId, threadId]),
    );

    assert.deepStrictEqual(yield* owners, [["unclaimed", null]]);
    assert.strictEqual(commandReads(), 2);
    assert.deepStrictEqual(yield* owners, [["unclaimed", null]]);
    // Thread A's revision is unknown, so only it is read again.
    assert.strictEqual(commandReads(), 3);

    commands[THREAD_B] = [command("dp decision wait unclaimed", null, checkoutB)];
    revisions.set(THREAD_B, 2);
    assert.deepStrictEqual(yield* owners, [["unclaimed", THREAD_B]]);
    assert.strictEqual(commandReads(), 5);
  }),
);

it.effect("marks a chat waiting only for a decision without a default", () =>
  Effect.gen(function* () {
    const { source, checkoutA, checkoutB, write } = yield* setup({
      commands: ({ checkoutA }) => ({
        [THREAD_A]: [
          command(
            "dp decision raise --needs-person --kind guard-failure",
            "decision raised-here: needs a person, no default (options retry, abort)\n",
            checkoutA,
          ),
        ],
      }),
    });
    yield* write(checkoutB, decisionRecord("ordinary", { grantSession: "session-d" }));
    // The card reads a protection it does not know as an ordinary decision, so the sidebar must too.
    yield* write(
      checkoutB,
      decisionRecord("unknown-protection", { grantSession: "session-d", protection: "later" }),
    );
    yield* write(
      checkoutB,
      decisionRecord("no-default", { grantSession: "session-e", default: "" }),
    );
    yield* write(
      checkoutB,
      decisionRecord("needs", { grantSession: "session-b", needsPerson: true, default: "" }),
    );
    yield* write(
      checkoutB,
      decisionRecord("protected", { grantSession: "session-c", protection: "outward" }),
    );
    yield* write(
      checkoutA,
      decisionRecord("raised-here", { grantSession: "", needsPerson: true, default: "" }),
    );

    const live = yield* source.live;
    assert.deepStrictEqual(live.waitingThreadIds, [THREAD_A, THREAD_B, THREAD_C, THREAD_E]);
    assert.deepStrictEqual(
      Object.fromEntries(live.decisions.map((entry) => [entry.decisionId, entry.waitsOnPerson])),
      {
        ordinary: false,
        "unknown-protection": false,
        "no-default": true,
        needs: true,
        protected: true,
        "raised-here": true,
      },
    );
  }),
);

it.effect("reports each initiative's latest decision raise or answer across checkouts", () =>
  Effect.gen(function* () {
    const { source, checkoutA, checkoutB, write } = yield* setup();
    yield* write(
      checkoutA,
      decisionRecord("alpha-old", { initiative: "alpha", raisedAt: "2026-11-19T00:00:00Z" }),
    );
    yield* write(
      checkoutB,
      decisionRecord("alpha-answered", {
        initiative: "alpha",
        raisedAt: "2026-11-20T08:00:00Z",
        state: "answered",
        choice: "go",
        chosenBy: "person",
        resolvedAt: "2026-11-21T09:30:00+01:00",
      }),
    );
    yield* write(
      checkoutA,
      decisionRecord("beta-answered", {
        initiative: "beta",
        raisedAt: "2026-11-18T00:00:00Z",
        state: "answered",
        resolvedAt: "2026-11-18T06:00:00Z",
      }),
    );
    yield* write(
      checkoutA,
      decisionRecord("beta-raised", { initiative: "beta", raisedAt: "2026-11-22T00:00:00Z" }),
    );
    yield* write(
      checkoutB,
      decisionRecord("gamma-superseded", {
        initiative: "gamma",
        raisedAt: "2026-11-17T00:00:00Z",
        state: "superseded",
        resolvedAt: "",
      }),
    );
    yield* write(checkoutA, decisionRecord("untagged", { raisedAt: "2026-11-25T00:00:00Z" }));

    const live = yield* source.live;
    assert.deepStrictEqual(Object.fromEntries(live.lastActivityByInitiative), {
      alpha: "2026-11-21T08:30:00.000Z",
      beta: "2026-11-22T00:00:00.000Z",
      gamma: "2026-11-17T00:00:00.000Z",
    });
  }),
);

it.effect("recognises a decision id in dp design output as raised here", () =>
  Effect.gen(function* () {
    const { source } = yield* setup();
    const refs = source.recognize(
      command(
        "dp design run --part web --dir /work/web",
        [
          "web: findings (1 high, 0 medium, 0 low): layout overflow; decision design-web-w1",
          "spend-cap decision spend-cap-api-w1",
          "",
        ].join("\n"),
      ),
    );
    assert.deepStrictEqual(refs, [
      { kind: "dispatch.decision", key: "/work/web#design-web-w1", owns: true },
      { kind: "dispatch.decision", key: "/work/web#spend-cap-api-w1", owns: true },
    ]);
    assert.deepStrictEqual(
      source.recognize(
        command("dp wave status core", "core: parked; decision cap-core-w2\n", "/work/x"),
      ),
      [{ kind: "dispatch.decision", key: "/work/x#cap-core-w2", owns: true }],
    );
  }),
);

it.effect("marks raise and wait refs as owning, and show and answer refs as not", () =>
  Effect.gen(function* () {
    const { source } = yield* setup();
    const owns = (text: string, output: string | null = null) =>
      source.recognize(command(text, output)).map((ref) => ref.owns === true);
    assert.deepStrictEqual(
      owns("dp decision raise --kind x", "decision r-1: default stop after 2026-11-21T10:05:00Z\n"),
      [true],
    );
    assert.deepStrictEqual(owns("dp decision wait d-1"), [true]);
    assert.deepStrictEqual(owns("dp decision show d-1"), [false]);
    assert.deepStrictEqual(owns("dp decision answer d-1 go"), [false]);
  }),
);

it.effect("maps an unbound decision to the chat whose process opened its run", () =>
  Effect.gen(function* () {
    const opened = (dir: string, run: string, pid: number, ts: string) =>
      `${JSON.stringify({
        schema: "dp-run/1",
        ts,
        event: "run-opened",
        run,
        dir,
        part: "core",
        wave: 1,
        spec: ".claude/plans/core.md",
        pid,
        phases: 2,
      })}\n`;
    const { source, checkoutA, write } = yield* setup({
      transcriptFor: THREAD_B,
      pids: { 1111: THREAD_A, 4242: THREAD_B, 2004: THREAD_C },
      // Six runs for one dir, part and wave: only the newest five are kept.
      runFeed: ({ checkoutA }) =>
        [
          opened(checkoutA, "r-oldest", 1111, "2026-11-21T09:00:00Z"),
          opened(checkoutA, "r-1", 4242, "2026-11-21T09:59:00Z"),
          opened(checkoutA, "r-2", 2001, "2026-11-21T10:01:00Z"),
          opened(checkoutA, "r-3", 2002, "2026-11-21T10:02:00Z"),
          opened(checkoutA, "r-4", 2003, "2026-11-21T10:03:00Z"),
          opened(checkoutA, "r-5", 2004, "2026-11-21T10:04:00Z"),
        ].join(""),
    });
    yield* write(checkoutA, decisionRecord("spend-cap", { default: "stop" }));
    yield* write(checkoutA, decisionRecord("before-cap", { raisedAt: "2026-11-21T09:30:00Z" }));
    yield* write(checkoutA, decisionRecord("newest", { raisedAt: "2026-11-21T10:10:00Z" }));
    const cards = decisionCards(yield* source.cardsForThread(THREAD_B));
    assert.deepStrictEqual(
      cards.map((card) => [card.id, card.data.answerable]),
      [[`dispatch.decision:${checkoutA}#spend-cap`, "yes"]],
    );
    assert.deepStrictEqual(
      decisionCards(yield* source.cardsForThread(THREAD_C)).map((card) => card.id),
      [`dispatch.decision:${checkoutA}#newest`],
    );
    assert.deepStrictEqual(yield* source.cardsForThread(THREAD_A), []);
  }),
);
