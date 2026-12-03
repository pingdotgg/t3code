import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  type JarvisCard,
  type PluginCard,
  PluginCardError,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as JarvisCli from "../../jarvis/JarvisCli.ts";
import * as JarvisToday from "../../jarvis/JarvisToday.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ServerSettingsService from "../../serverSettings.ts";
import { PluginThreadIndex } from "../core/PluginThreadIndex.ts";
import { jarvisSource } from "./jarvisSource.ts";

const JARVIS_THREAD = ThreadId.make("thread-jarvis");
const OTHER_JARVIS_THREAD = ThreadId.make("thread-jarvis-2");
const PLAIN_THREAD = ThreadId.make("thread-plain");
const NOW = Date.parse("2026-12-01T08:00:00.000Z");
const HASH = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08";
const OTHER_HASH = "60303ae22b998861bce3b28f33eec1be758a213c86c93c076dbe9f558c11c752";

const INFO = {
  v: 1,
  type: "jarvis.info",
  contract: 1,
  copy: "main",
  paths: {
    db: "/Users/u/.local/state/jarvis/jarvis.db",
    dataDir: "/Users/u/.local/share/jarvis",
    runtimeDir: "/Users/u/.local/state/jarvis/run",
    socket: "/Users/u/.local/state/jarvis/run/desk.sock",
    feedDir: "",
  },
  mcp: {
    name: "jarvis",
    command: "/Users/u/.bun/bin/bun",
    args: ["/Users/u/dev/jarvis/src/face/mcp.ts"],
    threadArgs: ["--rucode-thread", "<threadId>", "--rucode-environment", "<environmentId>"],
  },
  morningPrompt: "Open today's thread.",
  watcher: { reachable: true, protocol: 1 },
  store: { exists: true },
} as const;

const PIPELINE_CARD = {
  id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
  threadId: JARVIS_THREAD,
  kind: "retry-pipeline",
  title: "Retry pipeline 4567 of group/app",
  source: "group/app!51",
  ask: "Retry failed pipeline 4567 on feature-x of group/app (!51)",
  context: null,
  options: [],
  effectText: "Retry the selected pipeline.\n  Second line, with trailing space éü ",
  effectHash: HASH,
  state: "proposed",
  reason: "I'd retry it; the failure is the flaky job again.",
  proposedAt: "2026-12-01T08:02:11.120Z",
  decidedAt: null,
  settledAt: null,
  expiresAt: "2026-12-01T20:02:11.120Z",
  outcome: null,
} satisfies JarvisCard;

const REPLY_CARD = {
  id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c",
  threadId: JARVIS_THREAD,
  kind: "review-reply",
  title: "Reply to Dana on group/app!51",
  source: "group/app!51 · review thread",
  ask: "Post this reply on the review thread.",
  context: {
    author: "Dana",
    location: "src/app.ts:42",
    at: "2026-12-01T07:30:00.000Z",
    text: "Can we avoid the extra allocation here?",
  },
  options: [
    { label: "Short answer", description: null, suggested: true },
    {
      label: "Explain the trade-off",
      description: "Longer, links the benchmark",
      suggested: false,
    },
  ],
  effectText: "Post: “Good catch, I'll reuse the buffer.”",
  effectHash: OTHER_HASH,
  state: "proposed",
  reason: null,
  proposedAt: "2026-12-01T08:03:00.000Z",
  decidedAt: null,
  settledAt: null,
  expiresAt: null,
  outcome: null,
} satisfies JarvisCard;

const POSTED_REPLY_CARD = {
  ...REPLY_CARD,
  id: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d",
  state: "succeeded",
  decidedAt: "2026-12-01T08:05:00.000Z",
  settledAt: "2026-12-01T08:05:02.000Z",
  outcome: {
    status: "succeeded",
    detail: null,
    receiptUrl: "https://gitlab.example.com/group/app/-/merge_requests/51#note_9001",
  },
} satisfies JarvisCard;

const output = (stdout: string, code = 0, timedOut = false): ProcessRunner.ProcessRunOutput => ({
  stdout,
  stderr: "",
  code: timedOut ? null : ChildProcessSpawner.ExitCode(code),
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});
const json = (value: unknown, code = 0) =>
  Effect.succeed(output(`${JSON.stringify(value)}\n`, code));
const failure = (code: string, detail: string) =>
  json({ v: 1, type: "jarvis.error", code, detail, card: null }, 1);

