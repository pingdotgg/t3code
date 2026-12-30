import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2RunStatus,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { TandemBoard, TandemBubble, TandemReplyOver } from "@t3tools/contracts/tandemSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import * as SpeechCleanupTagger from "../speech/cleanup/CleanupTagger.ts";
import * as SpeechModelStore from "../speech/SpeechModelStore.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as ClickFinder from "./ClickFinder.ts";
import * as DesktopControl from "./DesktopControl.ts";
import { classifyPillRequest } from "./PillAnswer.ts";
import type { LiveVoiceEvent } from "./LiveVoiceBridge.ts";
import { pillMessage, type UtteranceRevision } from "./PillMessage.ts";
import { emptyState } from "./TandemBoard.ts";
import * as TandemSession from "./TandemSession.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";
import * as TandemVoice from "./TandemVoice.ts";
import * as TruSphereVoiceClient from "./TruSphereVoiceClient.ts";

const info: DesktopControl.HelperInfo = {
  displays: [
    { id: 1, x: 0, y: 0, width: 1728, height: 1117, main: true },
    { id: 2, x: -3440, y: -407, width: 3440, height: 1440, main: false },
  ],
  front: { pid: 7, name: "TextEdit" },
  pointer: { x: -1720, y: 313 },
  accessibility: true,
  screenRecording: true,
  ink: [{ id: 4, shape: "circle", points: [{ x: -1720, y: 313 }], radius: 43 }],
};

const thread = { threadId: ThreadId.make("thread-a") };

/** Waits for the service to make this call on its helper or its threads. */
const called = (calls: Queue.Queue<string>, name: string): Effect.Effect<void> =>
  Effect.flatMap(Queue.take(calls), (call) => (call === name ? Effect.void : called(calls, name)));

const setup = (options: {
  readonly enabled?: boolean;
  /** False while the pill can't be seen, as in Mission Control. */
  readonly pillShows?: boolean;
  readonly keyHeld?: boolean;
  /** The pill's saved thread; share it between two layers to stand for a server restart. */
  readonly saved?: { threadId: ThreadId | undefined };
  readonly carefulVoice?: boolean;
  readonly realtimeVoice?: boolean;
  readonly canSteer?: boolean;
  readonly platform?: NodeJS.Platform;
  readonly info?: DesktopControl.HelperInfo;
  /** What the helper answers a tandem tool. */
  readonly read?: object;
  readonly act?: DesktopControl.HelperActOutput;
  readonly capturedAt?: number;
  readonly stops?: Queue.Queue<DesktopControl.StopReason>;
  /** What the live session does on Stop, for a test with one. */
  readonly sessionStop?: Effect.Effect<void>;
  /** The live session with a part of it replaced. */
  readonly session?: Partial<TandemSession.TandemSession["Service"]>;
  /** How long ending a thread's turn takes. */
  readonly interrupting?: Effect.Effect<void>;
  readonly prompts?: Queue.Queue<DesktopControl.PillEvent>;
  readonly exits?: Queue.Queue<void>;
  readonly lost?: Queue.Queue<void>;
  readonly liveSession?: boolean;
  readonly runs?: Queue.Queue<{
    readonly threadId: ThreadId;
    readonly status: OrchestrationV2RunStatus;
  }>;
  readonly answers?: Queue.Queue<{ readonly threadId: ThreadId; readonly text: string }>;
  readonly ledger?: boolean;
  readonly pings?: Queue.Queue<DesktopControl.TaskPingEvent>;
  /** When the message came that began the thread's turn. */
  readonly requested?: { at: number };
  /** Pull requests already linked to threads when desktop control starts. */
  readonly linked?: ReadonlyArray<DesktopControl.PullRequestSighting>;
  /** Hears the name of each status, reader, ping and interrupt call. */
  readonly calls?: Queue.Queue<string>;
  /** What the click finder answers, in turn; unset means none is set up. */
  readonly found?: ReadonlyArray<{ readonly x: number; readonly y: number }>;
  /** How many people the click finder says hold each click up; unset means it is not busy. */
  readonly busyWith?: number;
  /** Runs while the click finder is looking, as things can happen before it answers. */
  readonly whileFinding?: () => Effect.Effect<void>;
  /** Runs while the helper is carrying out a batch. */
  readonly whileActing?: () => Effect.Effect<void>;
  /** Frame payloads returned in turn; unset yields a distinct string per capture. */
  readonly frames?: ReadonlyArray<string>;
  /** Listening stream events from the helper. */
  readonly streamEvents?: Queue.Queue<DesktopControl.StreamEvent>;
  /** Cached tiles held by the fake click finder, and their locateCached answers in turn. */
  readonly cachedTiles?: ReadonlyArray<ClickFinder.CachedTile>;
  readonly cachedFound?: ReadonlyArray<{ readonly x: number; readonly y: number } | undefined>;
  /** The pill's live voice connection opening and closing. */
  readonly live?: Queue.Queue<LiveVoiceEvent>;
  /** Whether TruSphere grants live voice sessions; unset leaves its client out. */
  readonly liveAllowed?: boolean;
  /** Use the real ClickFinder.layer instead of the fake finder. */
  readonly realFinder?: boolean;
  /** Tandem's live session is on; takes the text of each card it shows. */
  readonly sessionCards?: Queue.Queue<string>;
  /** Tells when a spoken reply is over; without it, each is as soon as it was handed over. */
  readonly repliesOver?: Queue.Queue<TandemReplyOver>;
  /** Saved reply-voice settings, and whether Kokoro is installed. */
  readonly voice?: {
    readonly replies?: boolean;
    readonly engine?: "apple" | "kokoro";
    readonly installed?: boolean;
  };
}) => {
  const captures: Array<DesktopControl.CaptureOptions | undefined> = [];
  const asked: Array<{ readonly width: number; readonly description: string }> = [];
  const directOnlys: Array<boolean> = [];
  const askedCached: Array<{
    readonly tileId: string;
    readonly frameId: string;
    readonly description: string;
  }> = [];
  const uploaded: Array<ClickFinder.StreamFrame> = [];
  const prefetched: Array<string> = [];
  let streamEnds = 0;
  const answers = [...(options.found ?? [])];
  const cachedAnswers = [...(options.cachedFound ?? [])];
  const finder = ClickFinder.ClickFinder.of({
    configured: Effect.succeed(options.found !== undefined || options.cachedTiles !== undefined),
    streams: Effect.succeed(options.found !== undefined || options.cachedTiles !== undefined),
    status: Effect.succeed({ state: "off" }),
    prefetch: (source) =>
      Effect.sync(() => void prefetched.push("data" in source ? source.data : source.frameId)),
    upload: (frame) => Effect.sync(() => void uploaded.push(frame)),
    endStream: Effect.sync(() => {
      streamEnds += 1;
    }),
    tiles: (displayId) =>
      Effect.succeed((options.cachedTiles ?? []).filter((tile) => tile.displayId === displayId)),
    locateCached: (tile, description) =>
      Effect.sync(() => {
        askedCached.push({ tileId: tile.tileId, frameId: tile.frameId, description });
        const answer = cachedAnswers.shift();
        return answer === undefined ? Option.none() : Option.some(answer);
      }),
    locate: (frame, description, onBusy, directOnly) =>
      Effect.gen(function* () {
        directOnlys.push(directOnly ?? false);
        if (options.whileFinding !== undefined) yield* options.whileFinding();
        if (options.busyWith !== undefined) yield* onBusy?.(options.busyWith) ?? Effect.void;
        asked.push({ width: frame.width, description });
        const answer = answers.shift();
        return options.found === undefined || answer === undefined
          ? yield* new ClickFinder.ClickFinderError({ reason: "No click finder." })
          : answer;
      }),
  });
  const streamedFps: Array<number> = [];
  const sent: Array<ReadonlyArray<DesktopControl.HelperStep>> = [];
  const interrupted: Array<{ threadId: string; reason: string }> = [];
  const shell = { run: RunId.make("run-1"), running: true, waits: false };
  /** The pill as the helper sees it: its newest request, and whether the agent has yet to read it. */
  const pill = { newest: 0, unread: false };
  const sentTo: Array<{
    threadId: string;
    text: string;
    revises?: boolean;
    utterance?: UtteranceRevision;
    sessionNote?: string;
  }> = [];
  const mic = { on: false };
  const voices: Array<{ careful: boolean; realtime: boolean }> = [];
  const providers: Array<string> = [];
  const liveSessions: Array<string> = [];
  const liveRefusals: Array<string> = [];
  const liveResults: Array<{ callId: string; summary: string }> = [];
  const liveUsage: Array<string> = [];
  const cursors: Array<{ style: string; color: string }> = [];
  const acks: Array<{ id: string; rev: number; outcome: DesktopControl.UtteranceAckOutcome }> = [];
  const nudged: Array<string> = [];
  const pinged: Array<{ threadId: string; text: string }> = [];
  const readers: Array<{ id: string; title: string; text: string }> = [];
  const call = (name: string) =>
    options.calls === undefined ? Effect.void : Queue.offer(options.calls, name);
  const launched: Array<{
    text: string;
    like: string | undefined;
    utterance?: UtteranceRevision;
  }> = [];
  const saved = options.saved ?? { threadId: undefined };
  const statuses: Array<{ working: boolean; text: string }> = [];
  const notices: Array<string> = [];
  const replies: Array<string> = [];
  const answered: Array<string> = [];
  const spoken: Array<string> = [];
  const told: Array<{ text: string; aloud: boolean }> = [];
  const played: Array<{ samples: number; first: boolean }> = [];
  /** The thread's context epoch, which a compaction or a new provider session changes. */
  const context = { epoch: "provider-thread:0" };
  const helper = DesktopControl.MacHelper.of({
    info: Effect.succeed(options.info ?? info),
    capture: (_display, _size, captureOptions) =>
      Effect.sync(() => {
        captures.push(captureOptions);
        return {
          data: options.frames?.[captures.length - 1] ?? `frame${captures.length}`,
          ...(options.capturedAt === undefined ? {} : { capturedAt: options.capturedAt }),
        };
      }),
    stop: Effect.void,
    extended: () => Effect.succeed({ result: options.read ?? {} }),
    stops: options.stops === undefined ? Stream.never : Stream.fromQueue(options.stops),
    prompts: options.prompts === undefined ? Stream.never : Stream.fromQueue(options.prompts),
    exits: options.exits === undefined ? Stream.never : Stream.fromQueue(options.exits),
    ...(options.lost === undefined ? {} : { lost: Stream.fromQueue(options.lost) }),
    openLauncher: Effect.void,
    frames:
      options.streamEvents === undefined ? Stream.never : Stream.fromQueue(options.streamEvents),
    stream: (fps) => Effect.sync(() => void streamedFps.push(fps)),
    status: (working, text) =>
      Effect.sync(() => void statuses.push({ working, text })).pipe(Effect.andThen(call("status"))),
    notice: (text) => Effect.sync(() => void notices.push(text)),
    reply: (text) => Effect.sync(() => void replies.push(text)),
    answer: (text) => Effect.sync(() => void answered.push(text)),
    speak: (text) => Effect.sync(() => void spoken.push(text)).pipe(Effect.andThen(call("speak"))),
    ...(options.repliesOver === undefined
      ? {}
      : {
          replies: {
            end: (turn, cut) => (cut ? call(`cut ${turn}`) : Effect.void),
            over: Stream.fromQueue(options.repliesOver),
          },
        }),
    play: (pcm, _rate, first) =>
      Effect.sync(() => void played.push({ samples: pcm.length, first })),
    reader: (input) =>
      Effect.sync(() => void readers.push(input)).pipe(Effect.andThen(call("reader"))),
    voice: (careful, realtime, provider) =>
      Effect.sync(() => {
        voices.push({ careful, realtime });
        providers.push(provider);
      }),
    live: options.live === undefined ? Stream.never : Stream.fromQueue(options.live),
    liveSession: (grant) =>
      Effect.sync(() => void liveSessions.push(grant.sessionId)).pipe(
        Effect.andThen(call("live-session")),
      ),
    liveUnavailable: (message) =>
      Effect.sync(() => void liveRefusals.push(message)).pipe(
        Effect.andThen(call("live-unavailable")),
      ),
    liveResult: (callId, summary) =>
      Effect.sync(() => void liveResults.push({ callId, summary })).pipe(
        Effect.andThen(call("live-result")),
      ),
    listening: (on, sleeping) =>
      Effect.sync(() => {
        if (on && options.pillShows === false) return undefined;
        if (on && sleeping === true && options.keyHeld === true) return (mic.on = false);
        return (mic.on = on);
      }),
    ...(options.sessionCards === undefined
      ? {}
      : {
          cards: {
            show: ({ text }) => Queue.offer(options.sessionCards!, text).pipe(Effect.asVoid),
            clear: () => Effect.void,
            events: Stream.never,
          },
        }),
    cursor: (style, color) => Effect.sync(() => void cursors.push({ style, color })),
    ack: (id, rev, outcome) => Effect.sync(() => void acks.push({ id, rev, outcome })),
    act: (steps, generation) =>
      Effect.gen(function* () {
        if (options.whileActing !== undefined) yield* options.whileActing();
        // As StopSignal.begin does: a batch from before the newest request posts nothing.
        if (generation < pill.newest) return { results: [], stopped: "steer" as const };
        sent.push(steps);
        return options.act ?? { results: steps.map(() => ({ status: "done" as const })) };
      }),
  });
  const delivery = Effect.map(Clock.currentTimeMillis, (dispatchedAt) => ({
    messageId: MessageId.make(`message-${sentTo.length + launched.length}`),
    dispatchedAt,
  }));
  const turns = DesktopControl.Turns.of({
    current: () => Effect.sync(() => ({ ...shell })),
    requestedAt: () => Effect.sync(() => options.requested?.at),
    interrupt: (threadId, reason) =>
      Effect.sync(() => void interrupted.push({ threadId, reason })).pipe(
        Effect.andThen(call("interrupt")),
        Effect.andThen(options.interrupting ?? Effect.void),
      ),
    nudge: (threadId) => Effect.sync(() => void nudged.push(threadId)),
    ping: (threadId, text) =>
      Effect.sync(() => void pinged.push({ threadId, text })).pipe(Effect.andThen(call("ping"))),
    pings: options.pings === undefined ? Stream.never : Stream.fromQueue(options.pings),
    linkedPullRequests: () => Effect.succeed(options.linked ?? []),
    send: (threadId, text, revises, utterance, sessionNote) =>
      Effect.gen(function* () {
        sentTo.push({
          threadId,
          text,
          ...(revises ? { revises } : {}),
          ...(utterance === undefined ? {} : { utterance }),
          ...(sessionNote === undefined ? {} : { sessionNote }),
        });
        return yield* delivery;
      }),
    titleOf: (threadId) => Effect.succeed(threadId === "thread-gone" ? null : `Title ${threadId}`),
    savedSession: Effect.sync(() => saved.threadId),
    saveSession: (threadId) => Effect.sync(() => void (saved.threadId = threadId)),
    unread: (_threadId, messageId) =>
      Effect.sync(() => pill.unread && messageId === `message-${sentTo.length + launched.length}`),
    canSteer: () => Effect.succeed(options.canSteer ?? true),
    contextEpoch: () => Effect.sync(() => context.epoch),
    launch: (text, like, utterance) =>
      Effect.gen(function* () {
        launched.push({ text, like, ...(utterance === undefined ? {} : { utterance }) });
        return { threadId: ThreadId.make("thread-new"), ...(yield* delivery) };
      }),
    runs:
      options.runs === undefined
        ? Stream.never
        : Stream.fromQueue(options.runs).pipe(
            Stream.map((event) => ({ ...event, runId: shell.run })),
          ),
    answers:
      options.answers === undefined
        ? Stream.never
        : Stream.fromQueue(options.answers).pipe(
            Stream.map((event) => ({ ...event, runId: shell.run })),
          ),
  });
  const finderLayer = options.realFinder
    ? ClickFinder.layer
    : Layer.succeed(ClickFinder.ClickFinder, finder);
  const voiceClient = TruSphereVoiceClient.TruSphereVoiceClient.of({
    getAvailability: () => Effect.succeed({ allowed: options.liveAllowed === true, providers: [] }),
    createSession: ({ provider }) =>
      options.liveAllowed === true
        ? Effect.succeed({
            sessionId: `voice-${liveSessions.length + 1}`,
            provider,
            model: "gemini-live-1",
            authMode: "relay" as const,
            endpoint: "wss://trusphere.example/relay",
            token: "one-time",
            expiresAt: "2026-12-28T23:30:00Z",
            newSessionExpiresAt: "2026-12-28T23:16:00Z",
            maxDurationSeconds: null,
            setup: {},
            privacyNotice: "",
          })
        : Effect.fail(
            new TruSphereVoiceClient.TruSphereVoiceError({
              code: "VOICE_NOT_ALLOWED",
              message: "Live voice is not enabled for your account",
            }),
          ),
    reportUsage: (sessionId) =>
      Effect.sync(() => {
        liveUsage.push(sessionId);
        return Option.none();
      }),
  });
  const layer = Layer.effect(DesktopControl.DesktopControl, DesktopControl.make()).pipe(
    Layer.provide(
      options.liveAllowed === undefined
        ? Layer.empty
        : Layer.succeed(TruSphereVoiceClient.TruSphereVoiceClient, voiceClient),
    ),
    Layer.provide(
      options.sessionCards === undefined
        ? Layer.empty
        : Layer.succeed(TandemSession.TandemSession, {
            ...idleSession,
            on: Effect.succeed(options.liveSession ?? true),
            stop: options.sessionStop ?? Effect.void,
            told: (text, aloud) => Effect.sync(() => void told.push({ text, aloud })),
            ...options.session,
          }),
    ),
    Layer.provide(Layer.succeed(DesktopControl.MacHelper, helper)),
    Layer.provide(Layer.succeed(HostProcess.Platform, options.platform ?? "darwin")),
    Layer.provide(Layer.succeed(DesktopControl.Turns, turns)),
    Layer.provideMerge(finderLayer),
    Layer.provideMerge(TandemTaskLedger.layer),
    Layer.provide(
      TandemVoice.layerTest({
        installed: options.voice?.installed ?? false,
        audio: [
          { pcm: new Int16Array(24), rate: 24_000 },
          { pcm: new Int16Array(48), rate: 24_000 },
        ],
        platform: options.platform ?? "darwin",
      }),
    ),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        enableDesktopControl: options.enabled ?? true,
        tandemLiveSession: options.liveSession ?? false,
        desktopControlCarefulVoice: options.carefulVoice ?? false,
        desktopControlRealtimeVoice: options.realtimeVoice ?? false,
        tandemTaskLedgerEnabled: options.ledger ?? false,
        tandemVoiceReplies: options.voice?.replies ?? false,
        tandemVoiceEngine: options.voice?.engine ?? "apple",
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-control-test-" })),
    Layer.provide(NodeServices.layer),
  );
  return {
    sent,
    interrupted,
    shell,
    pill,
    captures,
    asked,
    directOnlys,
    askedCached,
    uploaded,
    prefetched,
    streamEnds: () => streamEnds,
    streamedFps,
    sentTo,
    launched,
    statuses,
    notices,
    replies,
    answered,
    spoken,
    told,
    played,
    context,
    mic,
    voices,
    providers,
    liveSessions,
    liveRefusals,
    liveResults,
    liveUsage,
    cursors,
    acks,
    nudged,
    pinged,
    readers,
    layer,
  };
};

