#!/usr/bin/env node
// oxlint-disable effecttsgo/effect-fn-opportunity -- the services here are one-line stand-ins
/**
 * Runs Tandem's orchestrator rules on a model the user is signed in to, through the shipped chat,
 * decision source and session. See README.md.
 */
import * as NodeUtil from "node:util";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import type { UnsavedChat } from "@t3tools/provider-core/server/driver";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as DecisionEngine from "../../apps/server/src/bots/DecisionEngine.ts";
import * as ServerConfig from "../../apps/server/src/config.ts";
import * as TandemApprovals from "../../apps/server/src/desktopControl/TandemApprovals.ts";
import * as TandemBubbles from "../../apps/server/src/desktopControl/TandemBubbles.ts";
import * as TandemCallClient from "../../apps/server/src/desktopControl/TandemCallClient.ts";
import * as TandemCallSource from "../../apps/server/src/desktopControl/TandemCallSource.ts";
import * as TandemFallbackSource from "../../apps/server/src/desktopControl/TandemFallbackSource.ts";
import { askText, fallbackInstructions } from "../../apps/server/src/desktopControl/TandemRules.ts";
import * as TandemQueue from "../../apps/server/src/desktopControl/TandemQueue.ts";
import * as TandemSession from "../../apps/server/src/desktopControl/TandemSession.ts";
import * as TandemSessionLog from "../../apps/server/src/desktopControl/TandemSessionLog.ts";
import { BUNDLED_CLAUDE_MODEL_CATALOG } from "../../apps/server/src/provider/ClaudeModelCatalog.ts";
import * as ServerSettings from "../../apps/server/src/serverSettings.ts";
import { makeClaudeUnsavedChat } from "../../apps/server/src/textGeneration/ClaudeUnsavedChat.ts";
import { makeCodexUnsavedChat } from "../../apps/server/src/textGeneration/CodexUnsavedChat.ts";
import { CASES, SCRIPT } from "./cases.ts";

const { values: flags } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string", default: "claude-haiku-5-5" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
    live: { type: "boolean", default: false },
  },
});
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);
const samples = Number(flags.samples);
/** 150 words a minute. */
const WORD_MS = 400;
const FINAL_AFTER_MS = 700;
const BUBBLE_WORKS_MS = 25_000;

const openChat = Effect.fnUntraced(function* (instructions: string) {
  const selection = {
    modelSelection: { instanceId: ProviderInstanceId.make("eval"), model: flags.model },
    instructions,
  };
  const open = flags.model.startsWith("claude")
    ? yield* makeClaudeUnsavedChat(
        decodeClaudeSettings({}),
        process.env,
        Effect.succeed(BUNDLED_CLAUDE_MODEL_CATALOG),
      )
    : yield* makeCodexUnsavedChat(decodeCodexSettings({}), process.env);
  return yield* open(selection);
});

const runCases = Effect.gen(function* () {
  const wanted = flags.case?.split(",");
  const rows: Array<object> = [];
  for (const one of CASES.filter(({ id }) => wanted === undefined || wanted.includes(id))) {
    for (let sample = 1; sample <= samples; sample++) {
      const row = yield* Effect.gen(function* () {
        const chat = yield* openChat(fallbackInstructions(true));
        const text = yield* chat.ask(
          askText({
            board: {
              revision: 1,
              path: "fallback",
              listening: "listening",
              bubbles: one.bubbles ?? [],
              queue: [],
              driving: null,
            },
            settled: one.settled,
            tentative: one.tentative ?? "",
            ...(one.elsewhere === undefined ? {} : { elsewhere: one.elsewhere }),
            screen: one.screen,
            thread: one.thread,
            cut: one.cut,
            replied: one.replied,
            changed: one.changed ?? [],
          }),
        );
        const answer = yield* TandemFallbackSource.decodeAnswer(text).pipe(Effect.option);
        return {
          case: one.id,
          sample,
          pass: answer._tag === "Some" && one.pass(answer.value),
          text,
        };
      }).pipe(Effect.scoped);
      rows.push(row);
      yield* Effect.log(`${row.pass ? "pass" : "FAIL"} ${row.case} ${row.pass ? "" : row.text}`);
    }
  }
  return rows;
});