type Runner = ProcessRunner.ProcessRunner["Service"]["run"];

interface SetupOptions {
  readonly enabled?: boolean;
  readonly watcherReachable?: boolean;
  readonly contract?: number;
  readonly cards?: (thread: string) => ReadonlyArray<JarvisCard>;
  readonly cardsRun?: Runner;
  readonly decideRun?: Runner;
  readonly without?: "cli" | "today";
}

const setup = Effect.fnUntraced(function* (options: SetupOptions = {}) {
  const realFs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const feedDir = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-jarvis-source-" });
  yield* TestClock.setTime(NOW);

  const watched: Array<string> = [];
  const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
  const fs = {
    ...realFs,
    watch: (target: string, watchOptions?: FileSystem.WatchOptions) => {
      watched.push(target);
      watchOptions?.onReady?.();
      return Stream.fromQueue(events);
    },
  } satisfies FileSystem.FileSystem;

  const calls: Array<ProcessRunner.ProcessRunInput> = [];
  const verbCalls = (verb: string) => calls.filter((call) => call.args[1] === verb);
  const info = {
    ...INFO,
    contract: options.contract ?? 1,
    paths: { ...INFO.paths, feedDir },
    watcher: { ...INFO.watcher, reachable: options.watcherReachable ?? true },
  };
  const cardsFor = options.cards ?? (() => [PIPELINE_CARD]);
  const runner: Runner = (input) =>
    Effect.suspend(() => {
      calls.push(input);
      switch (input.args[1]) {
        case "info":
          return json(info);
        case "cards": {
          const thread = input.args[3] ?? "";
          return options.cardsRun === undefined
            ? json({
                v: 1,
                type: "jarvis.cards",
                thread,
                cards: cardsFor(thread).map((card) => ({ ...card, threadId: thread })),
              })
            : options.cardsRun(input);
        }
        default: {
          const decided = [PIPELINE_CARD, REPLY_CARD].find((card) => card.id === input.args[3]);
          return options.decideRun === undefined
            ? json({
                v: 1,
                type: "jarvis.decide",
                result: input.args.includes("cancel") ? "cancelled" : "succeeded",
                card: { ...(decided ?? PIPELINE_CARD), state: "executing" },
              })
            : options.decideRun(input);
        }
      }
    });

  const settings = yield* ServerSettingsService.ServerSettingsService.pipe(
    Effect.provide(
      ServerSettingsService.ServerSettingsService.layerTest({
        jarvis: { enabled: options.enabled ?? true, bunPath: "bun", repoPath: "/jarvis" },
      }),
    ),
  );
  const cliContext = yield* Layer.build(
    JarvisCli.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ServerSettingsService.ServerSettingsService, settings),
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(EnvironmentId.make("env-abc")),
          }),
          Layer.succeed(ProcessRunner.ProcessRunner, { run: runner }),
        ),
      ),
    ),
  ).pipe(
    Effect.provideService(HostProcess.Environment, { HOME: "/owner", PATH: "/usr/bin" }),
    Effect.provideService(HostProcess.HomeDirectory, "/Users/u"),
  );
  const cli = Context.get(cliContext, JarvisCli.JarvisCli);

  const today: JarvisToday.JarvisToday["Service"] = {
    ...JarvisToday.unavailable,
    isJarvisThreadId: (threadId) =>
      Effect.succeed(threadId === JARVIS_THREAD || threadId === OTHER_JARVIS_THREAD),
  };

  const services = Layer.mergeAll(
    Layer.succeed(FileSystem.FileSystem, fs),
    Layer.succeed(Path.Path, path),
    Layer.succeed(ProcessRunner.ProcessRunner, { run: runner }),
    Layer.mock(PluginThreadIndex)({}),
  );
  const withServices = jarvisSource.pipe(Effect.provide(services));
  const withToday =
    options.without === "today"
      ? withServices
      : withServices.pipe(Effect.provideService(JarvisToday.JarvisToday, today));
  const source = yield* options.without === "cli"
    ? withToday
    : withToday.pipe(Effect.provideService(JarvisCli.JarvisCli, cli));

  const cardsForThread = (threadId: ThreadId) =>
    source.cardsForThread!(threadId).pipe(Effect.provide(services));
  const runAction = (card: PluginCard, actionId: string) =>
    source.runAction!(card, actionId).pipe(Effect.provide(services), Effect.exit);

  return {
    source,
    services,
    settings,
    feedDir,
    watched,
    events,
    calls,
    verbCalls,
    cardsForThread,
    runAction,
  };
});