const idleSession = TandemSession.TandemSession.of({
  on: Effect.succeed(true),
  hear: () => Effect.succeed(true),
  opened: Effect.void,
  screen: () => Effect.void,
  reported: () => Effect.void,
  told: () => Effect.void,
  taskNews: () => Effect.void,
  noted: () => Effect.void,
  pop: () => Effect.void,
  listens: () => Effect.void,
  workingThreads: Effect.succeed([]),
  promote: () => Effect.succeed(false),
  stop: Effect.void,
  board: Effect.succeed(emptyState("fallback").board),
  boards: Stream.never,
  outputs: Stream.never,
});

const layerScriptedHelper = (path: string) =>
  DesktopControl.layerMacHelper.pipe(
    Layer.provide(Layer.succeed(HostProcess.Environment, { T3CODE_DESKTOP_CONTROL_HELPER: path })),
    Layer.provide(
      SpeechService.layer.pipe(
        Layer.provide(SpeechCleanupTagger.layer),
        Layer.provideMerge(SpeechModelStore.layer),
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(NodeCrypto.layerSecureRandom),
      ),
    ),
    Layer.provide(ServerSettingsService.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-desktop-control-test-" })),
  );

describe("DesktopControl", () => {
  it("tells a research request from a quick one", () => {
    for (const text of [
      "Explain this error",
      "Summarize the thread",
      "why is the build red",
      "How does the relay work?",
      "list all open tickets",
      "Break down these costs",
      `I was looking at the dashboard and ${"the numbers ".repeat(10)}look off, is that right?`,
    ]) {
      expect(classifyPillRequest(text), text).toBe("research");
    }
    for (const text of [
      "Open Slack",
      "what time is it?",
      "click the preview button",
      `Type this into the box: ${"hello there ".repeat(14)}`,
    ]) {
      expect(classifyPillRequest(text), text).toBe("quick");
    }
  });

  it.effect("tells the helper the cursor style and colour, and again when they change", () => {
    const { cursors, layer } = setup({});
    return Effect.gen(function* () {
      yield* DesktopControl.DesktopControl;
      yield* Effect.yieldNow;
      expect(cursors).toEqual([{ style: "named", color: "#6366f1" }]);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({
        tandemCursorStyle: "reticle",
        tandemCursorColor: "#f43f5e",
      });
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(cursors.at(-1)).toEqual({ style: "reticle", color: "#f43f5e" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells the helper whether to wait for finished sentences", () => {
    const { voices, layer } = setup({ carefulVoice: true });
    return Effect.gen(function* () {
      yield* DesktopControl.DesktopControl;
      yield* Effect.yieldNow;
      expect(voices).toEqual([{ careful: true, realtime: false }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("tells the helper when real-time voice is on", () => {
    const { voices, layer } = setup({ realtimeVoice: true });
    return Effect.gen(function* () {
      yield* DesktopControl.DesktopControl;
      yield* Effect.yieldNow;
      expect(voices).toEqual([{ careful: false, realtime: true }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("answers a live voice call once, from the reply in words or from the run's end", () =>
    Effect.gen(function* () {
      const live = yield* Queue.unbounded<LiveVoiceEvent>();
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const calls = yield* Queue.unbounded<string>();
      const pill = setup({ live, liveAllowed: true, prompts, runs, calls });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const caller = { threadId: ThreadId.make("thread-new") };
        yield* Queue.offer(live, { kind: "start" });
        yield* called(calls, "live-session");

        const ask = (liveCallId: string, generation: number, text: string) =>
          Queue.offer(prompts, { kind: "prompt", text, generation, liveCallId });
        yield* ask("call-1", 1, "Merge it");
        yield* called(calls, "status");
        yield* desktop.speakReply({ text: "Merged." }, caller);
        // The call is answered, so a second reply is spoken on its own.
        yield* desktop.speakReply({ text: "CI is green." }, caller);
        expect(pill.liveResults).toEqual([{ callId: "call-1", summary: "Merged." }]);
        expect(pill.spoken).toEqual(["CI is green."]);

        yield* Queue.clear(calls);
        yield* ask("call-2", 2, "Open Notes");
        yield* called(calls, "status");
        pill.shell.running = false;
        yield* Queue.offer(runs, { ...caller, status: "completed" });
        yield* called(calls, "live-result");
        expect(pill.liveResults.at(-1)).toEqual({ callId: "call-2", summary: "Done." });
      }).pipe(Effect.provide(pill.layer));
    }),
  );

  it.effect("has the pill listen on the Mac when TruSphere refuses a live voice session", () =>
    Effect.gen(function* () {
      const live = yield* Queue.unbounded<LiveVoiceEvent>();
      const calls = yield* Queue.unbounded<string>();
      const pill = setup({ live, liveAllowed: false, calls });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(live, { kind: "start" });
        yield* called(calls, "live-unavailable");
        expect(pill.liveSessions).toEqual([]);
        expect(pill.liveRefusals).toEqual(["Using this Mac's voice"]);
      }).pipe(Effect.provide(pill.layer));
    }),
  );

  it.effect("dedupes real-time utterances and ends them without a word in the pill", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const answers = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly text: string;
      }>();
      const { acks, answered, statuses, launched, sentTo, layer } = setup({
        prompts,
        runs,
        answers,
        realtimeVoice: true,
      });
      const session = ThreadId.make("thread-new");
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        // Draft 1 launches the thread; duplicate rev 1 is acked as duplicate and not re-sent.
        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-1",
          rev: 1,
          final: false,
          continuation: false,
          generation: 1,
          text: "Open the helpdesk chat",
        });
        yield* Effect.yieldNow;
        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-1",
          rev: 1,
          final: false,
          continuation: false,
          generation: 1,
          text: "Open the helpdesk chat",
        });
        yield* Effect.yieldNow;
        expect(launched).toHaveLength(1);
        expect(launched[0]?.utterance).toEqual({ id: "u-1", rev: 1, final: false });
        expect(acks).toEqual([
          { id: "u-1", rev: 1, outcome: "dispatched" },
          { id: "u-1", rev: 1, outcome: "duplicate" },
        ]);

        // Chat text never reaches the pill, on a draft or a finished request.
        yield* Queue.offer(answers, {
          threadId: session,
          text: "I am opening the helpdesk chat right now for you",
        });
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* TestClock.adjust("500 millis");
        expect(answered).toEqual([]);

        // The final arrives even with identical text.
        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-1",
          rev: 2,
          final: true,
          continuation: true,
          generation: 1,
          text: "Open the helpdesk chat",
        });
        yield* Effect.yieldNow;
        expect(sentTo).toEqual([
          {
            threadId: "thread-new",
            text: "Open the helpdesk chat",
            utterance: { id: "u-1", rev: 2, final: true },
          },
        ]);
        yield* Queue.offer(answers, {
          threadId: session,
          text: "One two three four five six seven eight nine ten words",
        });
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* TestClock.adjust("500 millis");
        expect(answered).toEqual([]);
        expect(statuses.at(-1)).toEqual({ working: false, text: "" });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("takes the Mac's versions of an utterance from a call that ended", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { acks, launched, sentTo, layer } = setup({ prompts, realtimeVoice: true });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        const says = (rev: number, text: string, byCall = false) =>
          Queue.offer(prompts, {
            kind: "utterance",
            id: "c1:1",
            rev,
            final: true,
            continuation: false,
            generation: 1,
            text,
            ...(byCall ? { call: { callId: "c1", rev, settled: 3, audioMs: 1400 } } : {}),
          }).pipe(Effect.andThen(Effect.yieldNow));
        yield* says(14, "send Kim the notes", true);
        yield* says(1, "send Kim the notes no don't");
        yield* says(14, "send Kim the notes", true);
        expect(launched.map(({ utterance }) => utterance)).toEqual([
          { id: "c1:1", rev: 14, final: true, byCall: true },
        ]);
        expect(sentTo.map(({ text }) => text)).toEqual(["send Kim the notes no don't"]);
        expect(acks.map(({ rev, outcome }) => [rev, outcome])).toEqual([
          [14, "dispatched"],
          [1, "dispatched"],
          [14, "duplicate"],
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("drops real-time drafts for non-steerable providers and delivers the final", () =>
    Effect.gen(function* () {
      const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { acks, sentTo, layer } = setup({
        saved: { threadId: thread.threadId },
        prompts,
        realtimeVoice: true,
        canSteer: false,
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        // Establish an active owner thread first.
        yield* desktop.observe({}, thread);
        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-2",
          rev: 1,
          final: false,
          continuation: false,
          generation: 1,
          text: "Open the helpdesk chat",
        });
        yield* Effect.yieldNow;
        expect(sentTo).toHaveLength(0);
        expect(acks).toEqual([{ id: "u-2", rev: 1, outcome: "dropped" }]);

        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-2",
          rev: 2,
          final: true,
          continuation: true,
          generation: 1,
          text: "Open the helpdesk chat and reply.",
        });
        yield* Effect.yieldNow;
        expect(sentTo).toHaveLength(1);
        expect(sentTo[0]?.utterance).toEqual({ id: "u-2", rev: 2, final: true });
        expect(acks.at(-1)).toEqual({ id: "u-2", rev: 2, outcome: "dispatched" });
        expect(
          events.map(({ event, properties }) => [
            event,
            properties["outcome"],
            properties["final"],
          ]),
        ).toEqual([
          ["tandem.request.delivered", "dropped", false],
          ["tandem.request.delivered", "dispatched", true],
        ]);
      }).pipe(Effect.provide(layer.pipe(Layer.provide(TandemTelemetry.layerTest(events)))));
    }),
  );

  it.effect("an agent waiting for the rest of a request shows nothing under the pill", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const answers = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly text: string;
      }>();
      const { statuses, replies, layer } = setup({ prompts, runs, answers, carefulVoice: true });
      const session = ThreadId.make("thread-new");
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the local" });
        yield* Effect.yieldNow;
        yield* Queue.offer(answers, { threadId: session, text: "…" });
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* TestClock.adjust("200 millis");
        expect(replies).toEqual([]);
        expect(statuses.at(-1)).toEqual({ working: false, text: "" });

        // The rest arrives; a finished turn ends without a word.
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          text: "model on the Mac mini link.",
        });
        yield* Effect.yieldNow;
        yield* Queue.offer(answers, { threadId: session, text: "Done." });
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* TestClock.adjust("200 millis");
        expect(statuses.at(-1)).toEqual({ working: false, text: "" });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "an agent still waiting after a few quiet seconds is asked to clarify, unless the user talks",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
        const runs = yield* Queue.unbounded<{
          readonly threadId: ThreadId;
          readonly status: OrchestrationV2RunStatus;
        }>();
        const answers = yield* Queue.unbounded<{
          readonly threadId: ThreadId;
          readonly text: string;
        }>();
        const { nudged, layer } = setup({ prompts, runs, answers, carefulVoice: true });
        const session = ThreadId.make("thread-new");
        const waited = Effect.gen(function* () {
          yield* Queue.offer(answers, { threadId: session, text: "…" });
          yield* Effect.yieldNow;
          yield* Queue.offer(runs, { threadId: session, status: "completed" });
          yield* Effect.yieldNow;
        });
        yield* Effect.gen(function* () {
          yield* DesktopControl.DesktopControl;
          yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the" });
          yield* Effect.yieldNow;
          yield* waited;

          // Still talking: each sound from the pill puts the question off.
          yield* TestClock.adjust("3 seconds");
          yield* Queue.offer(prompts, { kind: "heard" });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("3 seconds");
          expect(nudged).toEqual([]);

          yield* TestClock.adjust("1 second");
          expect(nudged).toEqual(["thread-new"]);

          // The rest of the request arriving in time means no question at all.
          yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "the rollout" });
          yield* Effect.yieldNow;
          yield* waited;
          yield* TestClock.adjust("2 seconds");
          yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "thread." });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("10 seconds");
          expect(nudged).toEqual(["thread-new"]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect.each([
    { reply: "…", title: "an agent that still waits after the question is asked only once" },
    { reply: undefined, title: "a silent turn ends the wait for the rest and is never nudged" },
  ])("$title", ({ reply }) =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const answers = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly text: string;
      }>();
      const { nudged, shell, statuses, layer } = setup({
        prompts,
        runs,
        answers,
        carefulVoice: true,
      });
      const session = ThreadId.make("thread-new");
      const turn = Effect.fnUntraced(function* (run: string, text: string | undefined) {
        shell.run = RunId.make(run);
        // A reply streams in from nothing.
        if (text !== undefined) {
          yield* Queue.offerAll(answers, [
            { threadId: session, text: "" },
            { threadId: session, text },
          ]);
        }
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* TestClock.adjust("10 seconds");
      });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the" });
        yield* Effect.yieldNow;
        yield* turn("run-1", "…");
        expect(nudged).toEqual(["thread-new"]);

        yield* turn("run-2", reply);
        yield* Queue.offer(prompts, { kind: "heard" });
        yield* TestClock.adjust("10 seconds");
        expect(nudged).toHaveLength(1);
        expect(statuses.at(-1)).toEqual({ working: false, text: "" });

        // The user saying more starts over, so a new wait gets its own question.
        yield* Queue.offer(prompts, { kind: "prompt", generation: 2, text: "the other" });
        yield* Effect.yieldNow;
        yield* turn("run-3", "…");
        expect(nudged).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("actions chosen before a new pill request stop until the agent has read it", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { sent, pill, layer } = setup({ prompts });
      const session = { threadId: ThreadId.make("thread-new") };
      // The helper counts a request at once; the server hears of it a moment later.
      const ask = Effect.fnUntraced(function* (generation: number, text: string) {
        yield* Queue.offer(prompts, { kind: "prompt", generation, text });
        yield* Effect.yieldNow;
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const click = (caller: DesktopControl.Caller) =>
          desktop.act({ commands: "click 1 1" }, caller);
        pill.newest = 1;
        yield* ask(1, "open Slack");
        expect((yield* click(session)).stopped).toBeUndefined();
        expect(sent).toHaveLength(1);

        // Seen by the helper, not yet sent on to the thread.
        pill.newest = 2;
        const early = yield* click(session);
        expect(early.stopped).toContain("new request from the Tandem pill");
        expect(early.results).toEqual([{ line: "click 1 1", status: "skipped" }]);

        // In the thread, but the agent chose this batch before reading it.
        pill.unread = true;
        yield* ask(2, "no, open Mail");
        expect((yield* click(session)).stopped).toContain("new request from the Tandem pill");
        expect(sent).toHaveLength(1);
        // A thread the request did not go to carries on.
        expect((yield* click(thread)).stopped).toBeUndefined();

        pill.unread = false;
        expect((yield* click(session)).stopped).toBeUndefined();
        expect(sent).toHaveLength(3);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("resets request generations when the helper restarts", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const exits = yield* Queue.unbounded<void>();
      const { sent, pill, layer } = setup({ prompts, exits });
      const session = { threadId: ThreadId.make("thread-new") };
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const click = () => desktop.act({ commands: "click 1 1" }, session);
        pill.newest = 5;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 5, text: "open Slack" });
        yield* Effect.yieldNow;
        expect((yield* click()).stopped).toBeUndefined();
        expect(sent).toHaveLength(1);

        // Helper restarts with generation counter back at 0, then takes a new request (#1).
        pill.newest = 0;
        yield* Queue.offer(exits, undefined);
        yield* Effect.yieldNow;
        pill.newest = 1;
        // Seen by the new helper, not yet routed on the server: old generation 5 must NOT bypass it.
        expect((yield* click()).stopped).toContain("new request from the Tandem pill");
        expect(sent).toHaveLength(1);

        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "open Mail" });
        yield* Effect.yieldNow;
        expect((yield* click()).stopped).toBeUndefined();
        expect(sent).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tells a helper that took the place of a stuck one about the live session", () =>
    Effect.gen(function* () {
      for (const liveSession of [true, false]) {
        const lost = yield* Queue.unbounded<void>();
        const { voices, layer } = setup({
          lost,
          liveSession,
          sessionCards: yield* Queue.unbounded<string>(),
        });
        yield* Effect.gen(function* () {
          yield* DesktopControl.DesktopControl;
          yield* Effect.yieldNow;
          const before = voices.length;
          yield* Queue.offer(lost, undefined);
          yield* TestClock.adjust("2 seconds");
          expect(voices.length - before).toBe(liveSession ? 1 : 0);
        }).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("sends a request the pill resent whole as a revision of the session's last one", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { sentTo, launched, layer } = setup({ prompts });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the local" });
        yield* Effect.yieldNow;
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          text: "Open the local model on Mac May's link.",
          revises: true,
        });
        yield* Effect.yieldNow;
        expect(launched).toEqual([{ text: "Open the local", like: undefined }]);
        expect(sentTo).toEqual([
          {
            threadId: "thread-new",
            text: "Open the local model on Mac May's link.",
            revises: true,
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("logs one line of times per pill request, without what was said", () =>
    Effect.gen(function* () {
      const logged: Array<Record<string, unknown>> = [];
      const logger = Logger.make(({ message, fiber }) => {
        if (String(message) === "tandem.voice") {
          logged.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
        }
      });
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { layer } = setup({
        prompts,
        capturedAt: 103.5,
        act: { results: [{ status: "done" }], postedAt: 105 },
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        // Sent at 102.5 on the helper's clock, read at 500 ms on the server's, dispatched at 1000.
        yield* TestClock.adjust("1 second");
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          text: "open my calendar",
          timing: { voiceStart: 100, voiceEnd: 102, sentAt: 102.5, receivedAt: 500 },
        });
        yield* Effect.yieldNow;
        const pill = { threadId: ThreadId.make("thread-new") };
        yield* desktop.observe({}, pill);
        yield* desktop.act({ commands: "click 1 1" }, pill);
        yield* Queue.offer(prompts, { kind: "closed" });
        yield* TestClock.adjust("1 minute");
        expect(logged).toEqual([
          {
            messageId: "message-1",
            threadId: "thread-new",
            revises: false,
            serverReceivedAt: 0.5,
            voiceStart: 100,
            voiceEnd: 102,
            sentAt: 102.5,
            dispatchedAt: 103,
            firstPostedAt: 105,
            frameAgeSeconds: 1.5,
          },
        ]);
      }).pipe(
        // Under the service, so the fibers it forks log here too.
        Effect.provide(
          layer.pipe(Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false }))),
        ),
      );
    }),
  );

  it.effect(
    "omits frameAgeSeconds for non-pointer actions and flushes when the run completes",
    () =>
      Effect.gen(function* () {
        const logged: Array<Record<string, unknown>> = [];
        const logger = Logger.make(({ message, fiber }) => {
          if (String(message) === "tandem.voice") {
            logged.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
          }
        });
        const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
        const runs = yield* Queue.unbounded<{
          readonly threadId: ThreadId;
          readonly status: OrchestrationV2RunStatus;
        }>();
        const { layer } = setup({
          prompts,
          runs,
          capturedAt: 50,
          act: { results: [{ status: "done" }], postedAt: 105 },
        });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          const pill = { threadId: ThreadId.make("thread-new") };
          yield* Queue.offer(prompts, {
            kind: "prompt",
            generation: 1,
            text: "open Mail",
            timing: { voiceStart: 100, voiceEnd: 102, sentAt: 102.5, receivedAt: 0 },
          });
          yield* Effect.yieldNow;
          // Stale frame from an earlier look must not be blamed on `open "Mail"`.
          yield* desktop.observe({}, pill);
          yield* desktop.act({ commands: 'open "Mail"' }, pill);
          yield* Queue.offer(runs, { threadId: pill.threadId, status: "completed" });
          yield* Effect.yieldNow;
          expect(logged).toHaveLength(1);
          expect(logged[0]?.firstPostedAt).toBe(105);
          expect(logged[0]?.frameAgeSeconds).toBeUndefined();
        }).pipe(
          Effect.provide(
            layer.pipe(Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false }))),
          ),
        );
      }),
  );

  it.effect("maps screenshot pixels to the display's global points and reports every line", () => {
    const { sent, layer } = setup({
      act: {
        results: [{ status: "done" }, { status: "failed", detail: "no-such-app" }],
      },
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const observed = yield* desktop.observe({ display: 1 }, thread);
      // 3440 points wide is scaled to 1568 pixels.
      expect(observed.screenshot).toMatchObject({ width: 1568, height: 656 });
      expect(observed.pointer).toEqual({ x: 784, y: 328 });
      expect(observed.ink).toEqual([
        { id: "#4", shape: "circle", display: 1, points: [{ x: 784, y: 328 }], radius: 20 },
      ]);
      expect(observed.displays.map((d) => [d.width, d.height])).toEqual([
        [1568, 1014],
        [1568, 656],
      ]);

      const result = yield* desktop.act(
        { display: 1, commands: 'click 0 0\nopen "Nope"\ncircle 784 328 20 teal' },
        thread,
      );
      const [click, , circle] = sent[0]!;
      expect(click!.kind === "click" && click!.at?.x).toBeCloseTo(-3440 + 0.5 / (1568 / 3440));
      expect(circle).toMatchObject({
        kind: "ink",
        shape: "circle",
        radius: 20 / (1568 / 3440),
        color: "#30b0c7",
      });
      expect(result.results.map((r) => r.status)).toEqual(["done", "failed", "skipped"]);
      expect(result.results[1]!.detail).toContain("No app by that name");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "skips zoom pass on 3440x1440 first click, zooms 800x600 on an unchanged retry, and zooms 800x600 above 2.5x shrink",
    () => {
      const { sent, captures, asked, layer } = setup({
        frames: ["same-frame", "same-frame", "zoomed-frame"],
        found: [
          { x: 500, y: 500 },
          { x: 500, y: 500 },
          { x: 250, y: 100 },
        ],
      });
      return Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const first = yield* desktop.act(
          { display: 1, commands: 'press cmd+n\nclick "the Send button"\ntype "hi"' },
          thread,
        );
        // The press runs alone, then one frame is taken, then click and typing run together.
        expect(sent.map((steps) => steps.map((step) => step.kind))).toEqual([
          ["press"],
          ["click", "type"],
        ]);
        // 3440 / 1568 = 2.19 < 2.5, so the first pass skips zoom.
        expect(asked.map((question) => question.width)).toEqual([1568]);
        expect(captures).toHaveLength(1);
        const firstClick = sent[1]![0]!;
        expect(firstClick.kind === "click" && firstClick.at).toEqual({ x: -1720, y: 313 });
        expect(first.results.map((line) => line.status)).toEqual(["done", "done", "done"]);
        expect(first.results[1]!.found).toEqual({ x: 784, y: 328 });

        // Retrying the same target when the screen did not change runs an 800x600 zoom pass.
        const retry = yield* desktop.act(
          { display: 1, commands: 'click "the Send button"' },
          thread,
        );
        expect(asked.map((question) => question.width)).toEqual([1568, 1568, 800]);
        expect(captures[2]).toEqual({ rect: { x: 1320, y: 420, width: 800, height: 600 } });
        const retryClick = sent[2]![0]!;
        expect(retryClick.kind === "click" && retryClick.at).toEqual({ x: -1920, y: 73 });
        expect(retry.results[0]!.status).toBe("done");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("has the pill say when other people's clicks hold one up, until it is found", () => {
    const { notices, layer } = setup({ found: [{ x: 500, y: 500 }], busyWith: 3 });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      yield* desktop.act({ display: 1, commands: 'click "the Send button"' }, thread);
      expect(notices).toEqual(["3 people clicking, slower than usual", ""]);
    }).pipe(Effect.provide(layer));
  });

  const other = { threadId: ThreadId.make("thread-b") };
  const acting = (times: number, found: ReadonlyArray<{ x: number; y: number }>) => {
    let left = times;
    let desktop: DesktopControl.DesktopControl["Service"] | undefined;
    const made = setup({
      found,
      whileFinding: () =>
        Effect.gen(function* () {
          if (left-- <= 0 || desktop === undefined) return;
          yield* TestClock.adjust("2 seconds");
          yield* desktop.act({ commands: "press cmd+n" }, other).pipe(Effect.orDie);
          yield* TestClock.adjust("1 second");
        }),
    });
    const click = Effect.gen(function* () {
      desktop = yield* DesktopControl.DesktopControl;
      return yield* desktop.act({ display: 1, commands: 'click "Send"' }, thread);
    }).pipe(Effect.provide(made.layer));
    return { ...made, click };
  };

  it.effect("looks again when something acted on the screen before the answer came", () => {
    const { sent, asked, click } = acting(1, [
      { x: 100, y: 100 },
      { x: 500, y: 500 },
      { x: 500, y: 500 },
    ]);
    return Effect.gen(function* () {
      const result = yield* click;
      expect(result.results[0]!.status).toBe("done");
      expect(asked.length).toBeGreaterThan(1);
      const step = sent.at(-1)![0]!;
      // The first answer, from before the other agent acted, would be far left of the middle.
      expect(step.kind === "click" && step.at!.x).toBeGreaterThan(-2000);
    });
  });

  it.effect("fails the click when the screen keeps being acted on", () => {
    const { sent, click } = acting(
      9,
      Array.from({ length: 9 }, () => ({ x: 500, y: 500 })),
    );
    return Effect.gen(function* () {
      const result = yield* click;
      expect(result.results[0]).toMatchObject({ status: "failed" });
      expect(result.results[0]!.detail).toContain("screen changed");
      expect(sent.flat().some((step) => step.kind === "click")).toBe(false);
    });
  });

  it.effect("does not click when the user stopped Tandem while the finder was looking", () =>
    Effect.gen(function* () {
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      const { sent, layer } = setup({
        stops,
        found: [{ x: 500, y: 500 }],
        whileFinding: () =>
          Queue.offer(stops, "escape").pipe(
            Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))),
          ),
      });
      const error = yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* Effect.yieldNow;
        return yield* Effect.flip(desktop.act({ display: 1, commands: 'click "Send"' }, thread));
      }).pipe(Effect.provide(layer));
      expect(error.message).toContain("stopped Tandem");
      expect(sent).toEqual([]);
    }),
  );

  it.effect("does not click on an answer that came while another agent's batch was running", () =>
    Effect.gen(function* () {
      const began = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let looks = 0;
      let desktop: DesktopControl.DesktopControl["Service"] | undefined;
      const { sent, layer } = setup({
        found: Array.from({ length: 4 }, () => ({ x: 500, y: 500 })),
        whileActing: () =>
          Deferred.succeed(began, undefined).pipe(Effect.andThen(Deferred.await(release))),
        whileFinding: () =>
          Effect.gen(function* () {
            yield* TestClock.adjust("1 second");
            if (looks++ > 0 || desktop === undefined) return;
            yield* Effect.forkDetach(desktop.act({ commands: "press cmd+n" }, other));
            yield* Deferred.await(began);
          }),
      });
      const result = yield* Effect.gen(function* () {
        desktop = yield* DesktopControl.DesktopControl;
        const click = yield* desktop
          .act({ display: 1, commands: 'click "Send"' }, thread)
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow.pipe(Effect.repeat({ times: 200 }));
        yield* Deferred.succeed(release, undefined);
        return yield* Fiber.join(click);
      }).pipe(Effect.provide(layer));
      expect(result.results[0]).toMatchObject({ status: "failed" });
      expect(result.results[0]!.detail).toContain("screen changed");
      expect(sent.flat().some((step) => step.kind === "click")).toBe(false);
    }),
  );

  /** Clicks a description while the user presses Escape twice, then `after` runs. */
  const stoppedWhileFinding = (
    options: Partial<Parameters<typeof setup>[0]>,
    after: (
      made: ReturnType<typeof setup>,
      desktop: DesktopControl.DesktopControl["Service"],
    ) => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      let running: DesktopControl.DesktopControl["Service"] | undefined;
      const made: ReturnType<typeof setup> = setup({
        found: Array.from({ length: 4 }, () => ({ x: 500, y: 500 })),
        ...options,
        stops,
        whileFinding: () =>
          Queue.offer(stops, "escape").pipe(
            Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 20 }))),
            Effect.andThen(Effect.suspend(() => after(made, running!))),
          ),
      });
      const error = yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        running = desktop;
        yield* Effect.yieldNow;
        return yield* Effect.flip(desktop.act({ display: 1, commands: 'click "Send"' }, thread));
      }).pipe(Effect.provide(made.layer));
      return { ...made, error };
    });

  it.effect("sends no closer look and says nothing in the pill once the user stopped Tandem", () =>
    Effect.gen(function* () {
      const { asked, notices, error } = yield* stoppedWhileFinding({
        busyWith: 3,
        info: {
          ...info,
          displays: [
            info.displays[0]!,
            { id: 2, x: 0, y: 0, width: 5120, height: 1440, main: false },
          ],
        },
      });
      expect(error.message).toContain("stopped Tandem");
      expect(asked).toHaveLength(1);
      expect(notices).toEqual([]);
    }),
  );

  it.effect("keeps a stopped click stopped when a new run starts before its answer", () =>
    Effect.gen(function* () {
      const { sent, error } = yield* stoppedWhileFinding({}, (made, desktop) =>
        Effect.gen(function* () {
          made.shell.run = RunId.make("run-2");
          yield* desktop.act({ commands: "press cmd+n" }, thread).pipe(Effect.orDie);
        }),
      );
      expect(error.message).toContain("stopped Tandem");
      expect(sent.flat().some((step) => step.kind === "click")).toBe(false);
    }),
  );

  it.effect("asks only the user's own click finder where to move", () => {
    const { directOnlys, layer } = setup({
      found: Array.from({ length: 2 }, () => ({ x: 500, y: 500 })),
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      yield* desktop.act({ display: 1, commands: 'move "the Send button"' }, thread);
      yield* desktop.act({ display: 1, commands: 'click "the File menu"' }, thread);
      expect(directOnlys).toEqual([true, false]);
    }).pipe(Effect.provide(layer));
  });

  it.live("keeps the Mac helper when a pill notice is cut short", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const helper = `${directory}/helper`;
      // Answers in order, a notice late; `front.pid` tells whether the same process is still running.
      yield* fs.writeFileString(
        helper,
        `#!${process.execPath}
let last = Promise.resolve();
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, op } = JSON.parse(line);
  const reply = { id, ok: true, displays: [], front: { pid: process.pid, name: "x" }, pointer: { x: 0, y: 0 }, accessibility: true, screenRecording: true, ink: [] };
  if (op === "notice") console.log(JSON.stringify({ event: "opened" }));
  last = last.then(() => new Promise((done) => setTimeout(() => {
    console.log(JSON.stringify(reply));
    done();
  }, op === "notice" ? 150 : 0)));
});
`,
      );
      yield* fs.chmod(helper, 0o755);
      yield* Effect.gen(function* () {
        const mac = yield* DesktopControl.MacHelper;
        const before = yield* mac.info;
        const received = yield* mac.prompts.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const notice = yield* mac.notice("3 people clicking").pipe(Effect.forkChild);
        yield* Fiber.join(received);
        yield* Fiber.interrupt(notice);
        expect((yield* mac.info).front).toEqual(before.front);
      }).pipe(Effect.provide(layerScriptedHelper(helper)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says the helper is gone, and the call it held, when the server ends it", () =>
    Effect.gen(function* () {
      const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const helper = `${directory}/helper`;
      // An answer to a request nobody made.
      yield* fs.writeFileString(
        helper,
        `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", () => {
  console.log(JSON.stringify({ id: -1, ok: true }));
});
`,
      );
      yield* fs.chmod(helper, 0o755);
      yield* Effect.gen(function* () {
        const mac = yield* DesktopControl.MacHelper;
        const gone = yield* mac.gone!.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const lost = yield* mac.lost!.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        expect((yield* Effect.exit(mac.notice("hello")))._tag).toBe("Failure");
        yield* Fiber.join(gone);
        yield* Fiber.join(lost);
        expect(events.map(({ event, properties }) => [event, properties["how"]])).toEqual([
          ["tandem.helper.ended", "lost"],
        ]);
      }).pipe(
        Effect.provide(
          layerScriptedHelper(helper).pipe(Layer.provide(TandemTelemetry.layerTest(events))),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("a cancelled batch stops in the helper before the next one starts", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const helper = `${directory}/helper`;
      // A batch that waits runs until it is called off; everything else waits its turn behind it.
      yield* fs.writeFileString(
        helper,
        `#!${process.execPath}
const log = [];
let queued = [], running;
const answer = (body) => console.log(JSON.stringify(body));
const next = () => {
  while (running === undefined && queued.length > 0) {
    const { id, op, steps } = queued.shift();
    if (op === "act" && steps[0].kind === "wait") {
      running = id;
      log.push("wait");
      answer({ event: "opened" });
    } else {
      if (op === "act") log.push(steps[0].kind);
      answer({ id, ok: true, results: steps?.map(() => ({ status: "done", detail: log.join() })) });
    }
  }
};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op !== "cancel-act") queued.push(request);
  else if (running !== undefined) {
    log.push("cancelled");
    answer({ id: running, ok: true, results: [], stopped: "cancelled" });
    running = undefined;
  }
  next();
});
`,
      );
      yield* fs.chmod(helper, 0o755);
      yield* Effect.gen(function* () {
        const mac = yield* DesktopControl.MacHelper;
        const began = yield* mac.prompts.pipe(
          Stream.runHead,
          Effect.forkChild({ startImmediately: true }),
        );
        const batch = yield* mac
          .act([{ kind: "wait", seconds: 60 }], 0)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.join(began);
        const unsent = yield* mac
          .act([{ kind: "type", text: "unsent" }], 0)
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Fiber.interrupt(unsent);
        yield* Fiber.interrupt(batch);
        const after = yield* mac.act([{ kind: "press", keyCode: 0, flags: 0 }], 0);
        // The same helper process, or its log would start over.
        expect(after.results).toEqual([{ status: "done", detail: "wait,cancelled,press" }]);
      }).pipe(Effect.provide(layerScriptedHelper(helper)));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ends a stopped turn's batch even when its agent never cancels the call", () =>
    Effect.gen(function* () {
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const began = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const { sent, layer } = setup({
        runs,
        whileActing: () =>
          Deferred.succeed(began, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(ended, undefined)),
          ),
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const batch = yield* desktop
          .act({ commands: "click 1 1\nwait 60" }, thread)
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(began);
        yield* Queue.offer(runs, { threadId: other.threadId, status: "interrupted" });
        yield* Queue.offer(runs, { threadId: thread.threadId, status: "interrupted" });
        expect((yield* Fiber.join(batch)).message).toContain("turn was stopped");
        yield* Deferred.await(ended);
        expect(sent).toEqual([]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.live("names the utterance it acknowledges apart from the request", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const helper = `${directory}/helper`;
      yield* fs.writeFileString(
        helper,
        `#!${process.execPath}
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.op === "ack") require("node:fs").writeFileSync(${JSON.stringify(`${directory}/ack`)}, line);
  console.log(JSON.stringify({ id: request.id, ok: true }));
});
`,
      );
      yield* fs.chmod(helper, 0o755);
      yield* Effect.flatMap(DesktopControl.MacHelper, (mac) =>
        mac.ack("u-1", 2, "dispatched"),
      ).pipe(Effect.provide(layerScriptedHelper(helper)));
      expect(JSON.parse(yield* fs.readFileString(`${directory}/ack`))).toMatchObject({
        utterance: "u-1",
        rev: 2,
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("zooms to 800x600 immediately when display shrink is at least 2.5x", () => {
    const superUltrawide: DesktopControl.HelperInfo = {
      ...info,
      displays: [info.displays[0]!, { id: 2, x: 0, y: 0, width: 5120, height: 1440, main: false }],
    };
    const { sent, captures, asked, layer } = setup({
      info: superUltrawide,
      found: [
        { x: 500, y: 500 },
        { x: 250, y: 100 },
      ],
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const result = yield* desktop.act(
        { display: 1, commands: 'click "the Send button"' },
        thread,
      );
      expect(asked.map((question) => question.width)).toEqual([1568, 800]);
      expect(captures[1]).toEqual({ rect: { x: 2160, y: 420, width: 800, height: 600 } });
      const click = sent[0]![0]!;
      expect(click.kind === "click" && click.at).toEqual({ x: 2360, y: 480 });
      expect(result.results[0]!.status).toBe("done");
    }).pipe(Effect.provide(layer));
  });

  it.effect("a screen reading names each display as desktop_observe takes it", () => {
    const [main, second] = [{ id: 1 }, { id: 5 }];
    const { layer } = setup({
      info: { ...info, displays: [info.displays[0]!, { ...info.displays[1]!, id: 5 }] },
      read: { activeDisplay: second, displays: [main, second], url: null },
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const reply = yield* desktop.extended("read_screen", {}, thread);
      expect(reply).toEqual({
        result: {
          activeDisplay: { id: 5, index: 1 },
          displays: [
            { id: 1, index: 0 },
            { id: 5, index: 1 },
          ],
          url: null,
        },
      });
      expect((yield* desktop.observe({ display: 1 }, thread)).display).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("a description click without a click finder fails its line and skips the rest", () => {
    const { sent, layer } = setup({});
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const result = yield* desktop.act(
        { commands: 'press cmd+n\nclick "Send"\ntype "hi"' },
        thread,
      );
      expect(sent).toHaveLength(1);
      expect(result.results).toEqual([
        { line: "press cmd+n", status: "done", seconds: 0 },
        { line: 'click "Send"', status: "failed", detail: "No click finder.", seconds: 0 },
        { line: 'type "hi"', status: "skipped" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs nothing when a line does not parse, and says which", () => {
    const { sent, layer } = setup({});
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const error = yield* Effect.flip(
        desktop.act({ commands: "click 1 1\nclick 99999 1" }, thread),
      );
      expect(error).toMatchObject({ _tag: "DesktopCommandError", line: 2 });
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "a stop from the Mac ends the caller's turn and refuses that turn until a new one",
    () =>
      Effect.gen(function* () {
        const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
        const { interrupted, shell, sent, layer } = setup({ stops });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          yield* desktop.act({ commands: "click 1 1" }, thread);
          yield* Queue.offer(stops, "escape");
          yield* Effect.yieldNow;
          expect(interrupted).toEqual([
            {
              threadId: "thread-a",
              reason: "The user pressed Escape twice, which stops Tandem",
            },
          ]);
          const refused = yield* Effect.flip(desktop.act({ commands: "click 2 2" }, thread));
          expect(refused.message).toContain("stopped Tandem for this turn");
          expect(sent).toHaveLength(1);

          shell.run = RunId.make("run-2");
          yield* desktop.act({ commands: "click 3 3" }, thread);
          expect(sent).toHaveLength(2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("the pill names the request it works on and never shows the agent's chat text", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const answers = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly text: string;
      }>();
      const { sent, statuses, replies, answered, layer } = setup({ prompts, runs, answers });
      const session = ThreadId.make("thread-new");
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          text: "um so what's the Muse",
        });
        yield* Effect.yieldNow;
        expect(statuses.at(-1)).toEqual({ working: true, text: "What's the Muse" });

        yield* Queue.offer(answers, {
          threadId: session,
          text: "Muse Glimmer is waiting on **review**.",
        });
        yield* TestClock.adjust("200 millis");
        expect(answered).toEqual([]);
        expect(replies).toEqual([]);

        // The rest of the question retitles the pill; the agent decides what to clear.
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          text: "what's the Muse Glimmer thread doing?",
          revises: true,
        });
        yield* Effect.yieldNow;
        expect(sent).toEqual([]);
        expect(statuses.at(-1)).toEqual({
          working: true,
          text: "What's the Muse Glimmer thread doing",
        });
        yield* Queue.offer(runs, { threadId: session, status: "running" });
        yield* Effect.yieldNow;
        expect(statuses.at(-1)?.text).toEqual("What's the Muse Glimmer thread doing");

        // The work ending is the finish signal.
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* Effect.yieldNow;
        expect(statuses.at(-1)).toEqual({ working: false, text: "" });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.each([
    [{}, "[From the Tandem pill.]"],
    [{ revises: true }, "[This replaces my last message from the pill"],
    [{ utterance: { id: "u-1", rev: 2, final: false } }, "[Tandem u-1 · draft 2]"],
    [{ utterance: { id: "u-1", rev: 3, final: true } }, "[Tandem u-1 · finished:"],
    [{ rules: "[Tandem rules]" }, "[Tandem rules]"],
    [{ sessionNote: "[Bubbles sent the notes]" }, "[Bubbles sent the notes]"],
  ])("shows only the pill's words in the message, and gives the agent %j too", (sent, marker) => {
    const text = "tell Sam the build is green";
    const message = pillMessage({ text, tasks: "t-1 · open · Ship the release", ...sent });
    expect(message.text).toBe(text);

    const read = withMessageSenderNote(
      { createdBy: "user", creationSource: "server", ...message },
      message.text,
    );
    expect(read).toContain("[Open Tandem tasks:\nt-1 · open · Ship the release]");
    expect(read).toContain(marker);
    expect(read).toMatch(/\]\n\ntell Sam the build is green$/);
  });

  it.effect("sends a pill thread the Tandem rules again only when they change or may be lost", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { shell, context, layer } = setup({ prompts });
      const pill = { threadId: ThreadId.make("thread-new") };
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const settings = yield* ServerSettingsService;
        const click = (caller: DesktopControl.Caller) =>
          desktop
            .act({ commands: "click 1 1" }, caller)
            .pipe(Effect.map((result) => result.tandemRules));
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "open my calendar" });
        yield* Effect.yieldNow;
        // The launching message carried them, and later turns don't repeat them.
        expect(yield* click(pill)).toBeUndefined();
        shell.run = RunId.make("run-2");
        expect((yield* desktop.observe({}, pill)).tandemRules).toBeUndefined();

        yield* settings.updateSettings({ tandemAnswerOnScreen: false });
        expect(yield* click(pill)).toContain("Tandem rules");
        shell.run = RunId.make("run-3");
        expect(yield* click(pill)).toBeUndefined();

        // A compaction, or a new provider session.
        context.epoch = "provider-thread:1";
        expect(yield* click(pill)).toContain("Tandem rules");
        expect(yield* click(pill)).toBeUndefined();

        // Turning on the task ledger and updating its tasks redelivers the updated rules once.
        yield* settings.updateSettings({ tandemTaskLedgerEnabled: true });
        expect(yield* click(pill)).toContain("tandem_show_answer");
        expect(yield* click(pill)).toBeUndefined();
        const ledger = yield* TandemTaskLedger.TandemTaskLedger;
        yield* ledger.add({ title: "Ship PR #158" });
        const withTask = yield* click(pill);
        expect(withTask).toContain("Open Tandem tasks:");
        expect(withTask).toContain("Ship PR #158");
        expect(yield* click(pill)).toBeUndefined();

        // A thread the pill never spoke to gets none.
        expect(yield* click(thread)).toBeUndefined();
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a follow-up that does not interrupt never stops the batch chosen before it", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { sent, sentTo, pill, layer } = setup({ prompts });
      const session = { threadId: ThreadId.make("thread-new") };
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const click = desktop.act({ commands: "click 1 1" }, session);
        pill.newest = 1;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "open Slack" });
        yield* Effect.yieldNow;
        // The helper's generation does not move, and the agent has not read the follow-up.
        pill.unread = true;
        yield* Queue.offer(prompts, {
          kind: "prompt",
          generation: 1,
          interrupt: false,
          text: "then check my calendar",
        });
        yield* Effect.yieldNow;
        expect((yield* click).stopped).toBeUndefined();
        yield* Queue.offer(prompts, {
          kind: "utterance",
          id: "u-1",
          rev: 1,
          final: true,
          continuation: false,
          interrupt: false,
          generation: 1,
          text: "and the weather",
        });
        yield* Effect.yieldNow;
        expect((yield* click).stopped).toBeUndefined();
        expect(sent).toHaveLength(2);
        expect(sentTo.map((message) => message.text)).toEqual([
          "then check my calendar",
          "and the weather",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tandem_speak_reply is what reaches the pill, capped and once per key", () =>
    Effect.gen(function* () {
      const { answered, spoken, layer } = setup({});
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        expect(yield* desktop.speakReply({ text: " Sent to Bryant. " }, thread)).toEqual({
          spoken: false,
          shown: true,
        });
        const aloud = { text: "Which calendar?", aloud: true, idempotencyKey: "ask-1" };
        expect(yield* desktop.speakReply(aloud, thread)).toEqual({ spoken: true, shown: true });
        expect(yield* desktop.speakReply(aloud, thread)).toEqual({
          spoken: true,
          shown: true,
          deduplicated: true,
        });
        expect(answered).toEqual(["Sent to Bryant.", "Which calendar?"]);
        expect(spoken).toEqual(["Which calendar?"]);

        for (const text of ["  ", "x".repeat(601)]) {
          const error = yield* Effect.flip(desktop.speakReply({ text }, thread));
          expect(error._tag).toBe("DesktopControlUnavailableError");
          expect(error.message).toContain("1 to 600 characters");
        }
        expect(answered).toHaveLength(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("with spoken replies on, Kokoro reads every reply as it is synthesized", () =>
    Effect.gen(function* () {
      const { answered, spoken, played, layer } = setup({
        voice: { replies: true, engine: "kokoro", installed: true },
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        expect(yield* desktop.speakReply({ text: "Sent. Anything else?" }, thread)).toEqual({
          spoken: true,
          shown: true,
        });
        expect(answered).toEqual(["Sent. Anything else?"]);
        expect(spoken).toEqual([]);
        expect(played[0]).toEqual({ samples: 24, first: true });
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "on Windows Kokoro speaks a reply with no pill, silence fails, and the live session writes it",
    () =>
      Effect.gen(function* () {
        const kokoro = setup({ platform: "win32", voice: { engine: "kokoro", installed: true } });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          expect(yield* desktop.speakReply({ text: "Done.", aloud: true }, thread)).toEqual({
            spoken: true,
            shown: false,
          });
          expect(kokoro.answered).toEqual([]);
          expect(kokoro.played[0]?.first).toBe(true);
        }).pipe(Effect.provide(kokoro.layer));

        const apple = setup({ platform: "win32" });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          expect(yield* desktop.speakReply({ text: "Done.", aloud: true }, thread)).toEqual({
            spoken: false,
            shown: false,
          });
          expect(apple.answered).toEqual(["Done."]);
        }).pipe(Effect.provide(apple.layer));

        // The desktop app draws the live session's cards, so a reply that isn't spoken goes there.
        const sessionCards = yield* Queue.unbounded<string>();
        const session = setup({ platform: "win32", sessionCards });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          expect(yield* desktop.speakReply({ text: "Three are open." }, thread)).toEqual({
            spoken: false,
            shown: true,
          });
          expect(yield* Queue.take(sessionCards)).toBe("Three are open.");
        }).pipe(Effect.provide(session.layer));
      }),
  );

  it.effect(
    "while the pill is open its requests go to one thread: steering it, then continuing it",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
        const runs = yield* Queue.unbounded<{
          readonly threadId: ThreadId;
          readonly status: OrchestrationV2RunStatus;
        }>();
        const answers = yield* Queue.unbounded<{
          readonly threadId: ThreadId;
          readonly text: string;
        }>();
        const { shell, sentTo, launched, statuses, replies, answered, layer } = setup({
          saved: { threadId: thread.threadId },
          prompts,
          runs,
          answers,
          act: { results: [{ status: "done" }], stopped: "steer" },
        });
        const ask = (text: string) => Queue.offer(prompts, { kind: "prompt", generation: 1, text });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          const steering = yield* desktop.act({ commands: "click 1 1\nclick 2 2" }, thread);
          expect(steering.stopped).toContain("new request from the Tandem pill");
          expect(steering.results.map((r) => r.status)).toEqual(["done", "skipped"]);

          yield* ask("use the blue one");
          yield* Effect.yieldNow;
          // A steered batch is not a stop: the same turn may keep using the desktop.
          yield* desktop.act({ commands: "click 3 3" }, thread);

          shell.running = false;
          yield* ask("now email it to Bryant");
          yield* Effect.yieldNow;
          expect(sentTo).toEqual([
            { threadId: "thread-a", text: "use the blue one" },
            { threadId: "thread-a", text: "now email it to Bryant" },
          ]);
          expect(launched).toEqual([]);

          // Closing the pill ends the session: the next request starts a thread.
          yield* Queue.offer(prompts, { kind: "closed" });
          yield* ask("open my calendar");
          yield* Effect.yieldNow;
          expect(launched).toEqual([{ text: "open my calendar", like: "thread-a" }]);
          yield* ask("and add lunch on Friday");
          yield* Effect.yieldNow;
          expect(sentTo.at(-1)).toEqual({
            threadId: "thread-new",
            text: "and add lunch on Friday",
          });

          yield* Queue.offer(answers, {
            threadId: ThreadId.make("thread-new"),
            text: "Lunch is on **Friday** at `12:00`.",
          });
          yield* TestClock.adjust("200 millis");
          expect(answered).toEqual([]);
          expect(replies).toEqual([]);

          yield* Queue.offer(runs, { threadId: ThreadId.make("thread-a"), status: "completed" });
          yield* Queue.offer(runs, { threadId: ThreadId.make("thread-new"), status: "completed" });
          yield* Effect.yieldNow;
          // The pill names each request it works on, then the outcome.
          expect(statuses).toEqual([
            { working: true, text: "Use the blue one" },
            { working: true, text: "Now email it to Bryant" },
            { working: true, text: "Open my calendar" },
            { working: true, text: "And add lunch on Friday" },
            { working: false, text: "" },
          ]);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("a running thread that uses the desktop never takes over the pill's requests", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      const calls = yield* Queue.unbounded<string>();
      const { launched, sentTo, interrupted, layer } = setup({ prompts, stops, calls });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        // Before the pill has a thread, its first request starts one.
        yield* desktop.observe({}, thread);
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the rollout" });
        yield* called(calls, "status");
        expect(launched.map(({ text }) => text)).toEqual(["Open the rollout"]);

        yield* desktop.observe({}, thread);
        yield* Queue.offer(prompts, { kind: "prompt", generation: 2, text: "Now scroll down" });
        yield* Queue.offer(prompts, {
          kind: "utterance",
          generation: 3,
          id: "u-1",
          rev: 1,
          final: true,
          continuation: false,
          text: "and read it",
        });
        yield* called(calls, "status");
        yield* called(calls, "status");
        expect(sentTo.map(({ threadId, text }) => [threadId, text])).toEqual([
          ["thread-new", "Now scroll down"],
          ["thread-new", "and read it"],
        ]);

        // A stop still reaches whoever is on the desktop, as well as the pill's thread.
        yield* Queue.offer(stops, "escape");
        yield* called(calls, "interrupt");
        yield* called(calls, "interrupt");
        expect(interrupted.map(({ threadId }) => threadId)).toEqual(["thread-new", "thread-a"]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tells the live session when the pill's thread is done and asks nothing", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const calls = yield* Queue.unbounded<string>();
      let isFree: Effect.Effect<boolean> = Effect.die("The pill has not joined.");
      const { shell, layer } = setup({
        prompts,
        calls,
        sessionCards: yield* Queue.unbounded<string>(),
        session: {
          // No model can decide, so the words go to the thread.
          hear: () => Effect.succeed(false),
          joined: (thread) => Effect.sync(() => void (isFree = thread.isFree)),
        },
      });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        // It has no thread yet, whatever the others do.
        expect(yield* isFree).toBe(true);
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the rollout" });
        yield* called(calls, "status");
        expect(yield* isFree).toBe(false);
        shell.running = false;
        shell.waits = true;
        expect(yield* isFree).toBe(false);
        shell.waits = false;
        expect(yield* isFree).toBe(true);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tells the pill's thread what bubbles did, and the session as its turn ends", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const calls = yield* Queue.unbounded<string>();
      const sessionNote = "- Send the notes to Kim: Done";
      const { sentTo, layer } = setup({
        prompts,
        runs,
        calls,
        liveSession: true,
        sessionCards: yield* Queue.unbounded<string>(),
        session: {
          on: Effect.succeed(true),
          hear: () => Effect.succeed(false),
          note: ([id]) => Effect.succeed(id === "u1" ? sessionNote : undefined),
          turnEnded: Queue.offer(calls, "turn ended").pipe(Effect.asVoid),
        },
      });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the rollout" });
        yield* called(calls, "status");
        const request = { kind: "utterance", rev: 1, final: true, continuation: false } as const;
        const text = "send the notes to Kim and check Stripe";
        yield* Queue.offer(prompts, { ...request, id: "u1", text, generation: 1 });
        yield* called(calls, "status");
        expect(sentTo).toMatchObject([{ text, sessionNote }]);
        yield* Queue.offer(runs, { threadId: ThreadId.make("thread-new"), status: "completed" });
        yield* called(calls, "turn ended");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("tells the session which turn an answer is from, though another began meanwhile", () =>
    Effect.gen(function* () {
      const told: Array<number | undefined> = [];
      const requested = { at: 100 };
      const { layer } = setup({
        liveSession: true,
        requested,
        sessionCards: yield* Queue.unbounded<string>(),
        session: {
          on: Effect.succeed(true),
          // The user is still being told as they press Stop and ask for something else.
          told: () => Effect.sync(() => void (requested.at = 200)),
          reported: (_threadId, _text, requestedAt) =>
            Effect.sync(() => void told.push(requestedAt)),
        },
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* desktop.speakReply({ text: "Send them to Kim?" }, thread);
        expect(told).toEqual([100]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("every Stop counts as it comes, also while a turn it ends does not end", () =>
    Effect.gen(function* () {
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      const calls = yield* Queue.unbounded<string>();
      const { layer } = setup({
        stops,
        calls,
        sessionCards: yield* Queue.unbounded<string>(),
        liveSession: true,
        sessionStop: Queue.offer(calls, "session stop").pipe(Effect.asVoid),
        interrupting: Effect.never,
      });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* desktop.observe({}, thread);
        yield* Queue.offer(stops, "escape");
        yield* called(calls, "session stop");
        yield* Queue.offer(stops, "escape");
        yield* called(calls, "session stop");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("the pill's thread survives a server restart, but not closing the pill", () =>
    Effect.gen(function* () {
      const saved = { threadId: undefined };
      const serve = Effect.fnUntraced(function* (events: ReadonlyArray<DesktopControl.PillEvent>) {
        const calls = yield* Queue.unbounded<string>();
        const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
        const { launched, sentTo, layer } = setup({ prompts, calls, saved });
        yield* Effect.gen(function* () {
          yield* DesktopControl.DesktopControl;
          yield* Queue.offerAll(prompts, events);
          yield* called(calls, "status");
        }).pipe(Effect.provide(layer));
        return { launched: launched.length, sentTo: sentTo.map(({ threadId }) => threadId) };
      });
      const request = { kind: "prompt", generation: 1, text: "Open the rollout" } as const;
      expect(yield* serve([request])).toEqual({ launched: 1, sentTo: [] });
      expect(yield* serve([request])).toEqual({ launched: 0, sentTo: ["thread-new"] });
      expect(yield* serve([{ kind: "closed" }, request])).toEqual({ launched: 1, sentTo: [] });
    }),
  );

  it.effect("an agent can mute the pill, and unmute it unless the user stopped its turn", () =>
    Effect.gen(function* () {
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      const calls = yield* Queue.unbounded<string>();
      const { mic, layer } = setup({ stops, calls });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        expect(yield* desktop.setListening(true, thread)).toEqual({ listening: true });
        expect(yield* desktop.setListening(false, thread)).toEqual({ listening: false });

        yield* Queue.offer(stops, "escape");
        yield* called(calls, "interrupt");
        const refused = yield* Effect.flip(desktop.setListening(true, thread));
        expect(refused.message).toContain("stopped Tandem");
        expect(mic.on).toBe(false);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("Tandem sleeps only in the live session", () => {
    const { mic, layer } = setup({});
    return Effect.gen(function* () {
      const sessionCards = yield* Queue.unbounded<string>();
      const desktop = yield* DesktopControl.DesktopControl;
      const refused = yield* Effect.flip(desktop.setListening(true, thread, true));
      expect(refused.message).toContain("live session");
      expect(mic.on).toBe(false);
      const session = setup({ sessionCards });
      yield* Effect.gen(function* () {
        const inSession = yield* DesktopControl.DesktopControl;
        expect(yield* inSession.setListening(true, thread, true)).toEqual({
          listening: true,
          sleeping: true,
        });
      }).pipe(Effect.provide(session.layer));
      // A held key's microphone goes off instead.
      yield* Effect.gen(function* () {
        const held = yield* DesktopControl.DesktopControl;
        expect(yield* held.setListening(true, thread, true)).toEqual({
          listening: false,
          sleeping: false,
        });
      }).pipe(Effect.provide(setup({ sessionCards, keyHeld: true }).layer));
    }).pipe(Effect.provide(layer));
  });

  it.effect("with voice on, the live session says a reply instead of writing it", () =>
    Effect.gen(function* () {
      const reply = Effect.fnUntraced(function* (replies: boolean) {
        const sessionCards = yield* Queue.unbounded<string>();
        const { spoken, told, layer } = setup({ sessionCards, voice: { replies } });
        const written = yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          expect(yield* desktop.speakReply({ text: "Three are open." }, thread)).toEqual({
            spoken: replies,
            shown: !replies,
          });
          return replies ? yield* Queue.size(sessionCards) : yield* Queue.take(sessionCards);
        }).pipe(Effect.provide(layer));
        return { spoken, told, written };
      });
      expect(yield* reply(true)).toEqual({
        spoken: ["Three are open."],
        told: [{ text: "Three are open.", aloud: true }],
        written: 0,
      });
      expect(yield* reply(false)).toEqual({
        spoken: [],
        told: [{ text: "Three are open.", aloud: false }],
        written: "Three are open.",
      });
    }),
  );

  it.effect("the session hears of a thread's reply before it is said aloud", () =>
    Effect.gen(function* () {
      const order = Effect.fnUntraced(function* (replies: boolean) {
        const seen: Array<string> = [];
        const { spoken, layer } = setup({
          sessionCards: yield* Queue.unbounded<string>(),
          voice: { replies },
          session: {
            telling: (threadId) =>
              Effect.sync(() => void seen.push(`${threadId} ${spoken.length}`)),
          },
        });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          yield* desktop.speakReply({ text: "Three are open." }, thread);
        }).pipe(Effect.provide(layer));
        return seen;
      });
      expect(yield* order(true)).toEqual([`${thread.threadId} 0`]);
      // Written, it cuts nothing off.
      expect(yield* order(false)).toEqual([]);
    }),
  );

  describe("two replies at once, with voice on", () => {
    const other = { threadId: ThreadId.make("thread-b") };
    /** Says "One." and has it still playing; the calls name each reply as it begins. */
    const speaking = Effect.fnUntraced(function* <A, E>(
      use: (at: {
        readonly desktop: DesktopControl.DesktopControl["Service"];
        readonly calls: Queue.Queue<string>;
        readonly cards: Queue.Queue<string>;
        readonly over: Queue.Queue<TandemReplyOver>;
        readonly stops: Queue.Queue<DesktopControl.StopReason>;
        readonly bubbles: { now: ReadonlyArray<string> };
        readonly boards: PubSub.PubSub<TandemBoard>;
        readonly spoken: ReadonlyArray<string>;
        readonly told: ReadonlyArray<{ text: string; aloud: boolean }>;
      }) => Effect.Effect<A, E>,
    ) {
      const calls = yield* Queue.unbounded<string>();
      const cards = yield* Queue.unbounded<string>();
      const over = yield* Queue.unbounded<TandemReplyOver>();
      const stops = yield* Queue.unbounded<DesktopControl.StopReason>();
      const bubbles: { now: ReadonlyArray<string> } = { now: ["thread-b"] };
      const boards = yield* PubSub.unbounded<TandemBoard>({ replay: 1 });
      const { spoken, told, layer } = setup({
        calls,
        stops,
        sessionCards: cards,
        repliesOver: over,
        voice: { replies: true },
        session: {
          boards: Stream.fromPubSub(boards),
          board: Effect.sync(() => ({
            ...emptyState("fallback").board,
            bubbles: bubbles.now.map((id) => ({ threadId: id }) as TandemBubble),
          })),
        },
      });
      return yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* desktop.speakReply({ text: "One." }, thread);
        yield* called(calls, "speak");
        return yield* use({ desktop, calls, cards, over, stops, bubbles, boards, spoken, told });
      }).pipe(Effect.provide(layer));
    });
    it.effect("the second is said once the first has played, and only then counts as heard", () =>
      speaking(({ desktop, calls, over, spoken, told }) =>
        Effect.gen(function* () {
          // The bubble's turn goes on meanwhile.
          expect((yield* desktop.speakReply({ text: "Two." }, other)).spoken).toBe(true);
          yield* desktop.speakReply({ text: "Three." }, thread);
          expect(spoken).toEqual(["One."]);
          expect(told).toEqual([{ text: "One.", aloud: true }]);
          yield* Queue.offer(over, { event: "reply-over", turn: 1 });
          yield* called(calls, "speak");
          expect(spoken).toEqual(["One.", "Two."]);
          yield* Queue.offer(over, { event: "reply-over", turn: 2 });
          yield* called(calls, "speak");
          expect(spoken).toEqual(["One.", "Two.", "Three."]);
        }),
      ),
    );

    it.effect("Stop silences the first, and the second is neither said nor written", () =>
      speaking(({ desktop, calls, cards, over, stops, spoken }) =>
        Effect.gen(function* () {
          yield* desktop.speakReply({ text: "Two." }, other);
          yield* Queue.offer(stops, "escape");
          yield* called(calls, "cut 1");
          yield* Queue.offer(over, { event: "reply-over", turn: 1, cut: "stop" });
          yield* desktop.speakReply({ text: "Three." }, other);
          yield* called(calls, "speak");
          expect(spoken).toEqual(["One.", "Three."]);
          expect(yield* Queue.size(cards)).toBe(0);
        }),
      ),
    );

    it.effect("a reply that waits is not said once its bubble popped", () =>
      speaking(({ desktop, calls, cards, over, bubbles, spoken }) =>
        Effect.gen(function* () {
          yield* desktop.speakReply({ text: "Two." }, other);
          yield* desktop.speakReply({ text: "Three." }, thread);
          bubbles.now = [];
          yield* Queue.offer(over, { event: "reply-over", turn: 1 });
          yield* called(calls, "speak");
          expect(spoken).toEqual(["One.", "Three."]);
          expect(yield* Queue.size(cards)).toBe(0);
        }),
      ),
    );

    it.effect.each(["after its card", "before its card"] as const)(
      "a question that waits is not said once its step was answered, but a newer reply is: %s",
      (when) =>
        speaking(({ desktop, calls, cards, over, boards, spoken }) =>
          Effect.gen(function* () {
            const step = { action: "send", what: "Running late", to: "Sam" } as const;
            const approval = { id: "a1", bubbleId: "b1", version: 1, ...step };
            const approved = { version: 1, via: "spoken-yes" } as const;
            const shows = (answered: boolean) =>
              PubSub.publish(boards, {
                ...emptyState("fallback").board,
                bubbles: [
                  {
                    threadId: other.threadId,
                    approval: { ...approval, ...(answered && { approved }) },
                  } as TandemBubble,
                ],
              }).pipe(Effect.andThen(Effect.yieldNow.pipe(Effect.repeat({ times: 50 }))));
            const asks = desktop.speakReply({ text: "Shall I send it?" }, other);
            yield* when === "before its card"
              ? Effect.andThen(asks, shows(false))
              : Effect.andThen(shows(false), asks);
            yield* desktop.speakReply({ text: "Three." }, thread);
            yield* shows(true);
            yield* Queue.offer(over, { event: "reply-over", turn: 1 });
            yield* called(calls, "speak");
            expect(spoken).toEqual(["One.", "Three."]);
            // The next question, and something newer than it.
            yield* shows(false);
            yield* asks;
            yield* desktop.speakReply({ text: "I also found the address." }, other);
            yield* shows(true);
            yield* Queue.offer(over, { event: "reply-over", turn: 2 });
            yield* called(calls, "speak");
            expect(spoken).toEqual(["One.", "Three.", "I also found the address."]);
            // Only the question's own card, which has no answer on it.
            expect(yield* Queue.clear(cards)).toEqual([""]);
          }),
        ),
    );

    it.effect("a bubble's newer reply replaces the one that waits; the thread keeps both", () =>
      speaking(({ desktop, calls, over, spoken }) =>
        Effect.gen(function* () {
          yield* desktop.speakReply({ text: "Two, old." }, other);
          yield* desktop.speakReply({ text: "Three." }, thread);
          yield* desktop.speakReply({ text: "Two, new." }, other);
          yield* desktop.speakReply({ text: "Four." }, thread);
          for (const turn of [1, 2, 3]) {
            yield* Queue.offer(over, { event: "reply-over", turn });
            yield* called(calls, "speak");
          }
          expect(spoken).toEqual(["One.", "Three.", "Two, new.", "Four."]);
        }),
      ),
    );

    it.effect("when the user cuts the first off, those that wait go on cards, none lost", () =>
      speaking(({ desktop, calls, cards, over, spoken, told }) =>
        Effect.gen(function* () {
          yield* desktop.speakReply({ text: "Two." }, thread);
          yield* desktop.speakReply({ text: "Three." }, other);
          yield* desktop.speakReply({ text: "Four." }, thread);
          yield* Queue.offer(over, { event: "reply-over", turn: 1, cut: "user" });
          // One thread has one card.
          expect(yield* Queue.takeN(cards, 2)).toEqual(["Two.\n\nFour.", "Three."]);
          yield* desktop.speakReply({ text: "Five." }, thread);
          yield* called(calls, "speak");
          expect(spoken).toEqual(["One.", "Five."]);
          expect(told.filter(({ aloud }) => !aloud).map(({ text }) => text)).toEqual([
            "Two.",
            "Four.",
            "Three.",
          ]);
        }),
      ),
    );
  });

  it.effect("the microphone never goes on while the pill can't be seen", () => {
    const { mic, layer } = setup({ pillShows: false });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const refused = yield* Effect.flip(desktop.setListening(true, thread));
      expect(refused.message).toContain("can't be shown");
      expect(mic.on).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("the pill moves to a chosen thread, even away from a busy one, and says so", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const { sentTo, launched, answered, layer } = setup({ prompts });
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Open the rollout" });
        yield* Effect.yieldNow;
        expect(launched).toHaveLength(1);

        expect(yield* desktop.useThread(thread.threadId)).toEqual({
          threadId: "thread-a",
          title: "Title thread-a",
        });
        expect(answered).toEqual(['Now talking to "Title thread-a"']);
        expect(yield* desktop.pillThread).toBe("thread-a");
        yield* Queue.offer(prompts, { kind: "prompt", generation: 2, text: "Scroll down" });
        yield* Effect.yieldNow;
        expect(sentTo).toEqual([{ threadId: "thread-a", text: "Scroll down" }]);

        // A thread that is gone changes nothing.
        const error = yield* Effect.flip(desktop.useThread(ThreadId.make("thread-gone")));
        expect(error.message).toContain("no open thread");
        yield* Queue.offer(prompts, { kind: "prompt", generation: 3, text: "Stop there" });
        yield* Effect.yieldNow;
        expect(sentTo.at(-1)?.threadId).toBe("thread-a");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "an open pill streams frames of the pointer's display, so a look is ready at once",
    () =>
      Effect.gen(function* () {
        const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
        const { captures, layer } = setup({ prompts });
        yield* Effect.gen(function* () {
          const desktop = yield* DesktopControl.DesktopControl;
          yield* Queue.offer(prompts, { kind: "opened" });
          yield* Effect.yieldNow;
          yield* TestClock.adjust("1 second");
          expect(captures).toEqual([{ quiet: true }, { quiet: true }]);

          // The pointer is on display 1; omitting display picks display 1 and reuses the cached frame.
          const look = yield* desktop.observe({}, thread);
          expect(look.display).toBe(1);
          expect(captures).toHaveLength(2);

          yield* Queue.offer(prompts, { kind: "closed" });
          yield* TestClock.adjust("30 seconds");
          const stopped = captures.length;
          yield* TestClock.adjust("5 seconds");
          expect(captures).toHaveLength(stopped);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.effect("user mouse takeover interrupts the batch softly without ending the turn", () => {
    const { interrupted, layer } = setup({
      act: { results: [{ status: "done" }], stopped: "user-input" },
    });
    return Effect.gen(function* () {
      const desktop = yield* DesktopControl.DesktopControl;
      const result = yield* desktop.act({ commands: "click 1 1\nclick 2 2" }, thread);
      expect(result.stopped).toContain("Blocked or interrupted by user input");
      expect(result.results.map((r) => r.status)).toEqual(["done", "skipped"]);
      expect(interrupted).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses while turned off in Settings, or off macOS and Windows", () => {
    const off = setup({ enabled: false });
    const linux = setup({ platform: "linux" });
    const windows = setup({ platform: "win32" });
    return Effect.gen(function* () {
      const turnedOff = yield* Effect.flip(
        DesktopControl.DesktopControl.pipe(
          Effect.flatMap((desktop) => desktop.observe({}, thread)),
          Effect.provide(off.layer),
        ),
      );
      expect(turnedOff.message).toContain("turned off in The Hub Settings");
      const notMac = yield* Effect.flip(
        DesktopControl.DesktopControl.pipe(
          Effect.flatMap((desktop) => desktop.act({ commands: "click 1 1" }, thread)),
          Effect.provide(linux.layer),
        ),
      );
      expect(notMac.message).toContain("only when The Hub server runs on macOS or Windows");
      expect(linux.sent).toEqual([]);
      const onWindows = yield* DesktopControl.DesktopControl.pipe(
        Effect.flatMap((desktop) => desktop.observe({}, thread)),
        Effect.provide(windows.layer),
      );
      expect(onWindows.screenshot.mimeType).toBe("image/jpeg");
    });
  });

  it.effect("pings the pill's thread once when a task's thread finishes, fails or asks", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const pings = yield* Queue.unbounded<DesktopControl.TaskPingEvent>();
      const calls = yield* Queue.unbounded<string>();
      const { pinged, layer } = setup({ prompts, pings, calls, ledger: true });
      const worker = ThreadId.make("thread-worker");
      const session = ThreadId.make("thread-new");
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        const ledger = yield* TandemTaskLedger.TandemTaskLedger;
        yield* ledger.add({ title: "Ship it", threadIds: [worker, session] });
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Watch that thread" });
        // The pill's thread exists once it shows as working.
        yield* called(calls, "status");
        const run = { kind: "run", threadId: worker, runId: RunId.make("run-9") } as const;
        yield* Queue.offerAll(pings, [
          // The pill's own thread never pings itself; an untracked thread has no task.
          { ...run, threadId: session, status: "completed" },
          { ...run, threadId: ThreadId.make("thread-other"), status: "completed" },
          { ...run, status: "completed" },
          { ...run, status: "completed" },
          { ...run, runId: RunId.make("run-10"), status: "failed" },
          { kind: "request", threadId: worker, requestId: "request-1" },
          { kind: "request", threadId: worker, requestId: "request-1" },
          // Pings are taken in order, so once this one arrives the repeats have been dropped.
          { kind: "request", threadId: worker, requestId: "request-2" },
        ]);
        for (let count = 0; count < 4; count += 1) yield* called(calls, "ping");
        expect(pinged.map((ping) => ping.threadId)).toEqual([session, session, session, session]);
        expect(pinged.map((ping) => ping.text.split(". Tasks:")[0])).toEqual([
          "[Tandem task ping] thread thread-worker finished",
          "[Tandem task ping] thread thread-worker failed",
          "[Tandem task ping] thread thread-worker is waiting for an answer or approval",
          "[Tandem task ping] thread thread-worker is waiting for an answer or approval",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("pings for a pull request that changes, not for one that merged long ago", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const pings = yield* Queue.unbounded<DesktopControl.TaskPingEvent>();
      const calls = yield* Queue.unbounded<string>();
      const worker = ThreadId.make("thread-worker");
      const pr = (
        number: number,
        state: "open" | "merged",
        checks: "passing" | "failing" | null = null,
      ): DesktopControl.PullRequestSighting => ({
        kind: "pr",
        threadId: worker,
        url: `https://github.com/acme/app/pull/${number}`,
        state,
        checks,
        updatedAt: "2026-12-29T10:00:00.000Z",
      });
      const { pinged, layer } = setup({
        prompts,
        pings,
        calls,
        ledger: true,
        linked: [pr(1, "merged"), pr(2, "open", "failing"), pr(3, "open", "passing")],
      });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        const ledger = yield* TandemTaskLedger.TandemTaskLedger;
        yield* ledger.add({ title: "Ship it", threadIds: [worker] });
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Watch that thread" });
        yield* called(calls, "status");
        yield* Queue.offerAll(pings, [
          // After a restart, one metadata event repeats every pull request the thread has.
          pr(1, "merged"),
          pr(2, "open", "failing"),
          pr(3, "open", "passing"),
          // Linked only now, and already merged.
          pr(4, "merged"),
          pr(3, "merged"),
          pr(5, "open", "failing"),
        ]);
        yield* called(calls, "ping");
        yield* called(calls, "ping");
        expect(pinged.map((ping) => ping.text.split(". Tasks:")[0])).toEqual([
          "[Tandem task ping] pull request https://github.com/acme/app/pull/3 is merged",
          "[Tandem task ping] pull request https://github.com/acme/app/pull/5 is open, checks failing",
        ]);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("caps a long pill reply and opens it in the reader card, unless already shown", () =>
    Effect.gen(function* () {
      const prompts = yield* Queue.unbounded<DesktopControl.PillEvent>();
      const runs = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly status: OrchestrationV2RunStatus;
      }>();
      const answers = yield* Queue.unbounded<{
        readonly threadId: ThreadId;
        readonly text: string;
      }>();
      const calls = yield* Queue.unbounded<string>();
      const { answered, readers, shell, layer } = setup({
        prompts,
        runs,
        answers,
        calls,
        ledger: true,
      });
      const session = ThreadId.make("thread-new");
      const long = "word ".repeat(30).trim();
      yield* Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        yield* Queue.offer(prompts, { kind: "prompt", generation: 1, text: "Summarize this" });
        yield* called(calls, "status");
        // Ordinary chat text never reaches the pill bubble or opens the reader card.
        yield* Queue.offer(answers, { threadId: session, text: long });
        yield* Effect.yieldNow;
        yield* Queue.offer(runs, { threadId: session, status: "completed" });
        yield* called(calls, "status");
        expect(answered).toEqual([]);
        expect(readers).toEqual([]);

        // A long tandem_speak_reply shows in full on the callout or bubble, with no reader card.
        yield* desktop.speakReply({ text: long }, { threadId: session });
        expect(answered).toEqual([long]);
        expect(readers).toEqual([]);

        shell.run = RunId.make("run-2");
        const shown = yield* desktop.show(
          { title: "Summary", text: long, idempotencyKey: "k1" },
          { threadId: session },
        );
        expect(shown).toEqual({ shown: true, id: "answer-k1" });
        yield* called(calls, "reader");
        expect(readers.map((card) => card.id)).toEqual(["answer-k1"]);

        const tooLong = yield* desktop
          .show({ title: "Summary", text: "x".repeat(16_001) }, thread)
          .pipe(Effect.flip);
        expect(tooLong.message).toContain("shorten");
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("default 2 fps sends and captures nothing when no click finder URL is configured", () =>
    Effect.gen(function* () {
      const streamEvents = yield* Queue.unbounded<DesktopControl.StreamEvent>();
      const { streamedFps, layer } = setup({ realFinder: true, streamEvents });
      yield* Effect.gen(function* () {
        yield* DesktopControl.DesktopControl;
        const settings = yield* ServerSettingsService;
        const finder = yield* ClickFinder.ClickFinder;
        yield* Effect.yieldNow;
        const current = yield* settings.getSettings;
        expect(current.desktopControlStreamFps).toBe(2);
        expect(current.desktopControlClickFinderUrl).toBe("");
        expect(yield* finder.configured).toBe(false);
        // Even though streamFps defaults to 2, helper receives 0 until a click finder URL is set.
        expect(streamedFps).toEqual([0]);

        // Even if a frame event arrives without a click finder URL, nothing is held or uploaded.
        yield* Queue.offer(streamEvents, {
          kind: "frame",
          frame: {
            displayId: 1,
            tileId: "full",
            frameId: "f-none",
            rect: { x: 0, y: 0, w: 1728, h: 1117 },
            width: 1568,
            height: 1014,
            capturedAt: 1,
            jpeg: "AAAA",
          },
        });
        yield* Effect.yieldNow;
        expect(yield* finder.tiles(1)).toEqual([]);

        // Setting a click finder URL pushes the default 2 fps; clearing it returns to 0.
        yield* settings.updateSettings({
          desktopControlClickFinderUrl: "http://127.0.0.1:8091",
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(streamedFps.at(-1)).toBe(2);

        yield* settings.updateSettings({ desktopControlClickFinderUrl: "" });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(streamedFps.at(-1)).toBe(0);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "prefers a fresh cached streamed tile in locate without re-capturing, and zooms 800x600 on unchanged retry",
    () => {
      const tile: ClickFinder.CachedTile = {
        displayId: 1,
        tileId: "full",
        frameId: "tile-1",
        rect: { x: 0, y: 0, w: 1728, h: 1117 },
        width: 1568,
        height: 1014,
        capturedAt: 10,
        takenAt: 500,
      };
      const { sent, captures, asked, askedCached, prefetched, layer } = setup({
        cachedTiles: [tile],
        cachedFound: [
          { x: 500, y: 500 },
          { x: 500, y: 500 },
        ],
        found: [{ x: 250, y: 500 }],
      });
      return Effect.gen(function* () {
        const desktop = yield* DesktopControl.DesktopControl;
        const first = yield* desktop.act(
          { display: 0, commands: 'click "the Send button"' },
          thread,
        );
        // Used the cached streamed tile without capturing or uploading inline.
        expect(captures).toHaveLength(0);
        expect(asked).toHaveLength(0);
        expect(askedCached).toEqual([
          { tileId: "full", frameId: "tile-1", description: "the Send button" },
        ]);
        const firstClick = sent[0]![0]!;
        expect(firstClick.kind === "click" && firstClick.at).toEqual({ x: 864, y: 558.5 });
        expect(first.results[0]!.status).toBe("done");

        // Retrying the same target on the unchanged cached tile triggers the 800x600 zoom crop.
        const retry = yield* desktop.act(
          { display: 0, commands: 'click "the Send button"' },
          thread,
        );
        expect(captures).toEqual([{ rect: { x: 464, y: 258.5, width: 800, height: 600 } }]);
        expect(asked).toEqual([{ width: 800, description: "the Send button" }]);
        expect(retry.results[0]!.status).toBe("done");

        // A look reads ahead the held tile a click would use, not its own screenshot.
        yield* desktop.observe({ display: 0 }, thread);
        yield* Effect.yieldNow;
        expect(prefetched).toEqual(["tile-1"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "forwards helper stream frames to click finder upload and wipes on stream-stopped",
    () =>
      Effect.gen(function* () {
        const streamEvents = yield* Queue.unbounded<DesktopControl.StreamEvent>();
        const { uploaded, streamEnds, layer } = setup({
          found: [{ x: 500, y: 500 }],
          streamEvents,
        });
        yield* Effect.gen(function* () {
          yield* DesktopControl.DesktopControl;
          yield* Effect.yieldNow;
          const frame: ClickFinder.StreamFrame = {
            displayId: 1,
            tileId: "full",
            frameId: "f-1",
            rect: { x: 0, y: 0, w: 1728, h: 1117 },
            width: 1568,
            height: 1014,
            capturedAt: 42,
            jpeg: "AAAA",
          };
          yield* Queue.offer(streamEvents, { kind: "frame", frame });
          yield* Effect.yieldNow;
          expect(uploaded).toEqual([frame]);

          const endsBefore = streamEnds();
          yield* Queue.offer(streamEvents, { kind: "stopped" });
          yield* Effect.yieldNow;
          expect(streamEnds()).toBe(endsBefore + 1);
        }).pipe(Effect.provide(layer));
      }),
  );
});