/** Speaks the script to a whole session at speaking pace; its bubbles only write down their work. */
const speak = Effect.fn("speak")(function* (run: number) {
  const began = yield* Clock.currentTimeMillis;
  const at = Effect.map(Clock.currentTimeMillis, (now) => now - began);
  const timeline: Array<{ readonly at: number; readonly what: string }> = [];
  const note = (what: string) =>
    Effect.map(at, (now) => {
      timeline.push({ at: now, what });
    });
  const asks: Array<{ readonly at: number; readonly tookMs: number; readonly text: string }> = [];
  const events = yield* PubSub.unbounded<TandemBubbles.BubbleEvent>();
  const finished = yield* Queue.unbounded<{ readonly threadId: ThreadId; readonly goal: string }>();
  const goals = new Map<string, string>();
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof openChat>>>();
  const scope = yield* Effect.scope;

  let requests = 0;
  const source = TandemFallbackSource.make(
    (instructions) =>
      openChat(instructions).pipe(
        Effect.map((chat): UnsavedChat => ({
          ask: Effect.fnUntraced(function* (text) {
            requests += 1;
            const start = yield* at;
            const answer = yield* chat
              .ask(text)
              .pipe(Effect.onInterrupt(() => note("cut off the model")));
            asks.push({ at: start, tookMs: (yield* at) - start, text: answer });
            return answer;
          }),
        })),
        Effect.provideContext(services),
      ),
    Effect.succeed(true),
    Effect.succeed(fallbackInstructions(true)),
  );

  const layerSettings = ServerSettings.layerTest({
    enableDesktopControl: true,
    tandemLiveSession: true,
  });
  const session = yield* TandemSession.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        TandemQueue.layer,
        TandemApprovals.layer,
        layerSettings,
        Layer.succeed(TandemFallbackSource.TandemFallback, source),
        Layer.succeed(TandemSessionLog.TandemSessionLog, {
          append: ({ bubbleId, outcome }) => note(`log ${bubbleId} ${outcome.kind}`),
        }),
        Layer.effect(TandemCallSource.TandemCall, TandemCallSource.make).pipe(
          Layer.provide(
            Layer.mergeAll(
              layerSettings,
              Layer.succeed(TandemCallClient.TandemCallClient, {
                grant: Effect.succeed({ granted: false as const, reason: "not-enabled" as const }),
                onAccountChange: () => Effect.void,
              }),
            ),
          ),
        ),
        Layer.succeed(DecisionEngine.DecisionEngine, {
          decide: () =>
            Effect.fail(
              new DecisionEngine.DecisionEngineError({ code: "TIMEOUT", message: "Not used." }),
            ),
        }),
        Layer.succeed(TandemBubbles.TandemBubbles, {
          warm: Effect.void,
          launch: Effect.fnUntraced(function* ({ goal }) {
            const threadId = ThreadId.make(`thread:${goals.size + 1}`);
            goals.set(threadId, goal);
            yield* note(`launch ${threadId} ${goal}`);
            yield* Effect.sleep("500 millis");
            yield* Effect.gen(function* () {
              yield* Effect.sleep("1500 millis");
              yield* PubSub.publish(events, { kind: "stepped", threadId });
              yield* Effect.sleep(BUBBLE_WORKS_MS);
              yield* Queue.offer(finished, { threadId, goal });
            }).pipe(Effect.forkIn(scope));
            return threadId;
          }),
          send: ({ threadId, text, restart }) =>
            note(`${restart ? "steer" : "add"} ${threadId} ${text.replaceAll("\n", " ")}`),
          isBubble: () => Effect.succeed(true),
          interrupt: (threadId) =>
            note(`stop ${threadId}`).pipe(Effect.as({ known: true, cancel: Effect.void })),
          end: (threadId) => note(`end ${threadId} ${goals.get(threadId)}`),
          promote: (threadId) => note(`promote ${threadId}`),
          events: Stream.fromPubSub(events),
        }),
      ),
    ),
  );
  yield* session.outputs.pipe(
    Stream.runForEach((output) =>
      output.kind === "decided"
        ? Effect.void
        : note(`${output.kind} ${"text" in output ? output.text : output.state}`),
    ),
    Effect.forkScoped,
  );

  yield* Queue.take(finished).pipe(
    Effect.flatMap(({ threadId, goal }) =>
      session.reported(threadId, `I finished: ${goal}. The answer is on your screen.`).pipe(
        Effect.andThen(
          PubSub.publish(events, {
            kind: "run",
            threadId,
            runId: RunId.make("eval"),
            status: "completed",
          }),
        ),
      ),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  yield* session.opened;
  yield* Effect.sleep("4 seconds");
  requests = 0;
  let spokenMs = 0;
  const rows = [];
  for (const [index, line] of SCRIPT.entries()) {
    const words = line.say.split(" ");
    const id = `u${index}`;
    const heardAt = new Map<string, number>();
    const from = timeline.length;
    const asked = requests;
    yield* note(`"${line.say}"`);
    for (const [count, word] of words.entries()) {
      yield* session.hear({
        id,
        text: words.slice(0, count + 1).join(" "),
        final: false,
        typed: false,
      });
      heardAt.set(word, yield* at);
      yield* Effect.sleep(WORD_MS);
    }
    spokenMs += words.length * WORD_MS;
    yield* Effect.sleep(FINAL_AFTER_MS);
    yield* session.hear({ id, text: line.say, final: true, typed: false });
    yield* Effect.sleep(line.pauseMs);
    const did = timeline.slice(from + 1);
    rows.push({
      run,
      say: line.say,
      did,
      requests: requests - asked,
      waits: line.want.map(({ after, did: wanted }) => ({
        after,
        ms:
          (did.find((entry) => wanted.test(entry.what))?.at ?? Number.POSITIVE_INFINITY) -
          (heardAt.get(after) ?? 0),
      })),
      board: (yield* session.board).bubbles.map(({ goal, status }) => `${goal} [${status}]`),
    });
  }
  return { rows, requests, spokenMs, asks };
}, Effect.scoped);