const expectActionError = (
  exit: Exit.Exit<void, PluginCardError>,
  reason: string,
  detail?: string,
) => {
  expect(Exit.isFailure(exit)).toBe(true);
  const error = Exit.isFailure(exit) ? Exit.findErrorOption(exit) : null;
  const value = error?._tag === "Some" ? error.value : null;
  expect(value).toBeInstanceOf(PluginCardError);
  expect(value?.reason).toBe(reason);
  expect(value?.detail).toBe(detail);
};

const captureWarnings = () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { warnings, logger };
};

const decideArgs = (choice: "confirm" | "cancel", card: JarvisCard = PIPELINE_CARD) => [
  "decide",
  "--card",
  card.id,
  "--hash",
  card.effectHash,
  "--choice",
  choice,
  "--timeout-seconds",
  "110",
];

it.layer(NodeServices.layer)("jarvis source", (it) => {
  it.effect("recognizes no command and resolves no anchored card", () =>
    Effect.gen(function* () {
      const { source, services } = yield* setup();
      expect(
        source.recognize({
          threadId: JARVIS_THREAD,
          turnItemId: TurnItemId.make("item-1"),
          command: "bun /jarvis/src/confirm/cli.ts cards --thread thread-jarvis",
          output: null,
          exitCode: 0,
          cwd: "/repo",
          completedAt: null,
        }),
      ).toEqual([]);
      expect(
        yield* source
          .resolve({ kind: "jarvis.proposal", key: PIPELINE_CARD.id }, JARVIS_THREAD)
          .pipe(Effect.provide(services)),
      ).toBeNull();
    }),
  );

  it.effect("returns no cards and starts no process for a thread that is not a Jarvis thread", () =>
    Effect.gen(function* () {
      const { cardsForThread, calls, watched } = yield* setup();
      expect(yield* cardsForThread(PLAIN_THREAD)).toEqual([]);
      expect(calls).toEqual([]);
      expect(watched).toEqual([]);
    }),
  );

  it.effect("returns no cards and runs nothing when either Jarvis service is absent", () =>
    Effect.gen(function* () {
      for (const without of ["cli", "today"] as const) {
        const { cardsForThread, calls, watched } = yield* setup({ without });
        expect(yield* cardsForThread(JARVIS_THREAD), without).toEqual([]);
        expect(calls, without).toEqual([]);
        expect(watched, without).toEqual([]);
      }
    }),
  );

  it.effect("renders a proposed card with Jarvis's own text and exactly Confirm then Cancel", () =>
    Effect.gen(function* () {
      const { cardsForThread, verbCalls, watched, feedDir } = yield* setup();
      const cards = yield* cardsForThread(JARVIS_THREAD);

      expect(cards).toHaveLength(1);
      const [card] = cards;
      expect(card).toMatchObject({
        id: `jarvis.proposal:${PIPELINE_CARD.id}`,
        kind: "jarvis.proposal",
        threadId: JARVIS_THREAD,
        placement: { type: "time", at: "2026-12-01T08:02:11.120Z" },
        updatedAt: "2026-12-01T08:00:00.000Z",
        data: { card: PIPELINE_CARD },
        actions: [
          { id: `confirm:${HASH}`, label: "Confirm", type: "command" },
          { id: `cancel:${HASH}`, label: "Cancel", type: "command" },
        ],
      });
      expect(card?.actions).toHaveLength(2);
      const shown = card?.kind === "jarvis.proposal" ? card.data.card : null;
      expect(shown?.effectText).toBe(
        "Retry the selected pipeline.\n  Second line, with trailing space éü ",
      );
      expect(shown?.title).toBe("Retry pipeline 4567 of group/app");
      expect(shown?.ask).toBe("Retry failed pipeline 4567 on feature-x of group/app (!51)");
      expect(verbCalls("cards")[0]?.args.slice(1)).toEqual(["cards", "--thread", JARVIS_THREAD]);
      expect(watched).toEqual([feedDir]);
    }),
  );

  it.effect("still shows cards while Jarvis's watcher is down", () =>
    Effect.gen(function* () {
      const { cardsForThread } = yield* setup({ watcherReachable: false });
      expect(yield* cardsForThread(JARVIS_THREAD)).toHaveLength(1);
    }),
  );

  it.effect("returns no cards without asking Jarvis when it is off or too old", () =>
    Effect.gen(function* () {
      const off = yield* setup({ enabled: false });
      expect(yield* off.cardsForThread(JARVIS_THREAD)).toEqual([]);
      expect(off.calls).toEqual([]);

      const old = yield* setup({ contract: 2 });
      expect(yield* old.cardsForThread(JARVIS_THREAD)).toEqual([]);
      expect(old.calls.map((call) => call.args[1])).toEqual(["info"]);
      expect(old.watched).toEqual([]);
    }),
  );

  it.effect("passes a review reply's source, context, options and receipt through unchanged", () =>
    Effect.gen(function* () {
      const { cardsForThread } = yield* setup({ cards: () => [REPLY_CARD, POSTED_REPLY_CARD] });
      const [proposed, posted] = yield* cardsForThread(JARVIS_THREAD);

      expect(proposed?.kind === "jarvis.proposal" ? proposed.data.card : null).toEqual(REPLY_CARD);
      expect(proposed?.actions.map((action) => action.id)).toEqual([
        `confirm:${OTHER_HASH}`,
        `cancel:${OTHER_HASH}`,
      ]);
      const settled = posted?.kind === "jarvis.proposal" ? posted.data.card : null;
      expect(settled).toEqual(POSTED_REPLY_CARD);
      expect(settled?.source).toBe("group/app!51 · review thread");
      expect(settled?.context?.text).toBe("Can we avoid the extra allocation here?");
      expect(settled?.options.map((option) => option.label)).toEqual([
        "Short answer",
        "Explain the trade-off",
      ]);
      expect(settled?.outcome?.receiptUrl).toBe(
        "https://gitlab.example.com/group/app/-/merge_requests/51#note_9001",
      );
      expect(posted?.actions).toEqual([]);
    }),
  );

  it.effect("offers no action in any state but proposed", () =>
    Effect.gen(function* () {
      const states = [
        "executing",
        "succeeded",
        "failed",
        "ambiguous",
        "refused",
        "cancelled",
        "stale",
      ] as const;
      const { cardsForThread } = yield* setup({
        cards: () =>
          states.map((state, index) => ({
            ...PIPELINE_CARD,
            id: `card-${index}`,
            state,
          })),
      });
      const cards = yield* cardsForThread(JARVIS_THREAD);
      expect(
        cards.map((card) => (card.kind === "jarvis.proposal" ? card.data.card.state : null)),
      ).toEqual(states);
      for (const card of cards) expect(card.actions).toEqual([]);
    }),
  );

  it.effect("keeps updatedAt while a card is unchanged and moves it when the card changes", () =>
    Effect.gen(function* () {
      let state: JarvisCard["state"] = "proposed";
      const { cardsForThread } = yield* setup({
        cards: () => [{ ...PIPELINE_CARD, state }],
      });
      const first = (yield* cardsForThread(JARVIS_THREAD))[0];
      expect(first?.updatedAt).toBe("2026-12-01T08:00:00.000Z");

      yield* TestClock.adjust("5 seconds");
      expect((yield* cardsForThread(JARVIS_THREAD))[0]?.updatedAt).toBe("2026-12-01T08:00:00.000Z");

      state = "executing";
      yield* TestClock.adjust("1 second");
      expect((yield* cardsForThread(JARVIS_THREAD))[0]?.updatedAt).toBe("2026-12-01T08:00:06.000Z");
    }),
  );

  it.effect("reads cards once within 750 ms and again after it", () =>
    Effect.gen(function* () {
      const { cardsForThread, verbCalls } = yield* setup();
      yield* cardsForThread(JARVIS_THREAD);
      yield* TestClock.adjust("749 millis");
      yield* cardsForThread(JARVIS_THREAD);
      expect(verbCalls("cards")).toHaveLength(1);

      yield* TestClock.adjust("2 millis");
      yield* cardsForThread(JARVIS_THREAD);
      expect(verbCalls("cards")).toHaveLength(2);
    }),
  );

  it.effect("asks for each thread's cards separately", () =>
    Effect.gen(function* () {
      const { cardsForThread, verbCalls } = yield* setup();
      yield* cardsForThread(JARVIS_THREAD);
      yield* cardsForThread(OTHER_JARVIS_THREAD).pipe(Effect.ignore);
      expect(verbCalls("cards").map((call) => call.args[3])).toEqual([
        JARVIS_THREAD,
        OTHER_JARVIS_THREAD,
      ]);
    }),
  );

  it.effect("yields no cards and one warning for the thread whose read failed", () =>
    Effect.gen(function* () {
      const { cardsForThread } = yield* setup({
        cardsRun: (input) =>
          input.args[3] === OTHER_JARVIS_THREAD
            ? failure("internal", "Jarvis hit a problem.")
            : json({
                v: 1,
                type: "jarvis.cards",
                thread: input.args[3],
                cards: [PIPELINE_CARD],
              }),
      });
      const { warnings, logger } = captureWarnings();
      const broken = yield* cardsForThread(OTHER_JARVIS_THREAD).pipe(Effect.withLogger(logger));
      expect(broken).toEqual([]);
      expect(warnings).toHaveLength(1);

      const healthy = yield* cardsForThread(JARVIS_THREAD).pipe(Effect.withLogger(logger));
      expect(healthy).toHaveLength(1);
      expect(warnings).toHaveLength(1);
    }),
  );

  it.effect("runs decide with the card id, the action's hash and choice confirm", () =>
    Effect.gen(function* () {
      const { cardsForThread, runAction, verbCalls } = yield* setup();
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      const exit = yield* runAction(card!, `confirm:${HASH}`);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(verbCalls("decide")).toHaveLength(1);
      expect(verbCalls("decide")[0]?.args.slice(1)).toEqual(decideArgs("confirm"));
    }),
  );

  it.effect("runs decide with choice cancel for Cancel", () =>
    Effect.gen(function* () {
      const { cardsForThread, runAction, verbCalls } = yield* setup({
        cards: () => [REPLY_CARD],
      });
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      const exit = yield* runAction(card!, `cancel:${OTHER_HASH}`);

      expect(Exit.isSuccess(exit)).toBe(true);
      expect(verbCalls("decide")[0]?.args.slice(1)).toEqual(decideArgs("cancel", REPLY_CARD));
    }),
  );

  it.effect("refuses an action whose hash is not the card's current hash, and runs nothing", () =>
    Effect.gen(function* () {
      const { cardsForThread, runAction, calls } = yield* setup();
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      const before = calls.length;
      for (const actionId of [
        `confirm:${OTHER_HASH}`,
        `cancel:${OTHER_HASH}`,
        "confirm:",
        "cancel:",
        `confirm: ${HASH}`,
        `confirm:${HASH.toUpperCase()}`,
        `confirm:${HASH}0`,
        HASH,
        `reply:${HASH}`,
        `Confirm:${HASH}`,
        "",
      ]) {
        expectActionError(yield* runAction(card!, actionId), "unknown-action");
      }
      const notJarvis = { ...card!, kind: "gitty.push" } as unknown as PluginCard;
      expectActionError(yield* runAction(notJarvis, `confirm:${HASH}`), "unknown-action");
      expect(calls).toHaveLength(before);
    }),
  );

  it.effect.each([
    ["jarvis-down", "jarvis-unavailable"],
    ["jarvis-mismatch", "jarvis-unavailable"],
    ["usage", "jarvis-unavailable"],
    ["unknown-card", "jarvis-card-changed"],
    ["hash-mismatch", "jarvis-card-changed"],
    ["already-decided", "jarvis-card-changed"],
    ["expired", "jarvis-card-changed"],
    ["choice-required", "jarvis-card-changed"],
    ["execution-failed", "jarvis-action-failed"],
    ["refused", "jarvis-refused"],
    ["outcome-unknown", "jarvis-outcome-unknown"],
    ["timeout", "jarvis-outcome-unknown"],
    ["internal", "jarvis-outcome-unknown"],
  ] as const)("maps Jarvis's %s to %s with Jarvis's own sentence", ([code, reason]) =>
    Effect.gen(function* () {
      const detail = `Jarvis says ${code}.\nSecond line.`;
      const { cardsForThread, runAction } = yield* setup({
        decideRun: () => failure(code, detail),
      });
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      expectActionError(yield* runAction(card!, `confirm:${HASH}`), reason, detail);
    }),
  );

  it.effect("maps a review reply Jarvis refuses because its thread moved on", () =>
    Effect.gen(function* () {
      const detail = "The review thread moved on, so I did not post.";
      const { cardsForThread, runAction } = yield* setup({
        cards: () => [REPLY_CARD],
        decideRun: () => failure("refused", detail),
      });
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      expectActionError(yield* runAction(card!, `confirm:${OTHER_HASH}`), "jarvis-refused", detail);
    }),
  );

  it.effect("treats a non-JSON answer and a process that timed out as outcome unknown", () =>
    Effect.gen(function* () {
      const garbled = yield* setup({ decideRun: () => Effect.succeed(output("not json at all")) });
      const [first] = yield* garbled.cardsForThread(JARVIS_THREAD);
      expectActionError(
        yield* garbled.runAction(first!, `confirm:${HASH}`),
        "jarvis-outcome-unknown",
        "Jarvis didn't give me a usable answer.",
      );

      const slow = yield* setup({ decideRun: () => Effect.succeed(output("", 0, true)) });
      const [second] = yield* slow.cardsForThread(JARVIS_THREAD);
      expectActionError(
        yield* slow.runAction(second!, `confirm:${HASH}`),
        "jarvis-outcome-unknown",
        "Jarvis took too long to answer.",
      );
    }),
  );

  it.effect("reports Jarvis as unavailable when it cannot start or has been turned off", () =>
    Effect.gen(function* () {
      const unstartable = yield* setup({
        decideRun: (input) =>
          Effect.fail(
            new ProcessRunner.ProcessSpawnError({
              command: input.command,
              argumentCount: input.args.length,
              cause: new Error("ENOENT"),
            }),
          ),
      });
      const [first] = yield* unstartable.cardsForThread(JARVIS_THREAD);
      expectActionError(
        yield* unstartable.runAction(first!, `confirm:${HASH}`),
        "jarvis-unavailable",
        "Jarvis couldn't start.",
      );

      const { cardsForThread, runAction, settings, verbCalls } = yield* setup();
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      yield* settings.updateSettings({ jarvis: { enabled: false } });
      expectActionError(
        yield* runAction(card!, `confirm:${HASH}`),
        "jarvis-unavailable",
        "Jarvis is turned off in this environment's settings.",
      );
      expect(verbCalls("decide")).toEqual([]);
    }),
  );

  it.effect("reads cards again after a decision, whether it succeeded or failed", () =>
    Effect.gen(function* () {
      let failing = false;
      const { cardsForThread, runAction, verbCalls } = yield* setup({
        decideRun: () =>
          failing
            ? failure("execution-failed", "It failed.")
            : json({
                v: 1,
                type: "jarvis.decide",
                result: "succeeded",
                card: { ...PIPELINE_CARD, state: "executing" },
              }),
      });
      const [card] = yield* cardsForThread(JARVIS_THREAD);
      expect(verbCalls("cards")).toHaveLength(1);

      yield* runAction(card!, `confirm:${HASH}`);
      yield* cardsForThread(JARVIS_THREAD);
      expect(verbCalls("cards")).toHaveLength(2);

      failing = true;
      expectActionError(
        yield* runAction(card!, `confirm:${HASH}`),
        "jarvis-action-failed",
        "It failed.",
      );
      yield* cardsForThread(JARVIS_THREAD);
      expect(verbCalls("cards")).toHaveLength(3);
    }),
  );

  it.effect(
    "signals one change for seq after the 250 ms debounce, and the next read refetches",
    () =>
      Effect.gen(function* () {
        const { source, services, cardsForThread, events, feedDir, verbCalls } = yield* setup();
        const seen = yield* Queue.unbounded<void>();
        yield* Stream.runForEach(source.changes!, () => Queue.offer(seen, undefined)).pipe(
          Effect.provide(services),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* cardsForThread(JARVIS_THREAD);
        expect(verbCalls("cards")).toHaveLength(1);

        yield* Queue.offer(events, { _tag: "Update", path: `${feedDir}/seq.tmp` });
        yield* Queue.offer(events, { _tag: "Update", path: `${feedDir}/cards.json` });
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(seen)).toBe(0);

        yield* cardsForThread(JARVIS_THREAD);
        expect(verbCalls("cards")).toHaveLength(2);

        yield* Queue.offer(events, { _tag: "Update", path: `${feedDir}/seq` });
        yield* Queue.offer(events, { _tag: "Create", path: `${feedDir}/seq` });
        yield* TestClock.adjust("249 millis");
        expect(yield* Queue.size(seen)).toBe(0);
        yield* TestClock.adjust("1 millis");
        yield* Queue.take(seen);

        yield* cardsForThread(JARVIS_THREAD);
        expect(verbCalls("cards")).toHaveLength(3);
        yield* TestClock.adjust("10 seconds");
        expect(yield* Queue.size(seen)).toBe(0);
      }),
  );
});