const runLive = Effect.gen(function* () {
  const runs: Array<Effect.Success<ReturnType<typeof speak>>> = [];
  for (let run = 1; run <= samples; run++) {
    const result = yield* speak(run);
    runs.push(result);
    for (const row of result.rows) {
      yield* Effect.log(
        `${run}: "${row.say}" ${row.requests} requests, waits ${row.waits.map(({ after, ms }) => `${after} ${ms}ms`).join(", ") || "-"}\n${row.did.map((entry) => `   ${entry.at}ms ${entry.what}`).join("\n")}\n   board: ${row.board.join(" | ") || "empty"}`,
      );
    }
  }
  const wanted = runs.flatMap(({ rows }) => rows.flatMap((row) => row.waits.map(({ ms }) => ms)));
  const waits = wanted.filter(Number.isFinite).toSorted((a, b) => a - b);
  const asks = runs
    .flatMap((run) => run.asks.map(({ tookMs }) => tookMs))
    .toSorted((a, b) => a - b);
  const sum = (pick: (run: (typeof runs)[number]) => number) =>
    runs.reduce((total, run) => total + pick(run), 0);
  yield* Effect.log(
    `Deciding word to action: median ${waits[Math.floor(waits.length / 2)]} ms, worst ${waits.at(-1)} ms; ${wanted.length - waits.length} of ${wanted.length} never came. ` +
      `Model answer: median ${asks[Math.floor(asks.length / 2)]} ms, worst ${asks.at(-1)} ms. ` +
      `${((sum((run) => run.requests) * 60_000) / sum((run) => run.spokenMs)).toFixed(1)} requests per minute of speech.`,
  );
  return runs;
});

const main = Effect.gen(function* () {
  if (flags.out === undefined) return yield* Effect.die("--out <dir> is required");
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const rows: ReadonlyArray<object> = yield* flags.live ? runLive : runCases;
  yield* fs.makeDirectory(flags.out, { recursive: true });
  yield* fs.writeFileString(
    path.join(flags.out, "results.jsonl"),
    `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`,
  );
});

main.pipe(
  Effect.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "tandem-orchestrator-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
  NodeRuntime.runMain,
);
