import { CommandId, MessageId, type RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DesktopCommandError,
  type DesktopActLineResult,
  type DesktopActResult,
  type DesktopControlError,
  DesktopControlUnavailableError,
  type DesktopInk,
  type DesktopObserveResult,
  TANDEM_CURSOR_DEFAULT_COLOR,
  TANDEM_DRAFT_MESSAGE_ID_PREFIX,
  TANDEM_MESSAGE_ID_PREFIX,
  type TandemCursorStyle,
  type TandemListeningResult,
  type TandemShowInput,
  type TandemShowResult,
  type TandemSpeakReplyInput,
  type TandemSpeakReplyResult,
  type TandemUseThreadResult,
  desktopControlRunsOn,
} from "@t3tools/contracts/desktopControl";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { PullRequestChecksState, PullRequestState } from "@t3tools/contracts/pullRequest";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import type {
  TandemVoiceInput,
  TandemVoicePreviewInput,
  TandemVoicePreviewResult,
  TandemVoiceProvider,
  TandemVoiceState,
  TruSphereVoiceSessionGrant,
  TruSphereVoiceUsageInput,
} from "@t3tools/contracts/tandemVoice";
import {
  type TandemCard,
  TandemListeningState,
  TandemReplyOver,
  TandemSessionHelperEvent,
} from "@t3tools/contracts/tandemSession";
import { TandemControlKey } from "@t3tools/contracts/tandemSurface";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ClickFinder from "./ClickFinder.ts";
import { contextEpoch } from "./ContextEpoch.ts";
import * as LiveVoiceBridge from "./LiveVoiceBridge.ts";
import { ANSWER_CALLOUT, pillTitle } from "./PillAnswer.ts";
import { pillMessage, type UtteranceRevision } from "./PillMessage.ts";
import * as TandemApprovals from "./TandemApprovals.ts";
import * as TandemBoardLogic from "./TandemBoard.ts";
import * as TandemCards from "./TandemCards.ts";
import * as TandemCallSource from "./TandemCallSource.ts";
import * as TandemReading from "./TandemReading.ts";
import * as TandemSessionPill from "./TandemSessionPill.ts";
import { pillRules, SPOKEN_REPLY_MAX_LENGTH } from "./PillRules.ts";
import { sendOnce } from "./SendOnce.ts";
import * as TandemSession from "./TandemSession.ts";
import * as TandemTurns from "./TandemTurns.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";
import * as TandemReplyTurns from "./TandemReplyTurns.ts";
import { makeReplyVoice, type SaidAloud } from "./TandemReplyVoice.ts";
import * as TandemVoice from "./TandemVoice.ts";
import * as TandemLocalHearing from "./TandemLocalHearing.ts";
import * as TandemSurface from "./TandemSurface.ts";
import { makeWindowsVoicePlayer } from "./WindowsVoicePlayer.ts";
import * as SpeechCleanupTagger from "../speech/cleanup/CleanupTagger.ts";
import * as LocalSpeechSynthesis from "../speech/LocalSpeechSynthesis.ts";
import * as SpeechModelStore from "../speech/SpeechModelStore.ts";
import * as SpeechService from "../speech/SpeechService.ts";
import * as TruSphereVoiceClient from "./TruSphereVoiceClient.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { TANDEM_THREAD_GROUP } from "../orchestration-v2/threadGroups.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import {
  type DesktopCommand,
  type Ink,
  type MouseButton,
  type MoveSpeedPreset,
  parseCommands,
  type Point,
  type RasterTool,
} from "./Commands.ts";
import * as VoiceTiming from "./VoiceTiming.ts";

/** Claude downscales images past this long edge, so larger frames only cost bytes. */
const MAX_IMAGE_EDGE = 1568;

const GlobalPoint = Schema.Struct({ x: Schema.Number, y: Schema.Number });
const HelperMark = Schema.Struct({
  id: Schema.Int,
  shape: Schema.String,
  points: Schema.Array(GlobalPoint),
  radius: Schema.optional(Schema.Number),
  width: Schema.optional(Schema.Number),
  height: Schema.optional(Schema.Number),
  text: Schema.optional(Schema.String),
  color: Schema.optional(Schema.String),
  fill: Schema.optional(Schema.String),
  background: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
  start: Schema.optional(Schema.Number),
  end: Schema.optional(Schema.Number),
  stroke: Schema.optional(Schema.Number),
  size: Schema.optional(Schema.Number),
  textStyle: Schema.optional(Schema.String),
  font: Schema.optional(Schema.String),
  bold: Schema.optional(Schema.Boolean),
  outline: Schema.optional(Schema.Boolean),
  wrap: Schema.optional(Schema.Number),
  corner: Schema.optional(Schema.Number),
});
const StopReason = Schema.Literals(["escape", "button", "shortcut"]);
export type StopReason = typeof StopReason.Type;
const HelperStop = Schema.Struct({ event: Schema.Literal("stop"), reason: StopReason });
const HelperPrompt = Schema.Struct({
  event: Schema.Literal("prompt"),
  text: Schema.String,
  generation: Schema.optional(Schema.Int),
  revises: Schema.optional(Schema.Boolean),
  interrupt: Schema.optional(Schema.Boolean),
  // For the timing log, on the helper's monotonic clock.
  voiceStart: Schema.optional(Schema.Number),
  voiceEnd: Schema.optional(Schema.Number),
  sentAt: Schema.optional(Schema.Number),
});
const HelperUtterance = Schema.Struct({
  event: Schema.Literal("utterance"),
  id: Schema.String,
  rev: Schema.Int,
  final: Schema.Boolean,
  continuation: Schema.optional(Schema.Boolean),
  interrupt: Schema.optional(Schema.Boolean),
  text: Schema.String,
  generation: Schema.optional(Schema.Int),
  voiceStart: Schema.optional(Schema.Number),
  voiceEnd: Schema.optional(Schema.Number),
  sentAt: Schema.optional(Schema.Number),
  /** As on a transcript; only the cluster call says it here. */
  quietMs: Schema.optionalKey(Schema.Number),
  otherAccount: Schema.optional(Schema.Boolean),
  call: Schema.optional(TandemCallSource.HeardByCall),
});
/** All of the utterance so far, whenever it changes; only while the live session listens. */
const HelperTranscript = Schema.Struct({
  event: Schema.Literal("transcript"),
  id: Schema.String,
  text: Schema.String,
  /** How long the microphone had heard no voice when these words arrived. */
  quietMs: Schema.optionalKey(Schema.Number),
  otherAccount: Schema.optional(Schema.Boolean),
  call: Schema.optional(TandemCallSource.HeardByCall),
});
/** What the microphone does now, whoever changed it; only with the live session. */
const HelperListening = Schema.Struct({
  event: Schema.Literal("listening"),
  state: TandemListeningState,
});
const HelperClosed = Schema.Struct({ event: Schema.Literal("closed") });
const HelperOpened = Schema.Struct({ event: Schema.Literal("opened") });
const HelperHeard = Schema.Struct({ event: Schema.Literal("heard") });
const HelperFrame = Schema.Struct({
  event: Schema.Literal("frame"),
  displayId: Schema.Number,
  tileId: Schema.String,
  frameId: Schema.String,
  rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, w: Schema.Number, h: Schema.Number }),
  width: Schema.Number,
  height: Schema.Number,
  capturedAt: Schema.Number,
  jpeg: Schema.String,
});
const HelperStreamStopped = Schema.Struct({ event: Schema.Literal("stream-stopped") });
/** The listening stream: a changed tile, or its end when the mic goes off. */
export type StreamEvent =
  | { readonly kind: "frame"; readonly frame: ClickFinder.StreamFrame }
  | { readonly kind: "stopped" };
export type UtteranceAckOutcome = "dispatched" | "duplicate" | "superseded" | "dropped";
/** From the pill: the user opening it, a request they typed or said, or closing it, which ends its session. */
export type PillEvent =
  | { readonly kind: "opened" }
  /** `revises`: the pill resent, whole, a request it had sent before the user finished it. */
  | {
      readonly kind: "prompt";
      readonly text: string;
      /** Which of the helper's pill requests this is, counted from 1. */
      readonly generation: number;
      readonly revises?: boolean;
      /** False for a follow-up, which leaves the running batch alone. Defaults to true. */
      readonly interrupt?: boolean;
      readonly timing?: VoiceTiming.PromptTiming;
      /** The live voice call that waits for this request's answer. */
      readonly liveCallId?: string;
      /** What the live session knows about these words that the thread has to. */
      readonly sessionNote?: string;
    }
  | {
      readonly kind: "utterance";
      readonly id: string;
      readonly rev: number;
      readonly final: boolean;
      readonly continuation: boolean;
      /** Whether it ends the running batch. Defaults to not being a continuation. */
      readonly interrupt?: boolean;
      readonly text: string;
      readonly generation: number;
      readonly timing?: VoiceTiming.PromptTiming;
      readonly quietMs?: number;
      readonly otherAccount?: boolean | undefined;
      readonly call?: TandemCallSource.HeardByCall | undefined;
      readonly sessionNote?: string;
    }
  | {
      readonly kind: "transcript";
      readonly id: string;
      readonly text: string;
      readonly quietMs?: number;
      readonly otherAccount?: boolean | undefined;
      readonly call?: TandemCallSource.HeardByCall | undefined;
    }
  | { readonly kind: "call"; readonly said: TandemCallSource.HelperCall }
  | { readonly kind: "listening"; readonly state: TandemListeningState }
  | { readonly kind: "closed" }
  /** The user is still talking into the pill (careful voice only); at most once a second. */
  | { readonly kind: "heard" };
/** Why a batch ended early: a stop, steering, the user taking back the pointer, or the session. */
const BatchStop = Schema.Literals([
  "escape",
  "button",
  "shortcut",
  "steer",
  "user-input",
  "cancelled",
]);
type BatchStop = typeof BatchStop.Type;

const HelperInfo = Schema.Struct({
  displays: Schema.Array(
    Schema.Struct({
      id: Schema.Number,
      x: Schema.Number,
      y: Schema.Number,
      width: Schema.Number,
      height: Schema.Number,
      main: Schema.Boolean,
    }),
  ),
  front: Schema.NullOr(Schema.Struct({ pid: Schema.Number, name: Schema.String })),
  pointer: GlobalPoint,
  accessibility: Schema.Boolean,
  screenRecording: Schema.Boolean,
  ink: Schema.Array(HelperMark),
  heldModifiers: Schema.optional(Schema.Array(Schema.String)),
  monotonicSeconds: Schema.optional(Schema.Number),
  /** How long ago the user last touched the mouse or keyboard. */
  userIdleMs: Schema.optional(Schema.Number),
});
export type HelperInfo = typeof HelperInfo.Type;
type HelperDisplay = HelperInfo["displays"][number];

const HelperActOutput = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      status: Schema.Literals(["done", "failed"]),
      detail: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      ms: Schema.optional(Schema.Number),
      /** The window a click or mark landed in; only while the live session is on. */
      windowId: Schema.optional(Schema.Int),
    }),
  ),
  stopped: Schema.optional(BatchStop),
  /** When the batch first posted input, on the helper's monotonic clock. */
  postedAt: Schema.optional(Schema.Number),
});
export type HelperActOutput = typeof HelperActOutput.Type;

/** One step as the helper runs it: everything in global display points. */
export type HelperStep =
  | Exclude<
      DesktopCommand,
      { readonly kind: "ink" | "raster" | "scroll" | "click" | "move" | "confirm" }
    >
  | {
      readonly kind: "click";
      readonly at: Point | undefined;
      readonly button: MouseButton;
      readonly count: 1 | 2;
    }
  | {
      readonly kind: "move";
      readonly at: Point;
      readonly ms?: number;
      readonly preset?: MoveSpeedPreset;
      readonly speed?: number;
      readonly relativeX?: boolean;
      readonly relativeY?: boolean;
    }
  | {
      readonly kind: "confirm";
      readonly cancel?: boolean;
      readonly seconds: number;
      readonly at: Point;
      readonly label: string;
    }
  | {
      readonly kind: "scroll";
      readonly at: Point | undefined;
      readonly dx: number;
      readonly dy: number;
      readonly pixels?: boolean;
    }
  | {
      readonly kind: "raster";
      readonly tool: RasterTool;
      readonly phase: "stroke" | "continue" | "up";
      readonly points: ReadonlyArray<Point>;
      readonly color?: string;
      readonly size?: number;
      readonly speed?: number;
    }
  | {
      readonly kind: "ink";
      readonly shape: Ink["shape"];
      readonly points: ReadonlyArray<Point>;
      readonly radius?: number;
      readonly width?: number;
      readonly height?: number;
      readonly text?: string;
      readonly color?: string;
      readonly fill?: string;
      readonly background?: string;
      readonly name?: string;
      readonly start?: number;
      readonly end?: number;
      readonly stroke?: number;
      readonly size?: number;
      readonly textStyle?: string;
      readonly font?: string;
      readonly bold?: boolean;
      readonly outline?: boolean;
      readonly wrap?: number;
      readonly corner?: number;
    };

/** Tandem's core tools as the helper names them (docs/internals/23_tandem-core-tools.md). */
export type TandemOp =
  | "read_screen"
  | "act_element"
  | "list_windows"
  | "manage_window"
  | "list_tabs"
  | "manage_tab";
const TANDEM_WRITES: ReadonlySet<TandemOp> = new Set([
  "act_element",
  "manage_window",
  "manage_tab",
]);

export interface Capture {
  /** A JPEG, base64. */
  readonly data: string;
  /** When the screen looked like this, on the helper's monotonic clock. */
  readonly capturedAt?: number | undefined;
}

export interface CaptureOptions {
  readonly rect?: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** A background frame: it neither shows the pill nor keeps it up. */
  readonly quiet?: boolean;
}

/** The macOS boundary: everything that touches the real screen, pointer or keyboard. */
export class MacHelper extends Context.Service<
  MacHelper,
  {
    readonly info: Effect.Effect<HelperInfo, DesktopControlUnavailableError>;
    /** A JPEG of the display, or of `rect` in its points, at `size` pixels. */
    readonly capture: (
      displayId: number,
      size: { readonly width: number; readonly height: number },
      options?: CaptureOptions,
    ) => Effect.Effect<Capture, DesktopControlUnavailableError>;
    /**
     * `generation`: the newest pill request these steps take into account. The helper stops them
     * before the first with `steer` when it has seen a newer one. `allowed` is checked as the
     * steps go out: false answers `cancelled` with nothing done.
     */
    readonly act: (
      steps: ReadonlyArray<HelperStep>,
      generation: number,
      allowed?: Effect.Effect<boolean>,
    ) => Effect.Effect<HelperActOutput, DesktopControlUnavailableError>;
    /** Stops the running batch or write from outside the request lane. */
    readonly cancelAct?: Effect.Effect<void>;
    /** Gives the user's pointer back before the agent's work is over. */
    readonly pointerHome?: Effect.Effect<void, DesktopControlUnavailableError>;
    /** A core tool request; the reply holds `result` or `failure`. */
    readonly extended: (
      op: TandemOp,
      params: Readonly<Record<string, unknown>>,
      allowed?: Effect.Effect<boolean>,
    ) => Effect.Effect<unknown, DesktopControlUnavailableError>;
    /** Ends the helper, which takes its cursor and ink off the screen. */
    readonly stop: Effect.Effect<void>;
    /** The user stopping the agent from the Mac: Escape twice, the pill's Stop, or the shortcut. */
    readonly stops: Stream.Stream<StopReason>;
    readonly prompts: Stream.Stream<PillEvent>;
    /** The helper ended without being asked to, as on a crash. */
    readonly exits: Stream.Stream<void>;
    /** The helper is gone, by itself or ended by the server. */
    readonly gone?: Stream.Stream<void>;
    /** The server ended the helper because it answered wrongly or not at all. */
    readonly lost?: Stream.Stream<void>;
    /** What the helper sends the click finder while the mic is on. */
    readonly frames: Stream.Stream<StreamEvent>;
    /** Frames a second to stream while listening; 0 streams none. */
    readonly stream: (fps: number) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Opens the pill's composer. */
    readonly openLauncher: Effect.Effect<void, DesktopControlUnavailableError>;
    /** The agent's turn, for the pill: working, or over with a last word. */
    readonly status: (
      working: boolean,
      text: string,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** What the pill says while a step is held up; empty goes back to "Thinking". */
    readonly notice: (text: string) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** The answer card under the pill, which Tandem now only clears (empty), as Skydive has none. */
    readonly reply: (text: string) => Effect.Effect<void, DesktopControlUnavailableError>;
    /**
     * A reply in words from tandem_speak_reply: into the agent's open `answer` callout, else a white
     * bubble below the pill. Empty takes it away.
     */
    readonly answer: (text: string) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Reads `text` aloud on the Mac, cutting off what it was saying. */
    readonly speak: (
      text: string,
      turn?: number,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Queues 16-bit mono PCM on the speaker; `first` cuts off what it was saying. */
    readonly play: (
      pcm: Int16Array,
      rate: number,
      first: boolean,
      turn?: number,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Tells when a reply with a `turn` is over; absent where nothing does. */
    readonly replies?: {
      /** Nothing more of it comes; `cut` also silences it. `over` always follows. */
      readonly end: (
        turn: number,
        cut: boolean,
      ) => Effect.Effect<void, DesktopControlUnavailableError>;
      readonly over: Stream.Stream<TandemReplyOver>;
      /** What plays them is gone; absent where that isn't the helper. */
      readonly gone?: Stream.Stream<void>;
    };
    /** The scrollable reader card on the active display; empty text takes it away. */
    readonly reader: (
      input: TandemCards.ReaderInput,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** The live session's cards; absent where the helper can't draw them. */
    readonly cards?: TandemCards.CardSurface;
    /** Whether the pill waits for finished sentences before it sends speech. */
    readonly voice: (
      careful: boolean,
      realtime: boolean,
      provider: TandemVoiceProvider,
      /** The live session listens: the pill sends every change of the transcript. */
      session?: boolean,
      /** The live session reads replies aloud, so its microphone cancels their echo. */
      aloud?: boolean,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** The live voice connection opening and closing. */
    readonly live: Stream.Stream<LiveVoiceBridge.LiveVoiceEvent>;
    /** Connects the pill with a short-lived session from TruSphere. */
    readonly liveSession: (
      grant: TruSphereVoiceSessionGrant,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** No session to be had: the pill listens on the Mac instead and shows why. */
    readonly liveUnavailable: (
      message: string,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Answers a live voice call, which the live model then says. */
    readonly liveResult: (
      callId: string,
      summary: string,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Turns the pill's microphone on or off; undefined when the pill can't be seen to turn it on. */
    readonly listening: (
      on: boolean,
      sleeping?: boolean,
    ) => Effect.Effect<boolean | undefined, DesktopControlUnavailableError>;
    /** Whether the live session's pill asks; absent where there is no pill. */
    readonly sessionPill?: (
      mood: TandemSessionPill.PillMood,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Control-key gestures, from a helper whose pill is drawn elsewhere. */
    readonly controlKeys?: Stream.Stream<TandemControlKey>;
    /**
     * Closes the live session's pill and microphone at once, where they aren't the helper's and so
     * needn't wait for its batch.
     */
    readonly endSession?: Effect.Effect<void>;
    /** For the cluster call, whose connection the helper holds; absent where it can't. */
    readonly call?: (
      line: TandemCallSource.CallLine | TandemCallSource.MicrophoneLine,
    ) => Effect.Effect<void>;
    /** How the agent cursor looks: a TandemCursorStyle and a `#rrggbb` colour. */
    readonly cursor: (
      style: TandemCursorStyle,
      color: string,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** Acknowledges receipt of a real-time utterance revision so the helper stops resending it. */
    readonly ack: (
      id: string,
      rev: number,
      outcome: UtteranceAckOutcome,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
  }
>()("t3/desktopControl/DesktopControl/MacHelper") {}

/** A pill request as its thread received it, `dispatchedAt` in server wall ms. */
export interface Delivery {
  readonly messageId: MessageId;
  readonly dispatchedAt: number;
}

/** Something a task ledger thread or pull request did that the pill's agent should hear about. */
export type TaskPingEvent =
  | {
      readonly kind: "run";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: "completed" | "failed" | "interrupted" | "cancelled";
    }
  | { readonly kind: "request"; readonly threadId: ThreadId; readonly requestId: string }
  | PullRequestSighting;

/** A pull request as a thread's link last saw it. */
export interface PullRequestSighting {
  readonly kind: "pr";
  readonly threadId: ThreadId;
  readonly url: string;
  readonly state: PullRequestState;
  readonly checks: PullRequestChecksState | null;
  readonly updatedAt: string | null;
}

const prPings = (threadId: ThreadId, links: ReadonlyArray<ThreadPullRequestLink>) =>
  links.flatMap((link): ReadonlyArray<PullRequestSighting> =>
    link.snapshot === null || link.source === "stack-dismissed"
      ? []
      : [
          {
            kind: "pr",
            threadId,
            url: link.url,
            state: link.snapshot.state,
            checks: link.snapshot.checksState ?? null,
            updatedAt: link.snapshot.updatedAt,
          },
        ],
  );

const pullRequestStatus = ({ state, checks }: PullRequestSighting) =>
  `${state}:${checks ?? "none"}`;

const pingsOf = (event: OrchestrationV2DomainEvent): ReadonlyArray<TaskPingEvent> => {
  switch (event.type) {
    case "run.updated": {
      const { status, threadId, id } = event.payload;
      return status === "completed" ||
        status === "failed" ||
        status === "interrupted" ||
        status === "cancelled"
        ? [{ kind: "run", threadId, runId: id, status }]
        : [];
    }
    case "runtime-request.updated":
      return event.payload.status === "pending"
        ? [{ kind: "request", threadId: event.threadId, requestId: event.payload.id }]
        : [];
    case "thread.pull-request-synced":
    case "thread.metadata-updated":
      return prPings(event.threadId, event.payload.pullRequests ?? []);
    case "thread.pull-request-link-updated":
      return prPings(event.threadId, [event.payload]);
    default:
      return [];
  }
};

/** A thread's turns, as desktop control needs them: which run is current, and ending it. */
export class Turns extends Context.Service<
  Turns,
  {
    /** The thread's active run, else its latest; null when the thread is gone or unreadable. */
    readonly current: (threadId: ThreadId) => Effect.Effect<{
      readonly run: RunId | null;
      readonly running: boolean;
      /** It has a turn that waits to start, or a question or approval that is open. */
      readonly waits?: boolean;
    } | null>;
    readonly interrupt: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
    /** Asks an agent that waited for the rest of a pill request, which never came, to ask for it. */
    readonly nudge: (threadId: ThreadId) => Effect.Effect<void>;
    /**
     * The user's words to a thread: they steer its running turn, or start its next one. A revision
     * restarts the running turn, which was working from the cut-off request it replaces.
     */
    readonly send: (
      threadId: ThreadId,
      text: string,
      revises?: boolean,
      utterance?: UtteranceRevision,
      sessionNote?: string,
    ) => Effect.Effect<Delivery, DesktopControlUnavailableError>;
    /** When the message came that began the thread's running turn. */
    readonly requestedAt?: (threadId: ThreadId) => Effect.Effect<number | undefined>;
    /** Whether a message sent into a running turn is still waiting for the agent to read it. */
    readonly unread: (threadId: ThreadId, messageId: MessageId) => Effect.Effect<boolean>;
    /** Whether the thread's provider supports steering an active run without interrupting tools. */
    readonly canSteer: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Changes when the thread's agent may have forgotten a tool result; see ContextEpoch. */
    readonly contextEpoch: (threadId: ThreadId) => Effect.Effect<string>;
    /** A new thread in the scratch project for the user's request, with `like`'s model if set. */
    readonly launch: (
      text: string,
      like: ThreadId | undefined,
      utterance?: UtteranceRevision,
      sessionNote?: string,
    ) => Effect.Effect<Delivery & { readonly threadId: ThreadId }, DesktopControlUnavailableError>;
    /** The thread's title; null when it is gone or archived. */
    readonly titleOf: (threadId: ThreadId) => Effect.Effect<string | null>;
    /** The pill's thread, kept across server restarts. */
    readonly savedSession: Effect.Effect<ThreadId | undefined>;
    readonly saveSession: (threadId: ThreadId | undefined) => Effect.Effect<void>;
    /** A system note to a thread: it steers the running turn, or starts the next one. */
    readonly ping: (threadId: ThreadId, text: string) => Effect.Effect<void>;
    /** Finished runs, pending requests and pull request changes, on every thread. */
    readonly pings: Stream.Stream<TaskPingEvent>;
    /** The pull requests these threads link now, as last synced. */
    readonly linkedPullRequests: (
      threadIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<PullRequestSighting>>;
    /** Every change of every run's status. */
    readonly runs: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: OrchestrationV2RunStatus;
    }>;
    /** Every assistant message as it streams: the whole text so far. */
    readonly answers: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly runId: RunId | null;
      readonly text: string;
    }>;
  }
>()("t3/desktopControl/DesktopControl/Turns") {}

const isWaiting = (text: string) => ["…", "..."].includes(text.trim());
/** The start of a streaming reply that can still become "...". */
const mayWait = (text: string) => ["", ".", ".."].includes(text.trim());

const VOICE_PREVIEW = "Hi, this is how I'll sound when I read my replies to you.";

const utteranceMessageId = (utterance: UtteranceRevision) =>
  MessageId.make(
    `${utterance.final ? TANDEM_MESSAGE_ID_PREFIX : TANDEM_DRAFT_MESSAGE_ID_PREFIX}${utterance.id}:${utterance.byCall === true ? "call-" : ""}${utterance.rev}`,
  );

const utteranceCommandId = (utterance: UtteranceRevision) =>
  CommandId.make(
    `${utterance.final ? TANDEM_MESSAGE_ID_PREFIX : TANDEM_DRAFT_MESSAGE_ID_PREFIX}${utterance.id}:${utterance.byCall === true ? "call-" : ""}${utterance.rev}`,
  );

const CLARIFY =
  "[Nothing more came from the Tandem pill. If you still can't act on what I said, call tandem_speak_reply to ask me in one short sentence for what you need. If you can act now, do.]";

const makeTurns = Effect.fn("Turns.make")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const ledger = yield* TandemTaskLedger.TandemTaskLedger;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const sessionFile = path.join(stateDir, "tandem-pill-thread");
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const couldNot = (what: string) => () =>
    unavailable(`The Hub could not ${what} the request from the pill.`);
  const patient = settings.getSettings.pipe(
    Effect.map((current) => current.desktopControlCarefulVoice),
    Effect.orElseSucceed(() => false),
  );
  // Pill threads work in the background: snoozed, so they never notify. Each message wakes one.
  const snooze = Effect.fn("Turns.snooze")(function* (threadId: ThreadId) {
    yield* threads
      .dispatch({
        type: "thread.snooze",
        commandId: CommandId.make(`desktop-pill:snooze:${yield* random.uuidV4()}`),
        threadId,
        snoozedUntil: INDEFINITE_SNOOZE_UNTIL,
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Desktop control could not snooze the pill's thread", {
            threadId,
            cause,
          }),
        ),
      );
  });
  const notify = Effect.fn("Turns.notify")(function* (
    threadId: ThreadId,
    text: string,
    kind: "tandem-nudge" | "tandem-ping",
  ) {
    const shell = yield* shellOf(threadId);
    if (shell === null) return;
    const id = yield* random.uuidV4().pipe(Effect.orDie);
    yield* threads
      .sendToThread({
        projectId: shell.projectId,
        commandId: CommandId.make(`${kind}:${id}`),
        threadId,
        messageId: MessageId.make(`${kind}:${id}`),
        text,
        attachments: [],
        mode: "auto",
        createdBy: kind === "tandem-ping" ? "system" : "user",
        creationSource: "server",
      })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Desktop control could not send a note to the pill's thread", {
            threadId,
            cause,
          }),
        ),
      );
    yield* snooze(threadId);
  });
  return Turns.of({
    current: Effect.fn("Turns.current")(function* (threadId) {
      const shell = yield* shellOf(threadId);
      return shell === null
        ? null
        : {
            run: shell.activeRunId ?? shell.latestRunId,
            running: shell.activeRunId !== null,
            waits: shell.status === "queued" || shell.pendingRuntimeRequest !== null,
          };
    }),
    requestedAt: Effect.fn("Turns.requestedAt")(function* (threadId) {
      const run = (yield* shellOf(threadId))?.activeRunId ?? null;
      if (run === null) return undefined;
      const { runs } = yield* threads
        .getThreadRecords(threadId, ["runs"], { runIds: [run] })
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      const requestedAt = runs[0]?.requestedAt;
      return requestedAt && DateTime.toEpochMillis(requestedAt);
    }),
    titleOf: Effect.fn("Turns.titleOf")(function* (threadId) {
      const shell = yield* shellOf(threadId);
      return shell === null || shell.archivedAt !== null ? null : shell.title;
    }),
    savedSession: fs.readFileString(sessionFile).pipe(
      Effect.map((text) => (text.trim() === "" ? undefined : ThreadId.make(text.trim()))),
      Effect.orElseSucceed(() => undefined),
    ),
    saveSession: Effect.fn("Turns.saveSession")(function* (threadId) {
      yield* (
        threadId === undefined
          ? fs.remove(sessionFile, { force: true })
          : writeFileStringAtomically({ filePath: sessionFile, contents: threadId })
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.catch((cause) =>
          Effect.logWarning("Desktop control could not save the pill's thread", { cause }),
        ),
      );
    }),
    send: Effect.fn("Turns.send")(function* (threadId, text, revises, utterance, sessionNote) {
      const shell = yield* shellOf(threadId);
      if (shell === null) return yield* couldNot("send")();
      const id = yield* random.uuidV4().pipe(Effect.mapError(couldNot("send")));
      const messageId =
        utterance === undefined
          ? MessageId.make(`${TANDEM_MESSAGE_ID_PREFIX}${id}`)
          : utteranceMessageId(utterance);
      const firstCommandId =
        utterance === undefined
          ? CommandId.make(`desktop-pill:${id}`)
          : utteranceCommandId(utterance);
      const dispatch = (mode: "auto" | "restart") =>
        Effect.fnUntraced(function* (commandId: CommandId) {
          yield* threads.sendToThread({
            projectId: shell.projectId,
            commandId,
            threadId,
            messageId,
            ...pillMessage({
              text,
              utterance,
              revises,
              sessionNote,
              tasks: yield* ledger.summaryForPrompt,
            }),
            attachments: [],
            mode,
            createdBy: "user",
            creationSource: "server",
          });
        });
      // Real-time revisions never restart; careful revisions restart if active.
      yield* (
        utterance === undefined && revises === true && shell.activeRunId !== null
          ? sendOnce(threads, threadId, firstCommandId, dispatch("restart"), dispatch("auto"))
          : sendOnce(threads, threadId, firstCommandId, dispatch("auto"))
      ).pipe(Effect.mapError(couldNot("send")));
      const delivery = { messageId, dispatchedAt: yield* Clock.currentTimeMillis };
      yield* snooze(threadId);
      return delivery;
    }),
    canSteer: Effect.fn("Turns.canSteer")(function* (threadId) {
      const projection = yield* threads
        .getThreadRecords(threadId, ["providerSessions"])
        .pipe(Effect.orElseSucceed(() => null));
      const latestSession = projection?.providerSessions.at(-1);
      if (latestSession === undefined) return true;
      const turns = latestSession.capabilities.turns;
      return turns.supportsActiveSteering === true && turns.activeSteeringInterruptsTools !== true;
    }),
    contextEpoch: Effect.fn("Turns.contextEpoch")(function* (threadId) {
      return yield* contextEpoch(threads, threadId);
    }),
    unread: Effect.fn("Turns.unread")(function* (threadId, messageId) {
      if (
        yield* threads.hasUnreadSteer(threadId, messageId).pipe(Effect.orElseSucceed(() => false))
      ) {
        return true;
      }
      const projection = yield* threads
        .getThreadRecords(threadId, ["messages", "runs", "providerTurns"], {
          messageIds: [messageId],
          runForMessageId: messageId,
        })
        .pipe(Effect.orElseSucceed(() => null));
      if (projection === null) return false;
      const message = projection.messages.find((candidate) => candidate.id === messageId);
      if (message === undefined || message.runId === null) return false;
      const run = projection.runs.find((candidate) => candidate.id === message.runId);
      if (run === undefined) return false;
      // Queued requests (non-steerable providers or next-turn restarts) wait behind the active run.
      if (run.status === "queued") return true;
      // In-place restarts create a new root node whose provider turn starts only after the old one stops.
      if (run.status === "running" && message.nodeId !== null) {
        const turnsForNode = projection.providerTurns.filter(
          (turn) => turn.nodeId === message.nodeId,
        );
        if (turnsForNode.every((turn) => turn.status === "pending")) {
          return true;
        }
      }
      return false;
    }),
    launch: Effect.fn("Turns.launch")(function* (text, like, utterance, sessionNote) {
      const { projectId } = yield* folders.ensureScratchProject.pipe(
        Effect.mapError(couldNot("start a thread for")),
      );
      const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
      const latest =
        like ??
        (yield* threads.listProjectThreads({ includeSubagents: false }).pipe(
          Effect.map((all) => all[0]?.id),
          Effect.orElseSucceed(() => undefined),
        ));
      const model = latest === undefined ? null : yield* shellOf(latest);
      const modelSelection =
        current?.desktopControlPlannerModelSelection ??
        current?.defaultModelSelection ??
        model?.modelSelection;
      if (modelSelection === undefined) {
        return yield* unavailable(
          "Start a thread in The Hub once so the pill knows which model to use.",
        );
      }
      const id = yield* random.uuidV4();
      const careful = yield* patient;
      const realtime = current?.desktopControlRealtimeVoice === true;
      const rules = pillRules(
        careful,
        current?.tandemAnswerOnScreen === true,
        realtime,
        current?.tandemTaskLedgerEnabled === true
          ? { summary: yield* ledger.summaryForPrompt }
          : undefined,
        current?.tandemRoutinesEnabled === true,
      );
      const messageId =
        utterance === undefined
          ? MessageId.make(`${TANDEM_MESSAGE_ID_PREFIX}${id}`)
          : utteranceMessageId(utterance);
      const commandId =
        utterance === undefined
          ? CommandId.make(`desktop-pill:${id}`)
          : utteranceCommandId(utterance);
      const launched = yield* launches
        .launch({
          commandId,
          projectId,
          title: text.slice(0, 80),
          generateTitle: true,
          modelSelection,
          runtimeMode: model?.runtimeMode ?? "full-access",
          interactionMode: "default",
          // Kept together in the sidebar, apart from the user's own threads.
          group: TANDEM_THREAD_GROUP,
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId,
            ...pillMessage({ text, utterance, sessionNote, rules }),
            attachments: [],
          },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(couldNot("start a thread for")));
      const dispatchedAt = yield* Clock.currentTimeMillis;
      yield* snooze(launched.threadId);
      return { threadId: launched.threadId, messageId, dispatchedAt };
    }),
    runs: orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.created" || event.type === "run.updated"),
      Stream.map(({ payload }) => ({
        threadId: payload.threadId,
        runId: payload.id,
        status: payload.status,
      })),
      Stream.catchCause(() => Stream.empty),
    ),
    answers: orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "message.updated"),
      Stream.map((event) => event.payload),
      Stream.filter((message) => message.role === "assistant"),
      Stream.map(({ threadId, runId, text }) => ({ threadId, runId, text })),
      Stream.catchCause(() => Stream.empty),
    ),
    interrupt: Effect.fn("Turns.interrupt")(function* (threadId, reason) {
      const shell = yield* shellOf(threadId);
      if (shell === null) return;
      yield* threads
        .interruptThread({
          projectId: shell.projectId,
          threadId,
          commandId: CommandId.make(
            `desktop-control:stop:${threadId}:${yield* Clock.currentTimeMillis}`,
          ),
          reason,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Desktop control could not stop the thread", { threadId, cause }),
          ),
        );
    }),
    nudge: Effect.fn("Turns.nudge")(function* (threadId) {
      yield* notify(threadId, CLARIFY, "tandem-nudge");
    }),
    ping: Effect.fn("Turns.ping")(function* (threadId, text) {
      yield* notify(threadId, text, "tandem-ping");
    }),
    pings: orchestrator.streamReactorEvents("lifecycle").pipe(
      Stream.flatMap((event) => Stream.fromIterable(pingsOf(event))),
      // The live session hears of its bubbles itself.
      Stream.filterEffect(({ threadId }) =>
        threads.listBubbleThreadIds().pipe(
          Effect.map((bubbles) => !bubbles.includes(threadId)),
          Effect.orElseSucceed(() => true),
        ),
      ),
      Stream.catchCause(() => Stream.empty),
    ),
    linkedPullRequests: Effect.fn("Turns.linkedPullRequests")(function* (threadIds) {
      if (threadIds.length === 0) return [];
      const snapshot = yield* threads
        .getShellSnapshot({ threadIds: threadIds.map((id) => ThreadId.make(id)) })
        .pipe(Effect.orElseSucceed(() => null));
      return (snapshot?.threads ?? []).flatMap((shell) =>
        prPings(shell.id, shell.pullRequests ?? []),
      );
    }),
  });
});

/** The thread whose agent is calling, which a stop interrupts. */
export interface Caller {
  readonly threadId?: ThreadId | undefined;
}

export interface DesktopSnapshot {
  /** Index into the displays, 0 being the main one. */
  readonly display: number;
  /** A JPEG, base64. */
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

export class DesktopControl extends Context.Service<
  DesktopControl,
  {
    readonly observe: (
      input: { readonly display?: number | undefined },
      caller: Caller,
    ) => Effect.Effect<DesktopObserveResult, DesktopControlError>;
    /** One display's frame for a file, under `observe`'s rules but without its turn notes. */
    readonly snapshot: (
      input: { readonly display?: number | undefined },
      caller: Caller,
    ) => Effect.Effect<DesktopSnapshot, DesktopControlError>;
    readonly act: (
      input: { readonly display?: number | undefined; readonly commands: string },
      caller: Caller,
    ) => Effect.Effect<DesktopActResult, DesktopControlError>;
    /**
     * A core tool request under the same rules as observe and act: Tandem on, the user has not
     * stopped this turn. `screenshot` adds a frame of the result's `activeDisplay`.
     */
    readonly extended: (
      op: TandemOp,
      params: Readonly<Record<string, unknown>>,
      caller: Caller,
      options?: { readonly screenshot?: boolean },
    ) => Effect.Effect<unknown, DesktopControlError>;
    /** A short reply in the pill, read aloud when asked; the only words the pill ever shows. */
    readonly speakReply: (
      input: TandemSpeakReplyInput,
      caller: Caller,
    ) => Effect.Effect<TandemSpeakReplyResult, DesktopControlError>;
    /** tandem_voice: whether and how Tandem reads its replies aloud. */
    readonly voice: (
      input: TandemVoiceInput,
    ) => Effect.Effect<TandemVoiceState, DesktopControlUnavailableError>;
    readonly voiceState: Effect.Effect<TandemVoiceState>;
    /** Speaks a sample in the given or saved voice, for Settings. */
    readonly previewVoice: (
      input: TandemVoicePreviewInput,
    ) => Effect.Effect<TandemVoicePreviewResult, DesktopControlError>;
    /** Turns the pill's microphone on or off, always visibly. */
    readonly setListening: (
      on: boolean,
      caller: Caller,
      /** With `on`: rest until called back. Only the live session can. */
      sleeping?: boolean,
    ) => Effect.Effect<TandemListeningResult, DesktopControlError>;
    /**
     * Makes a thread the one the pill talks to, until the pill closes. The thread it leaves keeps
     * working, so this also gets the pill away from a busy thread.
     */
    readonly useThread: (
      threadId: ThreadId | undefined,
    ) => Effect.Effect<TandemUseThreadResult, DesktopControlError>;
    /** The thread the pill talks to, or last talked to since the server started. */
    readonly pillThread: Effect.Effect<ThreadId | undefined>;
    /** Opens the pill's composer on the Mac, for The Hub's own button. */
    readonly openLauncher: Effect.Effect<void, DesktopControlError>;
    /** Puts a long answer in the reader card; empty text dismisses it. */
    readonly show: (
      input: TandemShowInput,
      caller: Caller,
    ) => Effect.Effect<TandemShowResult, DesktopControlError>;
    /** Sends a system alert to the active Tandem pill thread, if one is open. */
    readonly pingPill: (text: string) => Effect.Effect<void>;
  }
>()("t3/desktopControl/DesktopControl") {}

const unavailable = (reason: string) => new DesktopControlUnavailableError({ reason });

/** The reader card's limit, as the tool's input describes it. */
const READER_MAX_CHARS = 16_000;
/** How many delivered pings and watched pull requests are remembered. */
const PING_MEMORY = 500;

const bounded = <K, V>(all: ReadonlyMap<K, V>, key: K, value: V) => {
  const next = new Map(all).set(key, value);
  if (next.size > PING_MEMORY) next.delete(next.keys().next().value!);
  return next;
};

const imageSize = (display: { readonly width: number; readonly height: number }) => {
  const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(display.width, display.height));
  return {
    scale,
    width: Math.round(display.width * scale),
    height: Math.round(display.height * scale),
  };
};

const DETAILS: Readonly<Record<string, string>> = {
  "no-such-app": "No app by that name. Use the name shown in the Dock or the Applications folder.",
  "no-such-mark": "No mark with that id or name is on screen.",
  "hotkey-off":
    "That system shortcut is turned off or has no keys. The user can set it in System Settings > Keyboard > Keyboard Shortcuts; press its keys directly instead.",
};

const usesInput = (command: DesktopCommand) =>
  command.kind !== "ink" &&
  command.kind !== "raster" &&
  command.kind !== "clear" &&
  command.kind !== "pill" &&
  command.kind !== "confirm" &&
  command.kind !== "speed" &&
  command.kind !== "angle";

const describedOf = (command: DesktopCommand) =>
  (command.kind === "click" || command.kind === "move") &&
  command.at !== undefined &&
  "description" in command.at
    ? command.at.description
    : undefined;

const FRAME_INTERVAL = Duration.seconds(1);
/** A frame this new, with nothing done since, is the screen as it is. */
const FRESH_FRAME_MS = 1200;
/** Frames run while the pill is open, and stop this long after the agent's last desktop call. */
const STREAM_IDLE_MS = 20_000;
/** Above this shrink, as on a 5K super-ultrawide, a description is found again on a closer look. */
const ZOOM_ABOVE_SHRINK = 2.5;
/** Focused crop around the first-pass point when zooming in on a heavily shrunk display or retry. */
const ZOOM_CROP_WIDTH = 800;
const ZOOM_CROP_HEIGHT = 600;

const STOPPED: Readonly<Record<StopReason, string>> = {
  escape: "The user pressed Escape twice",
  button: "The user pressed Stop",
  shortcut: "The user pressed Control-Option-Escape",
};

/** A pill request stopped the batch; it is the thread's next message. */
const STOPPED_THIS_TURN =
  "The user stopped Tandem for this turn. Don't use it again until they send a new message.";
const TURN_ENDED = "This turn was stopped, which stopped these actions.";
const STEERED =
  "The user sent you a new request from the Tandem pill, which stopped these actions. It's the next message in this thread: read it and follow it.";
const USER_INTERRUPTED =
  "Blocked or interrupted by user input. Earlier commands may already have taken effect; check a fresh screenshot before continuing.";

const CANCELLED =
  "The user changed what they want, which stopped these actions. Earlier commands may already have taken effect.";

/** The pill's last word for a run that ended; the work ending says enough when it completed. */
const FINISHED: Partial<Record<OrchestrationV2RunStatus, string>> = {
  completed: "",
  interrupted: "Stopped",
  cancelled: "Stopped",
  rolled_back: "Stopped",
  failed: "Failed",
};
/** What a live voice call hears when its run ends without a reply in words, by the pill's word. */
const LIVE_FINISHED: Readonly<Record<string, string>> = {
  "": "Done.",
  Stopped: "Stopped.",
  Failed: "The Tandem agent failed.",
};
/** Restart a helper that ended on its own after this long. */
const HELPER_RESTART = Duration.seconds(1);
/** Quiet from the pill, after a turn that waited for more, before the agent is asked to clarify. */
const CLARIFY_AFTER = Duration.seconds(4);

const WithId = Schema.Struct({ id: Schema.Number });
const hasDisplays = Schema.is(
  Schema.Struct({
    result: Schema.Struct({ activeDisplay: WithId, displays: Schema.Array(WithId) }),
  }),
);
/** Adds the number the desktop tools know each display by, which is not macOS's id. */
const withDisplayIndexes = (reply: unknown, displays: HelperInfo["displays"]): unknown => {
  if (!hasDisplays(reply)) return reply;
  const indexed = (display: typeof WithId.Type) => {
    const index = displays.findIndex(({ id }) => id === display.id);
    return index === -1 ? display : { ...display, index };
  };
  const { result } = reply;
  return {
    result: {
      ...result,
      activeDisplay: indexed(result.activeDisplay),
      displays: result.displays.map(indexed),
    },
  };
};

const decodeActiveDisplay = Schema.decodeUnknownOption(
  Schema.Struct({
    result: Schema.Struct({ activeDisplay: Schema.Struct({ id: Schema.Number }) }),
  }),
);

export const make = Effect.fn("DesktopControl.make")(function* () {
  const helper = yield* MacHelper;
  const record = yield* TandemTelemetry.recorder;
  const finder = yield* ClickFinder.ClickFinder;
  const turns = yield* Turns;
  const layerScope = yield* Effect.scope;
  const settings = yield* ServerSettingsService;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const ledger = yield* TandemTaskLedger.TandemTaskLedger;
  const ledgerOn = settings.getSettings.pipe(
    Effect.map((current) => current.tandemTaskLedgerEnabled),
    Effect.orElseSucceed(() => false),
  );
  const permissionHolder =
    config.mode === "desktop"
      ? INSTALL_IDENTITY.productName
      : "the app that started The Hub server (for example your terminal)";

  // While the pill is open, its requests go to one thread; closing it ends that. The thread is kept
  // on disk, so a restart, which closes nothing, carries on in it.
  const restored = yield* turns.savedSession;
  const session = yield* Ref.make(restored);
  const setSession = Effect.fn("DesktopControl.setSession")(function* (
    threadId: ThreadId | undefined,
  ) {
    const before = yield* Ref.getAndSet(session, threadId);
    if (before !== threadId) yield* turns.saveSession(threadId);
    return before;
  });
  // The last thread the pill spoke to, kept after it closes, and the last to use the desktop. Any
  // thread can be the second, so it decides only whom a stop reaches, never where requests go.
  const pillThread = yield* Ref.make(restored);
  const desktopThread = yield* Ref.make<ThreadId | undefined>(undefined);
  // Per stopped thread, the run the user stopped.
  const stopped = yield* Ref.make(new Map<ThreadId, RunId | null>());
  // Per thread, how often the user stopped it. A new run clears `stopped` but never this.
  const stopCounts = yield* Ref.make(new Map<ThreadId, number>());

  // A batch belongs to the newest pill request its agent had read when it called. `routed` is the
  // newest request that has gone to its thread; `requests` is the last one each thread was sent.
  // Both track the current helper process and reset when it stops or restarts.
  const routed = yield* Ref.make(0);
  const requests = yield* Ref.make(
    new Map<ThreadId, { readonly messageId: MessageId; readonly generation: number }>(),
  );
  type UtteranceEvent = Extract<PillEvent, { readonly kind: "utterance" }>;
  const utterances = yield* Ref.make(
    new Map<
      string,
      {
        readonly threadId: ThreadId;
        readonly newest: TandemReading.Counted;
        readonly final: boolean;
      }
    >(),
  );
  /** Whether the thread has this version, or a newer or the finished one of whoever counted it. */
  const hasVersion = (event: UtteranceEvent) =>
    Effect.map(Ref.get(utterances), (all) => {
      const existing = all.get(event.id);
      if (existing === undefined) return false;
      const [is, { by }] = TandemReading.counted(existing.newest, event);
      return is !== "newer" || (existing.final && by === existing.newest.by);
    });
  const delivered = yield* Ref.make(
    new Map<
      ThreadId,
      { readonly utteranceId: string; readonly rev: number; readonly final: boolean }
    >(),
  );
  const pendingUtterances = yield* Ref.make(new Map<string, UtteranceEvent>());
  const inFlightUtterances = yield* Ref.make(new Set<string>());
  const voiceClient = yield* Effect.serviceOption(TruSphereVoiceClient.TruSphereVoiceClient);
  const live = Option.isSome(voiceClient)
    ? yield* LiveVoiceBridge.makeLiveVoiceBridge(voiceClient.value)
    : undefined;
  // What tandem_speak_reply already answered for a caller's key, until the pill's session ends.
  const spokenReplies = yield* Ref.make(new Map<string, TandemSpeakReplyResult>());
  const tandemVoice = yield* TandemVoice.TandemVoice;
  const replyVoice = yield* makeReplyVoice({
    speaker: tandemVoice.speaker,
    kokoro: tandemVoice.kokoro,
    play: helper.play,
    speak: helper.speak,
  });
  const resetGenerations = Ref.set(routed, 0).pipe(
    Effect.andThen(Ref.set(requests, new Map())),
    Effect.andThen(Ref.set(utterances, new Map())),
    Effect.andThen(Ref.set(delivered, new Map())),
    Effect.andThen(Ref.set(pendingUtterances, new Map())),
    Effect.andThen(Ref.set(inFlightUtterances, new Set())),
    Effect.andThen(Ref.set(spokenReplies, new Map())),
  );

  // A stop ends the agent's turn. Its later calls in that turn are refused, so a model that keeps
  // going anyway cannot touch the desktop again until the user sends a new message.
  const stopThread = Effect.fn("DesktopControl.stopThread")(function* (
    threadId: ThreadId,
    reason: StopReason,
    /** The live session ends a bubble's turns itself, as those that wait must go first. */
    isBubble = false,
  ) {
    const current = yield* turns.current(threadId);
    if (current === null) return;
    yield* Ref.update(stopped, (map) => new Map(map).set(threadId, current.run));
    yield* Ref.update(stopCounts, (map) =>
      new Map(map).set(threadId, (map.get(threadId) ?? 0) + 1),
    );
    yield* Ref.update(delivered, (all) => {
      if (!all.has(threadId)) return all;
      const next = new Map(all);
      next.delete(threadId);
      return next;
    });
    if (!current.running || isBubble) return;
    yield* turns.interrupt(threadId, `${STOPPED[reason]}, which stops Tandem`);
  });
  const liveSession = yield* Effect.serviceOption(TandemSession.TandemSession);
  const approvals = yield* Effect.serviceOption(TandemApprovals.TandemApprovals);
  const placed =
    helper.cards !== undefined && Option.isSome(liveSession)
      ? yield* TandemCards.make({
          surface: helper.cards,
          session: liveSession.value,
          reader: helper.reader,
          ...(Option.isSome(approvals)
            ? { shown: approvals.value.shown, declined: approvals.value.declined }
            : {}),
        })
      : undefined;
  /** Where the live session's words go; without it they stay on and under the pill. */
  const cardsNow = Effect.gen(function* () {
    return placed !== undefined && Option.isSome(liveSession) && (yield* liveSession.value.on)
      ? placed
      : undefined;
  });
  const isBubble = (threadId: ThreadId | undefined) =>
    threadId === undefined || Option.isNone(liveSession)
      ? Effect.succeed(false)
      : Effect.map(liveSession.value.board, ({ bubbles }) =>
          bubbles.some((bubble) => bubble.threadId === threadId),
        );
  const replyTurns = yield* TandemReplyTurns.make({
    voice: replyVoice,
    player: helper.replies,
    wanted: Effect.fn("DesktopControl.wantsReply")(function* (reply) {
      if ((yield* cardsNow) === undefined) return false;
      return !reply.isBubble || (yield* isBubble(reply.threadId));
    }),
    card: (text, threadId) =>
      Effect.flatMap(cardsNow, (cards) => cards?.answer(text, threadId) ?? Effect.void),
  });
  if (Option.isSome(liveSession)) {
    /** The threads of bubbles that wait for a yes. */
    const asking = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
    yield* liveSession.value.boards.pipe(
      Stream.runForEach(({ bubbles }) =>
        Effect.gen(function* () {
          const now = new Set(
            bubbles.flatMap((bubble) =>
              bubble.threadId !== null && TandemBoardLogic.asksUser(bubble)
                ? [bubble.threadId]
                : [],
            ),
          );
          const before = yield* Ref.getAndSet(asking, now);
          yield* Effect.forEach(
            [...before].filter((threadId) => !now.has(threadId)),
            replyTurns.answered,
            { discard: true },
          );
          yield* Effect.forEach(
            [...now].filter((threadId) => !before.has(threadId)),
            replyTurns.asked,
            { discard: true },
          );
        }),
      ),
      Effect.forkScoped,
    );
  }
  const isLive = Option.isSome(liveSession) ? liveSession.value.on : Effect.succeed(false);
  const screenTurns = yield* TandemTurns.make(helper, isLive);
  const onStop = Effect.fn("DesktopControl.onStop")(function* (reason: StopReason, live: boolean) {
    if (live) yield* replyTurns.stop;
    const session = Option.getOrUndefined(liveSession);
    const board = session === undefined ? undefined : yield* session.board;
    yield* record("tandem.stop", {
      how: reason,
      bubbles: board?.bubbles.filter(
        (bubble) => TandemBoardLogic.isOwned(bubble) && bubble.state !== "landed",
      ).length,
    });
    const bubbles = session === undefined ? [] : yield* session.workingThreads;
    const threads = new Set([
      yield* Ref.get(pillThread),
      yield* Ref.get(desktopThread),
      ...bubbles,
    ]);
    const stopThreads = Effect.forEach(
      threads,
      (threadId) =>
        threadId === undefined
          ? Effect.void
          : stopThread(threadId, reason, bubbles.includes(threadId)),
      { discard: true, concurrency: live ? "unbounded" : 1 },
    );
    // Side by side: the session can wait for a decision to end, and Stop never does.
    yield* Effect.all([session?.stop ?? Effect.void, stopThreads], {
      concurrency: "unbounded",
      discard: true,
    });
  });
  yield* helper.stops.pipe(
    Stream.runForEach((reason) =>
      Effect.flatMap(isLive, (live) =>
        // Each counts as it comes, though ending a turn can take as long as its provider does.
        live
          ? Effect.forkIn(onStop(reason, true), layerScope, { startImmediately: true })
          : onStop(reason, false),
      ),
    ),
    Effect.forkScoped,
  );

  // While desktop control is on, the helper runs, so the pill and its shortcuts are always there.
  const wanted = settings.getSettings.pipe(
    Effect.map((current) => desktopControlRunsOn(platform) && current.enableDesktopControl),
    Effect.orElseSucceed(() => false),
  );
  // Starting the helper and telling it how to listen and look; it forgets on a restart, so this
  // runs then too.
  const keep = Effect.gen(function* () {
    if (placed !== undefined && (yield* cardsNow) === undefined) yield* placed.reset;
    if (!(yield* wanted)) {
      yield* resetGenerations;
      yield* helper.stop;
      return yield* finder.endStream;
    }
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    yield* (
      current?.tandemLiveSession === true && Option.isSome(liveSession)
        ? helper.voice(false, true, "apple", true, current.tandemVoiceReplies)
        : helper.voice(
            current?.desktopControlCarefulVoice === true,
            current?.desktopControlRealtimeVoice === true,
            current?.desktopControlVoiceProvider ?? "apple",
          )
    ).pipe(Effect.ignore);
    const streamFps = (yield* finder.streams) ? (current?.desktopControlStreamFps ?? 0) : 0;
    yield* helper.stream(streamFps).pipe(Effect.ignore);
    if (streamFps === 0) yield* finder.endStream;
    yield* helper
      .cursor(
        current?.tandemCursorStyle ?? "named",
        current?.tandemCursorColor ?? TANDEM_CURSOR_DEFAULT_COLOR,
      )
      .pipe(Effect.ignore);
  });
  yield* keep.pipe(Effect.forkScoped);
  yield* settings.streamChanges.pipe(
    Stream.map((current) =>
      [
        current.enableDesktopControl,
        current.desktopControlCarefulVoice,
        current.desktopControlRealtimeVoice,
        current.desktopControlVoiceProvider,
        current.tandemLiveSession,
        current.tandemVoiceReplies,
        current.desktopControlClickFinderUrl,
        current.desktopControlClickFinderViaTruSphere,
        current.desktopControlStreamFps,
        current.tandemCursorStyle,
        current.tandemCursorColor,
      ].join(":"),
    ),
    Stream.changes,
    Stream.runForEach(() => keep),
    Effect.forkScoped,
  );
  if (helper.endSession !== undefined) {
    // `keep` can be waiting for a batch, and off has to turn the microphone off now.
    const { endSession } = helper;
    yield* settings.streamChanges.pipe(
      Stream.map((current) => current.enableDesktopControl && current.tandemLiveSession),
      Stream.filter((on) => !on),
      Stream.runForEach(() => endSession),
      Effect.forkScoped,
    );
  }
  const restart = resetGenerations.pipe(
    Effect.andThen(placed?.reset ?? Effect.void),
    Effect.andThen(live?.reset ?? Effect.void),
    Effect.andThen(finder.endStream),
    Effect.andThen(Effect.sleep(HELPER_RESTART)),
    Effect.andThen(keep),
  );
  yield* helper.exits.pipe(
    Stream.runForEach(() => restart),
    Effect.forkScoped,
  );
  if (helper.lost !== undefined && Option.isSome(liveSession)) {
    // Without the session, the next request starts a helper, as it always has.
    const { on } = liveSession.value;
    yield* helper.lost.pipe(
      Stream.runForEach(() => Effect.flatMap(on, (session) => (session ? restart : Effect.void))),
      Effect.forkScoped,
    );
  }

  // Forked so a slow upload holds back neither later tiles nor the wipe when the mic goes off;
  // started at once so they reach the click finder's bookkeeping in order.
  yield* helper.frames.pipe(
    Stream.runForEach((event) =>
      Effect.forkIn(
        event.kind === "frame" ? finder.upload(event.frame) : finder.endStream,
        layerScope,
        { startImmediately: true },
      ),
    ),
    Effect.forkScoped,
  );

  // The pill shows its thread's turn. Only changes reach the helper, which queues behind a batch.
  const shown = yield* Ref.make<string | undefined>(undefined);
  const show = Effect.fn("DesktopControl.show")(function* (working: boolean, text: string) {
    const key = `${working}:${text}`;
    if ((yield* Ref.getAndSet(shown, key)) === key || !(yield* wanted)) return;
    yield* helper.status(working, text).pipe(Effect.ignore);
  });
  const voiceTiming = yield* VoiceTiming.make();
  // What the pill says it is working on: the latest request, so a revision visibly replaces it.
  const title = yield* Ref.make("");
  // Threads the pill has spoken to, and the rules each was last sent, in which epoch of its context.
  // No epoch: the thread's first message carried them, before there was one to name.
  const pillThreads = yield* Ref.make(
    new Map<ThreadId, { readonly rules: string; readonly epoch?: string } | undefined>(),
  );
  const currentRules = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const summary =
      current?.tandemTaskLedgerEnabled === true ? yield* ledger.summaryForPrompt : undefined;
    return pillRules(
      current?.desktopControlCarefulVoice === true,
      current?.tandemAnswerOnScreen === true,
      current?.desktopControlRealtimeVoice === true,
      current?.tandemTaskLedgerEnabled === true ? { summary } : undefined,
      current?.tandemRoutinesEnabled === true,
    );
  });
  const joinPill = Effect.fn("DesktopControl.joinPill")(function* (
    threadId: ThreadId,
    launched: boolean,
  ) {
    if ((yield* Ref.get(pillThreads)).has(threadId)) return;
    const state = launched ? { rules: yield* currentRules } : undefined;
    yield* Ref.update(pillThreads, (all) => new Map(all).set(threadId, state));
  });
  const rulesFor = Effect.fn("DesktopControl.rulesFor")(function* (caller: Caller) {
    const threadId = caller.threadId;
    if (threadId === undefined) return {};
    const seen = yield* Ref.get(pillThreads);
    if (!seen.has(threadId)) return {};
    const rules = yield* currentRules;
    const epoch = yield* turns.contextEpoch(threadId);
    const last = seen.get(threadId);
    yield* Ref.update(pillThreads, (all) => new Map(all).set(threadId, { rules, epoch }));
    return last?.rules === rules && (last.epoch ?? epoch) === epoch ? {} : { tandemRules: rules };
  });
  // A turn that only waited for the rest of the request ends with nothing on the pill, not "Done".
  // If the rest doesn't come and the user has stopped talking, the agent is asked to clarify, once
  // per wait: a new request or a reply in words ends the wait. `run` is the one that last said "…".
  interface Wait {
    readonly run: RunId | null;
    readonly asked: boolean;
  }
  const waiting = yield* Ref.make(new Map<ThreadId, Wait>());
  const setWait = (threadId: ThreadId, next: (wait: Wait | undefined) => Wait | undefined) =>
    Ref.update(waiting, (all) => {
      const before = all.get(threadId);
      const after = next(before);
      if (after === before) return all;
      const changed = new Map(all);
      if (after === undefined) changed.delete(threadId);
      else changed.set(threadId, after);
      return changed;
    });
  const lastHeard = yield* Ref.make(0);
  const heard = Ref.update(lastHeard, (n) => n + 1);
  const askLater = Effect.fn("DesktopControl.askLater")(function* (threadId: ThreadId) {
    const mark = yield* Ref.updateAndGet(lastHeard, (n) => n + 1);
    yield* Effect.gen(function* () {
      yield* Effect.sleep(CLARIFY_AFTER);
      if ((yield* Ref.get(lastHeard)) !== mark) return;
      if ((yield* Ref.get(session)) !== threadId) return;
      const wait = (yield* Ref.get(waiting)).get(threadId);
      if (wait === undefined || wait.asked) return;
      yield* setWait(threadId, () => ({ ...wait, asked: true }));
      yield* turns.nudge(threadId);
    }).pipe(Effect.forkIn(layerScope));
  });
  // A live voice call waits for one answer. A run that ends without tandem_speak_reply gives it.
  const settleLiveCalls = Effect.fn("DesktopControl.settleLiveCalls")(function* (
    threadId: ThreadId,
    summary: string,
  ) {
    if (live === undefined) return;
    if ((yield* turns.current(threadId))?.running === true) return;
    for (;;) {
      const call = yield* live.resolveHandoff(threadId, summary);
      if (call === null) return;
      yield* helper.liveResult(call.callId, call.summary).pipe(Effect.ignore);
    }
  });
  const startLive = Effect.fn("DesktopControl.startLive")(function* (resumptionHandle?: string) {
    if (live === undefined) return yield* helper.liveUnavailable("Using this Mac's voice");
    yield* live
      .startSession(
        "gemini_live",
        resumptionHandle === undefined ? undefined : { resumptionHandle },
      )
      .pipe(
        Effect.matchEffect({
          onSuccess: helper.liveSession,
          onFailure: (error) =>
            Effect.logWarning("Live voice could not start", { code: error.code }).pipe(
              Effect.andThen(helper.liveUnavailable("Using this Mac's voice")),
            ),
        }),
      );
  });
  // Each on its own fiber: TruSphere may take seconds, and the pill's requests must not wait for it.
  yield* helper.live.pipe(
    Stream.runForEach((event) =>
      (event.kind === "start"
        ? startLive(event.resumptionHandle).pipe(Effect.ignore)
        : (live?.reportUsage(event.sessionId, event.usage) ?? Effect.void)
      ).pipe(Effect.forkIn(layerScope)),
    ),
    Effect.forkScoped,
  );
  const isRealtime = settings.getSettings.pipe(
    Effect.map((current) => current.desktopControlRealtimeVoice === true),
    Effect.orElseSucceed(() => false),
  );
  /** Calls at work in a thread, by the run that made them. */
  const calls = new Set<{
    readonly threadId: ThreadId;
    readonly run: RunId | null | undefined;
    readonly ended: Deferred.Deferred<never, DesktopControlUnavailableError>;
  }>();
  const endCalls = (threadId: ThreadId, runId: RunId) =>
    Effect.forEach(
      [...calls].filter((call) => call.threadId === threadId && call.run === runId),
      (call) => Deferred.fail(call.ended, unavailable(TURN_ENDED)),
      { discard: true },
    );
  /** Not every provider cancels a tool call when its turn is stopped, so the turn's end does it. */
  const whileTurnLasts = <A, E, R>(caller: Caller, effect: Effect.Effect<A, E, R>) => {
    const { threadId } = caller;
    if (threadId === undefined) return effect;
    return Effect.gen(function* () {
      const ended = yield* Deferred.make<never, DesktopControlUnavailableError>();
      const run = (yield* turns.current(threadId))?.run;
      const call = { threadId, run, ended };
      return yield* Effect.acquireUseRelease(
        Effect.sync(() => calls.add(call)),
        () => Effect.raceFirst(effect, Deferred.await(ended)),
        () => Effect.sync(() => calls.delete(call)),
      );
    });
  };
  yield* turns.runs.pipe(
    Stream.runForEach(({ threadId, runId, status }) =>
      Effect.gen(function* () {
        const word = FINISHED[status];
        if (status === "interrupted" || status === "cancelled") yield* endCalls(threadId, runId);
        // A run that ended without saying "…" itself, as with tools only, isn't waiting.
        if (word !== undefined) {
          yield* setWait(threadId, (wait) => (wait?.run === runId ? wait : undefined));
          const asking = status === "completed" && (yield* Ref.get(waiting)).has(threadId);
          yield* settleLiveCalls(
            threadId,
            asking
              ? "Not clear yet. Ask the user what they want."
              : (LIVE_FINISHED[word] ?? "Done."),
          );
        }
        const onPill =
          threadId === (yield* Ref.get(pillThread)) ||
          ((yield* Ref.get(session)) === undefined && threadId === (yield* Ref.get(desktopThread)));
        if (!onPill) return;
        const realtime = yield* isRealtime;
        if (word === undefined) return yield* show(true, (yield* Ref.get(title)) || "Thinking");
        if (Option.isSome(liveSession)) yield* liveSession.value.turnEnded ?? Effect.void;
        if (realtime) {
          const state = (yield* Ref.get(delivered)).get(threadId);
          // A run that only saw drafts is not the end of the request.
          if (state !== undefined && !state.final) return yield* show(false, "");
          yield* show(false, word);
          yield* voiceTiming.flushThread(threadId);
          return;
        }
        const quiet = status === "completed" && (yield* Ref.get(waiting)).has(threadId);
        yield* show(false, word);
        if (quiet) yield* askLater(threadId);
        else yield* voiceTiming.flushThread(threadId);
      }),
    ),
    Effect.forkScoped,
  );

  // The agent's chat text stays in its thread; only tandem_speak_reply reaches the pill. It is read
  // here for "…", which says the agent waits for the rest of the request.
  yield* turns.answers.pipe(
    Stream.runForEach(({ threadId, runId, text }) =>
      Effect.gen(function* () {
        if (yield* isRealtime) return;
        yield* setWait(threadId, (wait) =>
          mayWait(text) || (isWaiting(text) && wait?.run === runId)
            ? wait
            : isWaiting(text)
              ? { run: runId, asked: wait?.asked ?? false }
              : undefined,
        );
      }),
    ),
    Effect.forkScoped,
  );
  // Completion pings: what the ledger's threads and pull requests do reaches the pill's thread.
  const pinged = yield* Ref.make(new Map<string, true>());
  const pullRequests = yield* Ref.make(new Map<string, string>());
  const onPing = Effect.fn("DesktopControl.onPing")(function* (event: TaskPingEvent) {
    const board =
      Option.isSome(liveSession) && (yield* liveSession.value.on) ? liveSession.value : undefined;
    const target = yield* Ref.get(session);
    if (board === undefined && (target === undefined || event.threadId === target)) return;
    if (!(yield* wanted)) return;
    const byThread = yield* ledger.tasksForThread(event.threadId);
    const byUrl = event.kind === "pr" ? yield* ledger.tasksForPrUrl(event.url) : [];
    const tasks = [...new Map([...byThread, ...byUrl].map((task) => [task.id, task])).values()];
    if (tasks.length === 0) return;
    let key: string;
    let what: string;
    let news: string;
    if (event.kind === "run") {
      key = `run:${event.runId}:${event.status}`;
      news = event.status === "completed" ? "Finished" : "Ended";
      what = `thread ${event.threadId} ${event.status === "completed" ? "finished" : event.status}`;
    } else if (event.kind === "request") {
      key = `request:${event.requestId}`;
      news = "Needs you";
      what = `thread ${event.threadId} is waiting for an answer or approval`;
    } else {
      const now = pullRequestStatus(event);
      const before = (yield* Ref.get(pullRequests)).get(event.url);
      yield* Ref.update(pullRequests, (all) => bounded(all, event.url, now));
      // A first sighting is news only if the pull request already needs attention.
      if (before === now) return;
      if (before === undefined && (event.state !== "open" || event.checks !== "failing")) return;
      key = `pr:${event.url}:${now}:${event.updatedAt ?? ""}`;
      news = event.state === "open" ? "PR changed" : `PR ${event.state}`;
      what = `pull request ${event.url} is ${event.state}${
        event.checks === null ? "" : `, checks ${event.checks}`
      }`;
    }
    const fresh: Array<(typeof tasks)[number]> = [];
    for (const task of tasks) {
      const delivery = `${task.id}|${key}`;
      if ((yield* Ref.get(pinged)).has(delivery)) continue;
      yield* Ref.update(pinged, (all) => bounded(all, delivery, true as const));
      fresh.push(task);
    }
    if (fresh.length === 0) return;
    if (board !== undefined) {
      for (const task of fresh) {
        yield* board.taskNews({ task, threadId: event.threadId, status: news, finding: what });
      }
      return;
    }
    if (target === undefined) return;
    yield* turns.ping(
      target,
      `[Tandem task ping] ${what}. Tasks: ${fresh.map((task) => task.id).join(", ")}. Check it, update the task with tandem_update_task, and tell me briefly.`,
    );
  });
  // One metadata event repeats every pull request its thread has, so what they were before a restart
  // is read first; otherwise each of them looks new.
  yield* ledger.list({ limit: 50 }).pipe(
    Effect.flatMap(({ tasks }) =>
      turns.linkedPullRequests([...new Set(tasks.flatMap((task) => task.threadIds))]),
    ),
    Effect.flatMap((links) =>
      Ref.update(pullRequests, (all) =>
        links.reduce((seen, link) => bounded(seen, link.url, pullRequestStatus(link)), all),
      ),
    ),
    // The ledger is off, so nothing pings until it is turned on.
    Effect.ignore,
    Effect.andThen(turns.pings.pipe(Stream.runForEach(onPing))),
    Effect.forkScoped,
  );

  const showAnswer = Effect.fn("DesktopControl.showAnswer")(function* (
    input: TandemShowInput,
    caller: Caller,
  ) {
    if (!(yield* ledgerOn)) {
      return yield* unavailable(
        "The reader card is turned off with the Tandem task ledger. Ask the user to turn it on in The Hub's Settings → Tandem, or give the answer as your reply.",
      );
    }
    if (input.text.length > READER_MAX_CHARS) {
      return yield* unavailable(
        `The text is ${input.text.length} characters and the reader card holds ${READER_MAX_CHARS}. Summarize or shorten it, then call tandem_show_answer again.`,
      );
    }
    const dismiss = input.text.trim() === "";
    const heading = input.title.trim();
    if (!dismiss && heading === "") {
      return yield* unavailable(
        "The reader card needs a title. Call tandem_show_answer again with a short, non-empty title.",
      );
    }
    yield* ready;
    const id =
      input.id ??
      (input.idempotencyKey === undefined
        ? `answer-${yield* Clock.currentTimeMillis}`
        : `answer-${input.idempotencyKey}`);
    const reader = { id, title: heading, text: dismiss ? "" : input.text };
    const cards = yield* cardsNow;
    yield* cards === undefined ? helper.reader(reader) : cards.reader(reader, caller.threadId);
    return { shown: !dismiss, id };
  }, TandemTaskLedger.logged("tandem_show_answer"));

  const generationOf = Effect.fn("DesktopControl.generationOf")(function* (caller: Caller) {
    const newest = yield* Ref.get(routed);
    if (caller.threadId === undefined) return newest;
    const request = (yield* Ref.get(requests)).get(caller.threadId);
    if (request === undefined) return newest;
    const unread = yield* turns.unread(caller.threadId, request.messageId);
    return unread ? request.generation - 1 : newest;
  });
  const onPrompt = Effect.fn("DesktopControl.onPrompt")(function* ({
    text,
    generation,
    revises,
    interrupt,
    timing,
    liveCallId,
    sessionNote,
  }: Extract<PillEvent, { readonly kind: "prompt" }>) {
    const receivedAt = timing?.receivedAt ?? (yield* Clock.currentTimeMillis);
    // The pill names the request it works on, so a revision visibly replaces the one before.
    yield* Ref.set(title, pillTitle(text));
    const target = yield* Ref.get(session);
    if (target !== undefined) yield* setWait(target, () => undefined);
    const sent =
      target === undefined
        ? undefined
        : yield* turns.send(target, text, revises === true, undefined, sessionNote).pipe(
            Effect.map((delivery) => ({ ...delivery, threadId: target })),
            Effect.orElseSucceed(() => undefined),
          );
    // A follow-up that doesn't interrupt never holds back the batch chosen before it.
    if (target !== undefined && sent !== undefined && interrupt !== false) {
      yield* Ref.update(requests, (all) =>
        new Map(all).set(target, { messageId: sent.messageId, generation }),
      );
    }
    const deliveredResult = yield* (
      (
        sent !== undefined && target !== undefined
          ? Effect.succeed(sent)
          : turns.launch(text, yield* Ref.get(pillThread), undefined, sessionNote)
      )
        // Also when it could not be sent: no agent will read it, so no batch waits for it.
        .pipe(Effect.ensuring(Ref.set(routed, generation)))
    );
    const { threadId } = deliveredResult;
    yield* voiceTiming.dispatched({
      ...deliveredResult,
      revises: revises === true,
      timing: { ...timing, receivedAt },
    });
    if (liveCallId !== undefined) yield* live?.registerHandoff(liveCallId, threadId) ?? Effect.void;
    yield* setSession(threadId);
    yield* Ref.update(delivered, (all) => {
      if (!all.has(threadId)) return all;
      const next = new Map(all);
      next.delete(threadId);
      return next;
    });
    yield* joinPill(threadId, sent === undefined);
    yield* Ref.set(pillThread, threadId);
    yield* show(true, (yield* Ref.get(title)) || "Thinking");
  });

  const ackUtterance = (id: string, rev: number, outcome: UtteranceAckOutcome) =>
    helper.ack(id, rev, outcome).pipe(Effect.ignore);
  /** What became of words meant for the pill's thread. `spokenAt`: when the last of them was said. */
  const settleUtterance = Effect.fn("DesktopControl.settleUtterance")(function* (
    { id, rev, final }: UtteranceEvent,
    outcome: UtteranceAckOutcome,
    spokenAt?: number,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* record("tandem.request.delivered", {
      outcome,
      final,
      ms: spokenAt === undefined ? undefined : now - spokenAt,
    });
    yield* ackUtterance(id, rev, outcome);
  });

  const dispatchUtterance = Effect.fn("DesktopControl.dispatchUtterance")(function* (
    event: UtteranceEvent,
  ) {
    const existing = (yield* Ref.get(utterances)).get(event.id);
    if (yield* hasVersion(event)) {
      yield* settleUtterance(event, "duplicate");
      return;
    }
    const receivedAt = event.timing?.receivedAt ?? (yield* Clock.currentTimeMillis);
    // An utterance stays pinned to the thread its first revision went to.
    const target = existing?.threadId ?? (yield* Ref.get(session));
    if (!event.final && target !== undefined && !(yield* turns.canSteer(target))) {
      yield* Ref.update(routed, (n) => Math.max(n, event.generation));
      yield* settleUtterance(event, "dropped");
      return;
    }
    yield* Ref.set(title, pillTitle(event.text));
    if (target !== undefined) yield* setWait(target, () => undefined);
    const revision: UtteranceRevision = {
      id: event.id,
      rev: event.rev,
      final: event.final,
      ...(event.call === undefined ? {} : { byCall: true }),
    };
    const sent =
      target === undefined
        ? undefined
        : yield* turns.send(target, event.text, false, revision, event.sessionNote).pipe(
            Effect.map((delivery) => ({ ...delivery, threadId: target })),
            Effect.orElseSucceed(() => undefined),
          );
    if (target !== undefined && sent !== undefined && (event.interrupt ?? !event.continuation)) {
      yield* Ref.update(requests, (all) =>
        new Map(all).set(target, { messageId: sent.messageId, generation: event.generation }),
      );
    }
    const deliveredResult = yield* (
      sent !== undefined && target !== undefined
        ? Effect.succeed(sent)
        : turns
            .launch(event.text, yield* Ref.get(pillThread), revision, event.sessionNote)
            .pipe(
              Effect.tapError(() =>
                record("tandem.request.delivered", { outcome: "failed", final: event.final }),
              ),
            )
    ).pipe(Effect.ensuring(Ref.update(routed, (n) => Math.max(n, event.generation))));
    const { threadId } = deliveredResult;
    yield* Ref.update(utterances, (all) =>
      new Map(all).set(event.id, {
        threadId,
        newest: TandemReading.counted(existing?.newest, event)[1],
        final: event.final,
      }),
    );
    yield* Ref.update(delivered, (all) =>
      new Map(all).set(threadId, { utteranceId: event.id, rev: event.rev, final: event.final }),
    );
    yield* voiceTiming.dispatched({
      ...deliveredResult,
      revises: event.rev > 1,
      timing: {
        ...event.timing,
        receivedAt,
        utteranceId: event.id,
        rev: event.rev,
        final: event.final,
      },
    });
    yield* setSession(threadId);
    yield* joinPill(threadId, sent === undefined);
    yield* Ref.set(pillThread, threadId);
    yield* show(true, (yield* Ref.get(title)) || "Listening");
    const spokenAt = event.quietMs === undefined ? undefined : receivedAt - event.quietMs;
    yield* settleUtterance(event, "dispatched", spokenAt);
  });

  const onUtterance = Effect.fn("DesktopControl.onUtterance")(function* (event: UtteranceEvent) {
    if (yield* hasVersion(event)) {
      yield* settleUtterance(event, "duplicate");
      return;
    }
    const alreadyInFlight = yield* Ref.modify(inFlightUtterances, (active) => {
      if (active.has(event.id)) return [true, active] as const;
      const next = new Set(active);
      next.add(event.id);
      return [false, next] as const;
    });
    if (alreadyInFlight) {
      // Keep at most one pending revision per utterance; supersede any older queued one.
      type ReplaceResult =
        | { readonly kind: "duplicate" }
        | { readonly kind: "replaced"; readonly previous: UtteranceEvent | undefined };
      const replaced = yield* Ref.modify(
        pendingUtterances,
        (all): readonly [ReplaceResult, Map<string, UtteranceEvent>] => {
          const previous = all.get(event.id);
          if (previous !== undefined) {
            const [, last] = TandemReading.counted(undefined, previous);
            if (TandemReading.counted(last, event)[0] !== "newer") {
              return [{ kind: "duplicate" }, all];
            }
          }
          const next = new Map(all).set(event.id, event);
          return [{ kind: "replaced", previous }, next];
        },
      );
      if (replaced.kind === "duplicate") {
        yield* settleUtterance(event, "duplicate");
      } else if (replaced.previous !== undefined) {
        yield* settleUtterance(replaced.previous, "superseded");
      }
      return;
    }
    yield* Effect.gen(function* () {
      let next: UtteranceEvent | undefined = event;
      while (next !== undefined) {
        yield* dispatchUtterance(next);
        next = yield* Ref.modify(pendingUtterances, (all) => {
          const queued = all.get(event.id);
          if (queued === undefined) return [undefined, all] as const;
          const remaining = new Map(all);
          remaining.delete(event.id);
          return [queued, remaining] as const;
        });
      }
    }).pipe(
      Effect.ensuring(
        Ref.update(inFlightUtterances, (active) => {
          const next = new Set(active);
          next.delete(event.id);
          return next;
        }),
      ),
    );
  });

  const stopCountOf = (caller: Caller) =>
    Ref.get(stopCounts).pipe(
      Effect.map((all) => (caller.threadId === undefined ? 0 : (all.get(caller.threadId) ?? 0))),
    );

  /** Lets a call in, and answers how often its thread had been stopped, for `stillAdmitted`. */
  const admit = Effect.fn("DesktopControl.admit")(function* (caller: Caller) {
    const stops = yield* stopCountOf(caller);
    const threadId = caller.threadId;
    if (threadId === undefined) return stops;
    const map = yield* Ref.get(stopped);
    if (map.has(threadId)) {
      const current = yield* turns.current(threadId);
      if (current !== null && current.run === map.get(threadId)) {
        return yield* unavailable(STOPPED_THIS_TURN);
      }
      yield* Ref.update(stopped, (all) => {
        const next = new Map(all);
        next.delete(threadId);
        return next;
      });
    }
    yield* Ref.set(desktopThread, threadId);
    return stops;
  });

  /** Fails when the user stopped Tandem since `admit` let this call in, even if a new run began. */
  const stillAdmitted = Effect.fn("DesktopControl.stillAdmitted")(function* (
    caller: Caller,
    stops: number,
  ) {
    if ((yield* stopCountOf(caller)) === stops) return;
    return yield* unavailable(STOPPED_THIS_TURN);
  });

  const ready = Effect.gen(function* () {
    if (!desktopControlRunsOn(platform)) {
      return yield* unavailable(
        "Desktop control works only when The Hub server runs on macOS or Windows.",
      );
    }
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(() => unavailable("Could not read The Hub's settings.")),
    );
    if (!current.enableDesktopControl) {
      yield* helper.stop;
      return yield* unavailable(
        "Tandem is turned off in The Hub Settings > Labs. Ask the user to turn it on.",
      );
    }
    return yield* helper.info;
  });

  const noScreenRecording = () =>
    unavailable(
      `macOS has not given ${permissionHolder} Screen Recording access. Ask the user to allow it in System Settings > Privacy & Security > Screen & System Audio Recording, then restart it.`,
    );

  const displayOf = (displays: ReadonlyArray<HelperDisplay>, p: Point) =>
    displays.findIndex(
      (d) => p.x >= d.x && p.y >= d.y && p.x < d.x + d.width && p.y < d.y + d.height,
    );

  const pickDisplay = (info: HelperInfo, index: number | undefined) => {
    const resolved =
      index ??
      (() => {
        const underPointer = displayOf(info.displays, info.pointer);
        return underPointer === -1 ? 0 : underPointer;
      })();
    const chosen = info.displays[resolved];
    return chosen === undefined
      ? Effect.fail(
          unavailable(`No display ${index}. There are ${info.displays.length}, from 0 (main).`),
        )
      : Effect.succeed({ index: resolved, display: chosen });
  };

  // Marks are stored in global points; the agent reads them in the pixels of the display they're on.
  const inkInPixels = (info: HelperInfo): ReadonlyArray<DesktopInk> =>
    info.ink.flatMap((mark) => {
      const index = displayOf(info.displays, mark.points[0] ?? { x: -1e9, y: -1e9 });
      const display = info.displays[index];
      if (display === undefined) return [];
      const { scale } = imageSize(display);
      const px = (p: Point) => ({
        x: Math.floor((p.x - display.x) * scale),
        y: Math.floor((p.y - display.y) * scale),
      });
      return [
        {
          id: `#${mark.id}`,
          shape: mark.shape,
          display: index,
          points: mark.points.map(px),
          ...(mark.radius === undefined ? {} : { radius: Math.round(mark.radius * scale) }),
          ...(mark.width === undefined ? {} : { width: Math.round(mark.width * scale) }),
          ...(mark.height === undefined ? {} : { height: Math.round(mark.height * scale) }),
          ...(mark.text === undefined ? {} : { text: mark.text }),
          ...(mark.color === undefined ? {} : { color: mark.color }),
          ...(mark.fill === undefined ? {} : { fill: mark.fill }),
          ...(mark.background === undefined ? {} : { background: mark.background }),
          ...(mark.name === undefined ? {} : { name: mark.name }),
          ...(mark.start === undefined ? {} : { start: mark.start }),
          ...(mark.end === undefined ? {} : { end: mark.end }),
          ...(mark.textStyle === undefined ? {} : { textStyle: mark.textStyle }),
          ...(mark.font === undefined ? {} : { font: mark.font }),
          ...(mark.bold === undefined ? {} : { bold: mark.bold }),
          ...(mark.outline === undefined ? {} : { outline: mark.outline }),
          ...Object.fromEntries(
            (["stroke", "size", "wrap", "corner"] as const).flatMap((key) =>
              mark[key] === undefined ? [] : [[key, Math.round(mark[key] * scale)]],
            ),
          ),
        },
      ];
    });

  // Frames: the agent and the click finder see the same JPEG. While an agent works and a click
  // finder is set, a frame of its display is taken every second and read ahead by the click
  // finder, so a description click usually finds its frame taken and cached already.
  interface Shot extends ClickFinder.Frame, Capture {
    readonly displayId: number;
    readonly takenAt: number;
  }
  const latest = yield* Ref.make<Shot | undefined>(undefined);
  const lastAction = yield* Ref.make(0);
  /** Batches and writes running now: the screen is changing until they end. */
  const acting = yield* Ref.make(0);
  /** Runs something that changes the screen, so a frame from before or during it is out of date. */
  const changingScreen = <A, E, R>(action: Effect.Effect<A, E, R>) => {
    const mark = Clock.currentTimeMillis.pipe(Effect.flatMap((now) => Ref.set(lastAction, now)));
    return Effect.acquireUseRelease(
      Ref.update(acting, (count) => count + 1).pipe(Effect.andThen(mark)),
      () => action,
      () => mark.pipe(Effect.andThen(Ref.update(acting, (count) => count - 1))),
    );
  };
  const lastSinglePassLocate = yield* Ref.make<
    { readonly displayId: number; readonly description: string; readonly data: string } | undefined
  >(undefined);
  const lastCall = yield* Ref.make(0);
  const streamed = yield* Ref.make<HelperDisplay | undefined>(undefined);
  const streaming = yield* Ref.make(false);
  const pillOpen = yield* Ref.make(false);

  const lastPrefetched = yield* Ref.make<string | undefined>(undefined);

  /** Tiles the click finder holds of the display, unless something has acted on the screen since. */
  const freshTiles = Effect.fn("DesktopControl.freshTiles")(function* (display: HelperDisplay) {
    const acted = yield* Ref.get(lastAction);
    return (yield* finder.tiles(display.id)).filter((tile) => tile.takenAt > acted);
  });
  const coversDisplay =
    (display: HelperDisplay) =>
    ({ rect }: ClickFinder.CachedTile) =>
      rect.w >= display.width && rect.h >= display.height;

  const shoot = Effect.fn("DesktopControl.shoot")(function* (
    display: HelperDisplay,
    quiet: boolean,
  ) {
    const size = imageSize(display);
    const { data, capturedAt } = yield* helper.capture(display.id, size, { quiet });
    const shot: Shot = {
      data,
      capturedAt,
      width: size.width,
      height: size.height,
      displayId: display.id,
      takenAt: yield* Clock.currentTimeMillis,
    };
    yield* Ref.set(latest, shot);
    // Read ahead whichever image a click would ask about, so that one is in the prefix cache.
    const source = (yield* freshTiles(display)).find(coversDisplay(display)) ?? shot;
    const key = "data" in source ? source.data : source.frameId;
    if ((yield* Ref.getAndSet(lastPrefetched, key)) !== key) {
      yield* Effect.forkIn(finder.prefetch(source), layerScope);
    }
    return shot;
  });

  /** The newest frame of the display when nothing has acted since; otherwise a new one. */
  const frameOf = Effect.fn("DesktopControl.frameOf")(function* (display: HelperDisplay) {
    const shot = yield* Ref.get(latest);
    const acted = yield* Ref.get(lastAction);
    const now = yield* Clock.currentTimeMillis;
    if (
      shot !== undefined &&
      shot.displayId === display.id &&
      shot.takenAt > acted &&
      now - shot.takenAt < FRESH_FRAME_MS
    ) {
      return shot;
    }
    return yield* shoot(display, false);
  });

  const stream: Effect.Effect<void> = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(FRAME_INTERVAL);
      const idle = (yield* Clock.currentTimeMillis) - (yield* Ref.get(lastCall));
      const display = yield* Ref.get(streamed);
      if ((idle > STREAM_IDLE_MS && !(yield* Ref.get(pillOpen))) || display === undefined) return;
      yield* shoot(display, true);
    }
  }).pipe(Effect.ignore, Effect.ensuring(Ref.set(streaming, false)));

  const touch = Effect.fn("DesktopControl.touch")(function* (display: HelperDisplay) {
    yield* Ref.set(lastCall, yield* Clock.currentTimeMillis);
    yield* Ref.set(streamed, display);
    if (!(yield* finder.configured)) return;
    if (!(yield* Ref.getAndSet(streaming, true))) yield* Effect.forkIn(stream, layerScope);
  });

  // An open pill means a request about the screen is coming: frames start now, of the display
  // the pointer is on, so the agent's first look and the click finder's first read are ready.
  const watchScreen = Effect.fn("DesktopControl.watchScreen")(function* () {
    yield* Ref.set(pillOpen, true);
    const info = yield* ready;
    // It can have closed while the helper was busy.
    if (!info.screenRecording || !(yield* Ref.get(pillOpen))) return;
    const index = displayOf(info.displays, info.pointer);
    const display = info.displays[index === -1 ? 0 : index];
    if (display === undefined) return;
    yield* Ref.set(streamed, display);
    yield* shoot(display, true);
    if (!(yield* Ref.getAndSet(streaming, true))) yield* Effect.forkIn(stream, layerScope);
  });
  const onPill = (event: PillEvent) =>
    (event.kind === "opened"
      ? watchScreen().pipe(Effect.ignore)
      : event.kind === "transcript" || event.kind === "listening" || event.kind === "call"
        ? Effect.void
        : event.kind === "heard"
          ? Effect.gen(function* () {
              // Still talking: the countdown to a question starts over.
              const current = yield* Ref.get(session);
              if (current !== undefined && (yield* Ref.get(waiting)).has(current)) {
                yield* askLater(current);
              } else {
                yield* heard;
              }
            })
          : event.kind === "closed"
            ? Ref.set(pillOpen, false).pipe(
                Effect.andThen(
                  setSession(undefined).pipe(
                    Effect.flatMap((closedThread) =>
                      closedThread === undefined
                        ? Effect.void
                        : Ref.update(delivered, (all) => {
                            if (!all.has(closedThread)) return all;
                            const next = new Map(all);
                            next.delete(closedThread);
                            return next;
                          }),
                    ),
                  ),
                ),
                Effect.andThen(Ref.set(spokenReplies, new Map())),
                Effect.andThen(heard),
                Effect.andThen(voiceTiming.flush),
              )
            : event.kind === "utterance"
              ? heard.pipe(Effect.andThen(onUtterance(event)))
              : heard.pipe(Effect.andThen(onPrompt(event)))
    ).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Desktop control could not take the pill's request", {
          reason: error.reason,
        }).pipe(
          Effect.andThen(
            event.kind === "prompt" && event.liveCallId !== undefined
              ? helper
                  .liveResult(event.liveCallId, "That didn't reach the Tandem agent.")
                  .pipe(Effect.ignore)
              : Effect.void,
          ),
          Effect.andThen(show(false, "Couldn't send")),
          Effect.andThen(cardsNow),
          Effect.flatMap((cards) => cards?.notice(error.reason) ?? Effect.void),
        ),
      ),
    );
  /** Words on their way to the pill's thread, which can be one that is still being made. */
  const handing = yield* Ref.make(0);
  const sessionPill = yield* TandemSessionPill.make({
    show,
    screen: helper.info.pipe(
      Effect.map(({ front }) => (front === null ? undefined : `Front app: ${front.name}`)),
      Effect.orElseSucceed(() => undefined),
    ),
    watch: watchScreen().pipe(Effect.ignore),
    listen: helper.listening,
    mood: helper.sessionPill ?? (() => Effect.void),
    reply: Effect.fnUntraced(function* (text, subjectChanged) {
      if (subjectChanged) yield* (yield* cardsNow)?.subjectChanged ?? Effect.void;
      yield* speakReply({ text }, {}).pipe(Effect.ignore);
    }),
    reached: (event) =>
      Ref.update(routed, (n) => Math.max(n, event.generation)).pipe(
        Effect.andThen(
          event.kind === "utterance"
            ? ackUtterance(event.id, event.rev, "dispatched")
            : Effect.void,
        ),
      ),
    toThread: Effect.fnUntraced(function* (text, sessionNote) {
      yield* Ref.update(handing, (count) => count + 1);
      yield* onPill({
        kind: "prompt",
        text,
        generation: yield* Ref.get(routed),
        ...(sessionNote === undefined ? {} : { sessionNote }),
      }).pipe(Effect.ensuring(Ref.update(handing, (count) => count - 1)));
    }),
    thread: {
      isFree: Effect.gen(function* () {
        if ((yield* Ref.get(handing)) > 0) return false;
        const target = yield* Ref.get(session);
        if (target === undefined) return true;
        if ((yield* Ref.get(waiting)).has(target)) return false;
        const current = yield* turns.current(target);
        return current === null || !(current.running || current.waits === true);
      }),
      id: Ref.get(pillThread),
    },
    call: helper.call && { send: helper.call, gone: helper.gone ?? helper.exits },
  });
  yield* helper.prompts.pipe(
    Stream.runForEach((event) =>
      sessionPill === undefined
        ? onPill(event)
        : Effect.flatMap(sessionPill.take(event), (taken) =>
            taken ? Effect.void : Effect.flatMap(sessionPill.passOn(event), onPill),
          ),
    ),
    Effect.forkScoped,
  );

  interface Seeker {
    readonly caller: Caller;
    /** From `admit`. */
    readonly stops: number;
    /** Set for a move: TruSphere gets screenshots for clicks only. */
    readonly directOnly: boolean;
  }

  /** Asks the click finder, and has the pill say so when other people's clicks hold this one up. */
  const find = Effect.fn("DesktopControl.find")(function* (
    frame: ClickFinder.Frame,
    description: string,
    seeker: Seeker,
  ) {
    const admitted = stillAdmitted(seeker.caller, seeker.stops);
    yield* admitted;
    let told = false;
    // Once the user has stopped Tandem, a notice would only bring its pill back.
    const cards = yield* cardsNow;
    const notice = (text: string) =>
      admitted.pipe(Effect.andThen(cards?.notice(text) ?? helper.notice(text)), Effect.ignore);
    return yield* finder
      .locate(
        frame,
        description,
        (people) => {
          told = true;
          return notice(`${people} people clicking, slower than usual`);
        },
        seeker.directOnly,
      )
      .pipe(Effect.ensuring(Effect.suspend(() => (told ? notice("") : Effect.void))));
  });

  /** A description to global points, and when the frame it was found on was taken: once on the frame, then zoomed in when shrunk past 2.5x or on an unchanged retry. */
  const locateOnce = Effect.fn("DesktopControl.locateOnce")(function* (
    display: HelperDisplay,
    description: string,
    seeker: Seeker,
  ) {
    const { threadId } = seeker.caller;
    yield* stillAdmitted(seeker.caller, seeker.stops);
    // Tiles the click finder already holds save a capture and an upload.
    const tiles = yield* freshTiles(display);
    const observed = (capturedAt: number | undefined) =>
      threadId !== undefined && capturedAt !== undefined
        ? voiceTiming.observed(threadId, capturedAt)
        : Effect.void;
    const onTile = Effect.fn("DesktopControl.locateOnTile")(function* (
      tile: ClickFinder.CachedTile | undefined,
    ) {
      if (tile === undefined) return undefined;
      const found = Option.getOrUndefined(yield* finder.locateCached(tile, description));
      if (found === undefined) return undefined;
      yield* observed(tile.capturedAt);
      return {
        point: ClickFinder.tileToGlobal(display, tile.rect, found),
        width: tile.width,
        takenAt: tile.takenAt,
        frameKey: `tile:${tile.frameId}`,
      };
    });
    const isWhole = coversDisplay(display);
    let rough = yield* onTile(tiles.find(isWhole));
    if (rough === undefined) {
      const shot = yield* frameOf(display);
      yield* observed(shot.capturedAt);
      const found = yield* find(shot, description, seeker);
      rough = {
        point: {
          x: display.x + (found.x / 1000) * display.width,
          y: display.y + (found.y / 1000) * display.height,
        },
        width: shot.width,
        takenAt: shot.takenAt,
        frameKey: shot.data,
      };
    }
    const { x, y } = rough.point;
    const { takenAt } = rough;
    const normalizedDescription = description.trim().toLowerCase();
    const previous = yield* Ref.get(lastSinglePassLocate);
    const retryUnchanged =
      previous !== undefined &&
      previous.displayId === display.id &&
      previous.description === normalizedDescription &&
      previous.data === rough.frameKey;
    if (display.width / rough.width < ZOOM_ABOVE_SHRINK && !retryUnchanged) {
      yield* Ref.set(lastSinglePassLocate, {
        displayId: display.id,
        description: normalizedDescription,
        data: rough.frameKey,
      });
      return { point: { x, y }, takenAt };
    }
    yield* Ref.set(lastSinglePassLocate, undefined);
    yield* stillAdmitted(seeker.caller, seeker.stops);
    // Prefer a fresh streamed sub-tile on heavily shrunk displays before capturing a crop.
    if (!retryUnchanged) {
      const closer = yield* onTile(
        ClickFinder.tileAround(
          tiles.filter((tile) => !isWhole(tile)),
          { x: x - display.x, y: y - display.y },
        ),
      );
      if (closer !== undefined) {
        return { point: closer.point, takenAt: Math.min(takenAt, closer.takenAt) };
      }
    }
    // Focus on an ~800x600 crop around the first-pass point rather than half the display.
    const width = Math.min(ZOOM_CROP_WIDTH, display.width);
    const height = Math.min(ZOOM_CROP_HEIGHT, display.height);
    const left = Math.min(Math.max(x - display.x - width / 2, 0), display.width - width);
    const top = Math.min(Math.max(y - display.y - height / 2, 0), display.height - height);
    const size = imageSize({ width, height });
    const { data, capturedAt } = yield* helper.capture(display.id, size, {
      rect: { x: left, y: top, width, height },
    });
    yield* observed(capturedAt);
    const fine = yield* find({ data, ...size }, description, seeker);
    return {
      point: {
        x: display.x + left + (fine.x / 1000) * width,
        y: display.y + top + (fine.y / 1000) * height,
      },
      // The crop was placed by the first look, so it is only as good as that one.
      takenAt,
    };
  });

  /**
   * `locateOnce`, looking again once if something acted on the screen before the answer came: the
   * point is where the thing was then.
   */
  const locate = Effect.fn("DesktopControl.locate")(function* (
    display: HelperDisplay,
    description: string,
    seeker: Seeker,
  ) {
    for (let look = 0; look < 2; look++) {
      const { point, takenAt } = yield* locateOnce(display, description, seeker);
      const still = (yield* Ref.get(acting)) === 0;
      if (still && (yield* Ref.get(lastAction)) <= takenAt) return point;
    }
    return yield* new ClickFinder.ClickFinderError({
      reason:
        "The screen changed while the click finder was looking, twice. Look at the screen, then try again.",
    });
  });

  const look = Effect.fn("DesktopControl.look")(function* (
    input: { readonly display?: number | undefined },
    caller: Caller,
  ) {
    yield* admit(caller);
    const { info, displayIndex, display, size, shot } = yield* screenTurns.use(
      caller.threadId,
      Effect.fnUntraced(function* (turn) {
        yield* turn.look;
        const seen = yield* ready;
        if (!seen.screenRecording) return yield* noScreenRecording();
        const picked = yield* pickDisplay(seen, input.display);
        yield* touch(picked.display);
        return {
          info: seen,
          displayIndex: picked.index,
          display: picked.display,
          size: imageSize(picked.display),
          shot: yield* frameOf(picked.display),
        };
      }),
    );
    if (caller.threadId !== undefined && shot.capturedAt !== undefined) {
      yield* voiceTiming.observed(caller.threadId, shot.capturedAt);
    }
    return { info, displayIndex, display, size, shot };
  });

  const snapshot = Effect.fn("DesktopControl.snapshot")(function* (
    input: { readonly display?: number | undefined },
    caller: Caller,
  ) {
    const { displayIndex, shot } = yield* look(input, caller);
    return { display: displayIndex, data: shot.data, width: shot.width, height: shot.height };
  });

  const observe = Effect.fn("DesktopControl.observe")(function* (
    input: { readonly display?: number | undefined },
    caller: Caller,
  ) {
    const { info, displayIndex, display, size, shot } = yield* look(input, caller);
    const px = (info.pointer.x - display.x) * size.scale;
    const py = (info.pointer.y - display.y) * size.scale;
    const onDisplay = px >= 0 && py >= 0 && px < size.width && py < size.height;
    return {
      ...(yield* rulesFor(caller)),
      display: displayIndex,
      displays: info.displays.map((d, index) => ({
        index,
        width: imageSize(d).width,
        height: imageSize(d).height,
        main: d.main,
      })),
      frontApp: info.front?.name ?? null,
      pointer: onDisplay ? { x: Math.floor(px), y: Math.floor(py) } : null,
      ink: inkInPixels(info),
      ...(info.heldModifiers === undefined ? {} : { heldModifiers: info.heldModifiers }),
      ...(info.monotonicSeconds === undefined ? {} : { monotonicSeconds: info.monotonicSeconds }),
      screenshot: {
        mimeType: "image/jpeg" as const,
        data: shot.data,
        width: shot.width,
        height: shot.height,
      },
    };
  });

  const runCommands = Effect.fn("DesktopControl.runCommands")(function* (
    input: { readonly display?: number | undefined; readonly commands: string },
    caller: Caller,
    turn: TandemTurns.Turn,
  ) {
    const stops = yield* admit(caller);
    const generation = yield* generationOf(caller);
    const info = yield* ready;
    const { display } = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const parsed = parseCommands(input.commands, size);
    if (!parsed.ok) {
      return yield* new DesktopCommandError({ line: parsed.line, reason: parsed.reason });
    }
    if (!info.accessibility && parsed.lines.some(({ command }) => usesInput(command))) {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Accessibility access, so it cannot click or type. Ask the user to allow it in System Settings > Privacy & Security > Accessibility, then restart it.`,
      );
    }
    if (!info.screenRecording && parsed.lines.some(({ command }) => describedOf(command))) {
      return yield* noScreenRecording();
    }
    yield* touch(display);
    const toGlobal = (p: Point): Point => ({
      x: display.x + (p.x + 0.5) / size.scale,
      y: display.y + (p.y + 0.5) / size.scale,
    });
    const toPixels = (p: Point) => ({
      x: Math.floor((p.x - display.x) * size.scale),
      y: Math.floor((p.y - display.y) * size.scale),
    });
    const toPoints = (pixels: number) => pixels / size.scale;
    const inkStep = (ink: Ink): HelperStep => {
      const sized = (value: number | undefined) =>
        value === undefined ? undefined : toPoints(value);
      const options = Object.fromEntries(
        Object.entries({
          color: ink.color,
          fill: ink.fill,
          background: ink.background,
          name: ink.name,
          textStyle: ink.textStyle,
          font: ink.font,
          bold: ink.bold,
          outline: ink.outline,
          stroke: sized(ink.stroke),
          size: sized(ink.size),
          wrap: sized(ink.wrap),
          corner: sized(ink.corner),
        }).filter(([, value]) => value !== undefined),
      );
      const step = { kind: "ink" as const, shape: ink.shape, ...options };
      switch (ink.shape) {
        case "point":
          return {
            ...step,
            points: [toGlobal(ink.at)],
            ...(ink.text === undefined ? {} : { text: ink.text }),
          };
        case "text":
        case "label":
          return { ...step, points: [toGlobal(ink.at)], text: ink.text };
        case "circle":
          return { ...step, points: [toGlobal(ink.at)], radius: toPoints(ink.radius) };
        case "arc":
          return {
            ...step,
            points: [toGlobal(ink.at)],
            radius: toPoints(ink.radius),
            start: ink.start,
            end: ink.end,
          };
        case "arrow":
        case "line":
          return { ...step, points: [toGlobal(ink.from), toGlobal(ink.to)] };
        case "polyline":
          return { ...step, points: ink.points.map(toGlobal) };
        case "callout":
          return {
            ...step,
            points: [toGlobal(ink.at)],
            width: toPoints(ink.width),
            height: toPoints(ink.height),
            text: ink.text,
          };
        case "highlight":
        case "rect":
        case "platter":
          return {
            ...step,
            points: [toGlobal(ink.at)],
            width: toPoints(ink.width),
            height: toPoints(ink.height),
          };
      }
    };
    const stepOf = (command: DesktopCommand, found: Point | undefined): HelperStep => {
      switch (command.kind) {
        case "click":
          return {
            ...command,
            at: found ?? (command.at === undefined ? undefined : toGlobal(command.at as Point)),
          };
        case "move": {
          if (found !== undefined) return { ...command, at: found };
          const raw = command.at as Point;
          return {
            ...command,
            at: {
              x: command.relativeX ? raw.x / size.scale : display.x + (raw.x + 0.5) / size.scale,
              y: command.relativeY ? raw.y / size.scale : display.y + (raw.y + 0.5) / size.scale,
            },
          };
        }
        case "drag":
          return { ...command, from: toGlobal(command.from), to: toGlobal(command.to) };
        case "pill":
          return { kind: "pill", at: command.at && toGlobal(command.at) };
        case "scroll": {
          const sign = command.direction === "up" || command.direction === "left" ? 1 : -1;
          const vertical = command.direction === "up" || command.direction === "down";
          return {
            kind: "scroll",
            at: command.at && toGlobal(command.at),
            dx: vertical ? 0 : sign * command.amount,
            dy: vertical ? sign * command.amount : 0,
            ...(command.pixels ? { pixels: true } : {}),
          };
        }
        case "confirm":
          return command.cancel ? command : { ...command, at: toGlobal(command.at) };
        case "ink":
          return inkStep(command.ink);
        case "raster":
          return {
            ...command,
            points: command.points.map(toGlobal),
            ...(command.size === undefined ? {} : { size: toPoints(command.size) }),
          };
        default:
          return command;
      }
    };

    // Steps run in runs between description clicks: each description is found on the screen as
    // the steps before it left it.
    const results: Array<DesktopActLineResult> = [];
    const found = new Map<number, { readonly at: Point; readonly ms: number }>();
    let pending: Array<{ readonly index: number; readonly step: HelperStep }> = [];
    let stopped: BatchStop | undefined;
    /** Takes the screen for the line at `index`; its view may be gone since it was planned. */
    const takeFor = Effect.fnUntraced(function* (index: number) {
      const { command, line } = parsed.lines[index]!;
      if (yield* turn.take({ fresh: command.kind === "open" })) return true;
      results[index] = { line, status: "failed", detail: TandemTurns.LOOK_AGAIN };
      return false;
    });
    const runSlice = Effect.fnUntraced(function* (run: typeof pending) {
      if (!(yield* takeFor(run[0]!.index))) return false;
      const output = yield* changingScreen(
        helper.act(
          run.map(({ step }) => step),
          generation,
          turn.allowed,
        ),
      );
      if (caller.threadId !== undefined) {
        yield* (
          (yield* cardsNow)?.acted(
            caller.threadId,
            run.map(({ step }) => step),
            output.results,
          ) ?? Effect.void
        );
      }
      if (caller.threadId !== undefined && output.postedAt !== undefined) {
        const usesFrame = run.some(
          ({ step }) =>
            step.kind === "click" ||
            step.kind === "move" ||
            step.kind === "drag" ||
            step.kind === "scroll" ||
            step.kind === "ink" ||
            step.kind === "raster",
        );
        yield* voiceTiming.acted(caller.threadId, output.postedAt, usesFrame);
      }
      run.forEach(({ index }, position) => {
        const result = output.results[position];
        if (result === undefined) return;
        const helperDetail =
          result.detail === undefined
            ? undefined
            : typeof result.detail === "number"
              ? `Drew mark #${result.detail}.`
              : (DETAILS[result.detail] ?? result.detail);
        const finding = found.get(index);
        const ms = (result.ms ?? 0) + (finding?.ms ?? 0);
        results[index] = {
          line: parsed.lines[index]!.line,
          status: result.status,
          ...(helperDetail === undefined ? {} : { detail: helperDetail }),
          seconds: Math.round(ms / 100) / 10,
          ...(finding === undefined ? {} : { found: finding.at }),
        };
      });
      stopped = output.stopped;
      if (stopped === "user-input") yield* turn.interrupted;
      yield* turn.pass(run.length);
      return (
        output.stopped === undefined &&
        output.results.length === run.length &&
        output.results.every((result) => result.status === "done")
      );
    });
    const flush = Effect.gen(function* () {
      const run = pending;
      pending = [];
      for (const slice of turn.slices(run)) {
        if (slice.length > 0 && !(yield* runSlice([...slice]))) return false;
      }
      return true;
    });

    for (const [index, { command, line }] of parsed.lines.entries()) {
      const described = describedOf(command);
      if (described === undefined) {
        pending.push({ index, step: stepOf(command, undefined) });
        continue;
      }
      if (!(yield* flush) || !(yield* takeFor(index))) break;
      const started = yield* Clock.currentTimeMillis;
      const point = yield* locate(display, described, {
        caller,
        stops,
        directOnly: command.kind === "move",
      }).pipe(Effect.result);
      const ms = (yield* Clock.currentTimeMillis) - started;
      yield* stillAdmitted(caller, stops);
      if (point._tag === "Failure") {
        const failure = point.failure;
        results[index] = {
          line,
          status: "failed",
          detail: failure.message,
          seconds: Math.round(ms / 100) / 10,
        };
        break;
      }
      found.set(index, { at: toPixels(point.success), ms });
      pending.push({ index, step: stepOf(command, point.success) });
    }
    if (results.every((result) => result === undefined || result.status === "done")) yield* flush;

    const all = parsed.lines.map(
      ({ line }, index): DesktopActLineResult => results[index] ?? { line, status: "skipped" },
    );
    const rules = yield* rulesFor(caller);
    return stopped === undefined
      ? { ...rules, results: all }
      : {
          ...rules,
          results: all,
          stopped:
            stopped === "steer"
              ? STEERED
              : stopped === "user-input"
                ? USER_INTERRUPTED
                : stopped === "cancelled"
                  ? CANCELLED
                  : `${STOPPED[stopped]}, which stops Tandem and ends this turn.`,
        };
  });

  const act = Effect.fn("DesktopControl.act")(
    (input: { readonly display?: number | undefined; readonly commands: string }, caller: Caller) =>
      screenTurns.use(caller.threadId, (turn) => runCommands(input, caller, turn)),
  );

  const runTool = Effect.fn("DesktopControl.runTool")(function* (
    op: TandemOp,
    params: Readonly<Record<string, unknown>>,
    caller: Caller,
    turn: TandemTurns.Turn,
    options?: { readonly screenshot?: boolean },
  ) {
    yield* admit(caller);
    const generation = yield* generationOf(caller);
    const info = yield* ready;
    // Tab listing goes through Automation, not Accessibility.
    if (!info.accessibility && op !== "list_tabs" && op !== "manage_tab") {
      return yield* unavailable(
        `macOS has not given ${permissionHolder} Accessibility access. Ask the user to allow it in System Settings > Privacy & Security > Accessibility, then restart it.`,
      );
    }
    if (options?.screenshot && !info.screenRecording) return yield* noScreenRecording();
    // Lists of windows and tabs need no frame, so they never wait for the screen.
    if (op === "read_screen") yield* turn.look;
    else if (op === "act_element") yield* turn.drive;
    else if (TANDEM_WRITES.has(op)) yield* turn.take({ fresh: true });
    const request = helper.extended(
      op,
      { ...params, generation, hubApp: INSTALL_IDENTITY.productName },
      TANDEM_WRITES.has(op) ? turn.allowed : undefined,
    );
    const answer = yield* TANDEM_WRITES.has(op) ? changingScreen(request) : request;
    const reply = op === "read_screen" ? withDisplayIndexes(answer, info.displays) : answer;
    yield* turn.check;
    if (caller.threadId !== undefined) {
      yield* (yield* cardsNow)?.used(caller.threadId, op, reply) ?? Effect.void;
    }
    if (!options?.screenshot) return reply;
    const read = Option.getOrUndefined(decodeActiveDisplay(reply));
    const display = info.displays.find((d) => d.id === read?.result.activeDisplay.id);
    if (read === undefined || display === undefined) return reply;
    yield* touch(display);
    const shot = yield* frameOf(display);
    return {
      result: {
        ...(reply as { readonly result: object }).result,
        screenshot: {
          mimeType: "image/jpeg",
          data: shot.data,
          width: shot.width,
          height: shot.height,
        },
      },
    };
  });

  const extended = Effect.fn("DesktopControl.extended")(
    (
      op: TandemOp,
      params: Readonly<Record<string, unknown>>,
      caller: Caller,
      options?: { readonly screenshot?: boolean },
    ) => screenTurns.use(caller.threadId, (turn) => runTool(op, params, caller, turn, options)),
  );

  const speakReply = Effect.fn("DesktopControl.speakReply")(function* (
    input: TandemSpeakReplyInput,
    caller: Caller,
  ) {
    const text = input.text.trim();
    if (text === "" || text.length > SPOKEN_REPLY_MAX_LENGTH) {
      return yield* unavailable(
        `Give text of 1 to ${SPOKEN_REPLY_MAX_LENGTH} characters; this one has ${text.length}. Shorten it and call again, or send it through tandem_show_answer.`,
      );
    }
    yield* ready;
    const key =
      input.idempotencyKey === undefined
        ? undefined
        : `${caller.threadId}\n${input.idempotencyKey}`;
    const before: TandemSpeakReplyResult | undefined =
      key === undefined ? undefined : (yield* Ref.get(spokenReplies)).get(key);
    const call =
      before !== undefined || live === undefined || caller.threadId === undefined
        ? null
        : yield* live.resolveHandoff(caller.threadId, text);
    // In a live conversation every reply is spoken: as the waiting call's answer, else on its own.
    const liveTalking = call !== null || (yield* live?.isActive ?? Effect.succeed(false));
    // Read first, as Stop can come and another turn begin before the user has the whole reply.
    const requestedAt =
      before !== undefined || caller.threadId === undefined || Option.isNone(liveSession)
        ? undefined
        : yield* turns.requestedAt?.(caller.threadId) ?? Effect.undefined;
    const ofBubble = yield* isBubble(caller.threadId);
    const report =
      caller.threadId === undefined || Option.isNone(liveSession)
        ? Effect.void
        : liveSession.value.reported(caller.threadId, text, requestedAt);
    const mentioned = (aloud: boolean) =>
      Option.isNone(liveSession) ? Effect.void : liveSession.value.told(text, aloud);
    /** The user hears or can read it now, so a yes from here on can answer it. */
    const told = (aloud: boolean) =>
      Effect.andThen(mentioned(aloud), ofBubble ? Effect.void : report);
    const deliver = Effect.gen(function* () {
      // The callout or bubble shows the whole reply, like Skydive's card: sized to the words, never cut.
      const cards = yield* cardsNow;
      // Windows shows replies only on the live session's cards. Without them a reply there is only
      // heard, and fails when it can't be.
      const pill = platform === "darwin" || cards !== undefined;
      const { enabled } = yield* tandemVoice.state;
      if (caller.threadId !== undefined && Option.isSome(liveSession)) {
        const aloud = liveTalking || input.aloud === true || enabled;
        // A reply the session is still thinking of would cut this one off.
        if (aloud) yield* liveSession.value.telling?.(caller.threadId, text) ?? Effect.void;
      }
      let spoken = true;
      let shown = pill;
      if (cards !== undefined && !liveTalking && (enabled || input.aloud === true)) {
        // The live session with voice on says things instead of writing them, unless it can't.
        shown = !enabled;
        if (shown) {
          yield* cards.answer(text, caller.threadId);
          yield* told(false);
        }
        const turn = yield* replyTurns.say({
          text,
          threadId: caller.threadId,
          isBubble: ofBubble,
          aloud: input.aloud === true,
          onCard: enabled,
          told: shown ? mentioned : told,
        });
        yield* helper.answer("");
        // A turn doesn't wait for its reply to be said, which can take as long as those before it.
        if (!turn.waits) spoken = (yield* turn.outcome).spoken;
        shown ||= !spoken;
      } else {
        if (cards !== undefined) {
          yield* cards.answer(text, caller.threadId);
          // The callout the agent drew to answer in; the card has its place now.
          yield* helper.answer("");
        } else if (pill) yield* helper.answer(text);
        if (call !== null) yield* helper.liveResult(call.callId, call.summary);
        else if (liveTalking) yield* helper.speak(text);
        else spoken = (yield* replyVoice.say(text, input.aloud === true)).spoken;
        if (!pill && !spoken) yield* helper.answer(text);
        yield* told(spoken);
      }
      // Words the user can read end any wait for the rest of their request.
      if (caller.threadId !== undefined) yield* setWait(caller.threadId, () => undefined);
      return { spoken, shown };
    });
    const result = before ?? (yield* deliver);
    // The session reads what a bubble says at once, as a step in it can need the user's yes.
    if (before === undefined && ofBubble) yield* report;
    if (key !== undefined) {
      yield* Ref.update(spokenReplies, (all) => new Map(all).set(key, result));
    }
    yield* Effect.logInfo("tandem_speak_reply", {
      threadId: caller.threadId,
      characters: text.length,
      aloud: result.spoken,
      deduplicated: before !== undefined,
    });
    return before === undefined ? result : { ...result, deduplicated: true };
  });

  const previewVoice = Effect.fn("DesktopControl.previewVoice")(function* (
    input: TandemVoicePreviewInput,
  ) {
    yield* ready;
    const state = yield* tandemVoice.state;
    const choice = { ...input, engine: input.engine ?? state.engine };
    if (choice.engine === "apple" && platform !== "darwin") {
      return { spoken: false, reason: "Apple's voice exists only on a Mac." };
    }
    // Choosing Kokoro in settings starts its download; a preview, which needs less access, does not.
    if (choice.engine === "kokoro" && state.kokoro.state !== "installed") {
      return {
        spoken: false,
        reason:
          state.kokoro.state === "unavailable"
            ? (state.kokoro.reason ?? "Kokoro does not run on this machine.")
            : state.kokoro.state === "downloading"
              ? "Kokoro is still downloading."
              : "Choose Kokoro as Tandem's voice to download it.",
      };
    }
    const told = Option.isSome(liveSession)
      ? liveSession.value.told(VOICE_PREVIEW, true)
      : Effect.void;
    let said: SaidAloud;
    if ((yield* cardsNow) === undefined) {
      said = yield* replyVoice.say(VOICE_PREVIEW, true, choice);
      if (said.spoken) yield* told;
    } else {
      const turn = yield* replyTurns.say({
        text: VOICE_PREVIEW,
        isBubble: false,
        aloud: true,
        onCard: false,
        choice,
        told: () => told,
      });
      said = yield* turn.outcome;
    }
    return {
      spoken: said.spoken,
      ...(said.firstSoundMs === undefined ? {} : { firstSoundMs: said.firstSoundMs }),
    };
  });

  const openLauncher = ready.pipe(Effect.andThen(helper.openLauncher));

  const pingPill = Effect.fn("DesktopControl.pingPill")(function* (text: string) {
    const target = yield* Ref.get(session);
    if (target === undefined) return;
    yield* turns.ping(target, text);
  });

  const setListening = Effect.fn("DesktopControl.setListening")(function* (
    on: boolean,
    caller: Caller,
    sleeping = false,
  ) {
    yield* admit(caller);
    const live = sessionPill !== undefined && (yield* sessionPill.session.on) ? sessionPill : null;
    // The session turns the microphone off without waiting for a batch.
    if (live === null || on) yield* ready;
    if (sleeping && live === null) {
      return yield* unavailable(
        "Tandem can only sleep while its live session is on (Settings > Tandem). Turn listening off instead.",
      );
    }
    const listening = yield* live === null
      ? helper.listening(on)
      : live.listen(on ? (sleeping ? "sleeping" : "listening") : "off");
    if (listening === undefined) {
      return yield* unavailable(
        "The pill can't be shown right now, for example during Mission Control or while the computer is locked, and the microphone never goes on without it. Try again later, or ask the user to press the pill's microphone.",
      );
    }
    yield* Effect.logInfo("tandem_listening", {
      threadId: caller.threadId,
      on,
      sleeping,
      listening,
    });
    return { listening, ...(live !== null && on ? { sleeping: sleeping && listening } : {}) };
  });

  const useThread = Effect.fn("DesktopControl.useThread")(function* (
    threadId: ThreadId | undefined,
  ) {
    yield* ready;
    const name = threadId === undefined ? null : yield* turns.titleOf(threadId);
    if (threadId === undefined || name === null) {
      return yield* unavailable(
        "There is no open thread with that id. Find it with t3_thread_list, then try again.",
      );
    }
    yield* setSession(threadId);
    yield* joinPill(threadId, false);
    yield* Ref.set(pillThread, threadId);
    // The pill may still show the thread it left as working.
    const working = (yield* turns.current(threadId))?.running === true;
    yield* Ref.set(title, "");
    yield* show(working, working ? "Working" : "");
    const said = `Now talking to "${name}"`;
    yield* ((yield* cardsNow)?.notice(said) ?? helper.answer(said)).pipe(Effect.ignore);
    return { threadId, title: name };
  });

  return DesktopControl.of({
    observe,
    snapshot,
    act: Effect.fnUntraced(function* (input, caller) {
      return yield* whileTurnLasts(caller, act(input, caller));
    }),
    extended: Effect.fnUntraced(function* (op, params, caller, options) {
      return yield* whileTurnLasts(caller, extended(op, params, caller, options));
    }),
    speakReply,
    voice: tandemVoice.handle,
    voiceState: tandemVoice.state,
    previewVoice,
    setListening,
    useThread,
    pillThread: Ref.get(pillThread),
    openLauncher,
    show: showAnswer,
    pingPill,
  });
});

const decodeInfo = Schema.decodeUnknownEffect(HelperInfo);
const decodeAct = Schema.decodeUnknownEffect(HelperActOutput);
const decodeListening = Schema.decodeUnknownEffect(
  Schema.Struct({ listening: Schema.optional(Schema.Boolean) }),
);
const decodeCapture = Schema.decodeUnknownEffect(
  Schema.Struct({ data: Schema.String, capturedAt: Schema.optional(Schema.Number) }),
);
const Reply = Schema.Struct({
  id: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
const decodeReply = Schema.decodeUnknownEffect(Reply);
const isHelperStop = Schema.is(HelperStop);
const isHelperPrompt = Schema.is(HelperPrompt);
const isHelperUtterance = Schema.is(HelperUtterance);
const isHelperSession = Schema.is(
  Schema.Union([HelperTranscript, HelperListening, TandemCallSource.HelperCall]),
);
const isHelperClosed = Schema.is(HelperClosed);
const isHelperOpened = Schema.is(HelperOpened);
const isHelperHeard = Schema.is(HelperHeard);
const isLiveStart = Schema.is(LiveVoiceBridge.HelperLiveStart);
const isLiveHandoff = Schema.is(LiveVoiceBridge.HelperLiveHandoff);
const isLiveUsage = Schema.is(LiveVoiceBridge.HelperLiveUsage);
const isHelperFrame = Schema.is(HelperFrame);
const isHelperStreamStopped = Schema.is(HelperStreamStopped);
const isHelperControlKey = Schema.is(
  Schema.Struct({ event: Schema.Literal("control-key"), action: TandemControlKey }),
);
const isCardEvent = Schema.is(TandemSessionHelperEvent);
const isReplyOver = Schema.is(TandemReplyOver);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const usageOf = ({
  event: _event,
  sessionId: _sessionId,
  ...usage
}: typeof LiveVoiceBridge.HelperLiveUsage.Type): TruSphereVoiceUsageInput => usage;

const HELPER_NAME = "t3-desktop-control";
// The Rust helper speaks the Swift one's protocol (docs/internals/19_desktop-control.md#helper-contract).
const WINDOWS_HELPER = "native/desktop-control-win/target/release/t3-desktop-control.exe";

interface Running {
  readonly startedAt: number;
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly replies: Queue.Queue<Option.Option<unknown>>;
}

const makeMacHelper = Effect.fn("MacHelper.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const record = yield* TandemTelemetry.recorder;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const architecture = yield* HostProcess.Architecture;
  const platform = yield* HostProcess.Platform;
  const windows = platform === "win32";
  const helperName = windows ? "The Windows desktop helper" : "The macOS desktop helper";
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  // Lines leave one at a time: a cancel is written while a request waits for its reply.
  const writing = yield* Semaphore.make(1);
  const current = yield* Ref.make(Option.none<Running>());
  const stops = yield* PubSub.unbounded<StopReason>();
  const prompts = yield* PubSub.unbounded<PillEvent>();
  const exits = yield* PubSub.unbounded<void>();
  const lostHelpers = yield* PubSub.unbounded<void>();
  const gone = yield* PubSub.unbounded<void>();
  const live = yield* PubSub.unbounded<LiveVoiceBridge.LiveVoiceEvent>();
  const frames = yield* PubSub.unbounded<StreamEvent>();
  const cardEvents = yield* PubSub.unbounded<TandemSessionHelperEvent>();
  const repliesOver = yield* PubSub.unbounded<TandemReplyOver>();
  const controlKeys = yield* PubSub.unbounded<TandemControlKey>();
  let nextId = 1;

  // An override, the path the desktop app passes, then a build in this checkout (dev servers).
  const candidates = [
    environment.T3CODE_DESKTOP_CONTROL_HELPER,
    config.desktopControlHelperPath,
    windows
      ? path.resolve(import.meta.dirname, "../../../..", WINDOWS_HELPER)
      : path.resolve(
          import.meta.dirname,
          "../../../../native/desktop-control/build",
          architecture,
          HELPER_NAME,
        ),
  ].filter((candidate): candidate is string => Boolean(candidate));

  const resolve = Effect.gen(function* () {
    for (const candidate of candidates) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate;
    }
    return yield* unavailable(
      `Desktop control needs ${INSTALL_IDENTITY.productName}'s desktop app on a Mac or Windows PC; its helper is missing from this install.`,
    );
  });

  const end = (running: Running) =>
    Ref.set(current, Option.none()).pipe(
      Effect.andThen(PubSub.publish(gone, undefined)),
      Effect.andThen(Scope.close(running.scope, Exit.void)),
    );

  /** One that ends while a request waits for it is noticed twice. */
  const recordedEnds = new WeakSet<Running>();
  const recordEnd = Effect.fnUntraced(function* (running: Running, how: "exited" | "lost") {
    if (recordedEnds.has(running)) return;
    recordedEnds.add(running);
    const upMs = (yield* Clock.currentTimeMillis) - running.startedAt;
    yield* record("tandem.helper.ended", { how, upMs });
  });
  /** Every request tries again, so only the first failure in a row says something new. */
  let failsToStart = false;

  const start = Effect.gen(function* () {
    const executable = yield* resolve;
    const scope = yield* Scope.fork(layerScope);
    const handle = yield* spawner
      .spawn(
        ChildProcess.make(executable, [], {
          stdin: { stream: "pipe", endOnDone: false },
          stdout: "pipe",
          stderr: "pipe",
          killSignal: "SIGTERM",
          forceKillAfter: Duration.seconds(2),
        }),
      )
      .pipe(
        Scope.provide(scope),
        Effect.mapError(() => unavailable(`${helperName} could not start.`)),
      );
    const replies = yield* Queue.unbounded<Option.Option<unknown>>();
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      // Lines with no id are the helper's own events; the rest answer requests in order.
      Stream.runForEach((value) =>
        isHelperStop(value)
          ? PubSub.publish(stops, value.reason)
          : isHelperPrompt(value)
            ? Clock.currentTimeMillis.pipe(
                Effect.flatMap((receivedAt) =>
                  PubSub.publish(prompts, {
                    kind: "prompt",
                    text: value.text,
                    generation: value.generation ?? 0,
                    ...(value.revises === true ? { revises: true } : {}),
                    ...(value.interrupt === undefined ? {} : { interrupt: value.interrupt }),
                    timing: {
                      receivedAt,
                      ...(value.voiceStart === undefined ? {} : { voiceStart: value.voiceStart }),
                      ...(value.voiceEnd === undefined ? {} : { voiceEnd: value.voiceEnd }),
                      ...(value.sentAt === undefined ? {} : { sentAt: value.sentAt }),
                    },
                  }),
                ),
              )
            : isHelperUtterance(value)
              ? Clock.currentTimeMillis.pipe(
                  Effect.flatMap((receivedAt) =>
                    PubSub.publish(prompts, {
                      kind: "utterance",
                      id: value.id,
                      rev: value.rev,
                      final: value.final,
                      continuation: value.continuation === true,
                      ...(value.interrupt === undefined ? {} : { interrupt: value.interrupt }),
                      text: value.text,
                      generation: value.generation ?? 0,
                      ...(value.quietMs === undefined ? {} : { quietMs: value.quietMs }),
                      otherAccount: value.otherAccount,
                      ...(value.call === undefined ? {} : { call: value.call }),
                      timing: {
                        receivedAt,
                        utteranceId: value.id,
                        rev: value.rev,
                        final: value.final,
                        ...(value.voiceStart === undefined ? {} : { voiceStart: value.voiceStart }),
                        ...(value.voiceEnd === undefined ? {} : { voiceEnd: value.voiceEnd }),
                        ...(value.sentAt === undefined ? {} : { sentAt: value.sentAt }),
                      },
                    }),
                  ),
                )
              : isHelperSession(value)
                ? PubSub.publish(
                    prompts,
                    value.event === "transcript"
                      ? {
                          kind: "transcript",
                          id: value.id,
                          text: value.text,
                          otherAccount: value.otherAccount,
                          call: value.call,
                          ...(value.quietMs === undefined ? {} : { quietMs: value.quietMs }),
                        }
                      : value.event === "listening"
                        ? { kind: "listening", state: value.state }
                        : { kind: "call", said: value },
                  )
                : isHelperClosed(value)
                  ? PubSub.publish(prompts, { kind: "closed" })
                  : isHelperOpened(value)
                    ? PubSub.publish(prompts, { kind: "opened" })
                    : isHelperHeard(value)
                      ? PubSub.publish(prompts, { kind: "heard" })
                      : isHelperFrame(value)
                        ? PubSub.publish(frames, { kind: "frame", frame: value })
                        : isHelperStreamStopped(value)
                          ? PubSub.publish(frames, { kind: "stopped" })
                          : isLiveStart(value)
                            ? PubSub.publish(live, {
                                kind: "start",
                                ...(value.resumptionHandle === undefined
                                  ? {}
                                  : { resumptionHandle: value.resumptionHandle }),
                              })
                            : isLiveUsage(value)
                              ? PubSub.publish(live, {
                                  kind: "usage",
                                  sessionId: value.sessionId,
                                  usage: usageOf(value),
                                })
                              : isLiveHandoff(value)
                                ? Clock.currentTimeMillis.pipe(
                                    Effect.flatMap((receivedAt) =>
                                      PubSub.publish(prompts, {
                                        kind: "prompt",
                                        text: LiveVoiceBridge.formatLiveVoiceThreadPrompt({
                                          userVerbatim: value.verbatim,
                                          request: value.request,
                                        }),
                                        generation: value.generation ?? 0,
                                        ...(value.interrupt === undefined
                                          ? {}
                                          : { interrupt: value.interrupt }),
                                        liveCallId: value.callId,
                                        timing: {
                                          receivedAt,
                                          ...(value.sentAt === undefined
                                            ? {}
                                            : { sentAt: value.sentAt }),
                                        },
                                      }),
                                    ),
                                  )
                                : isCardEvent(value)
                                  ? PubSub.publish(cardEvents, value)
                                  : isHelperControlKey(value)
                                    ? PubSub.publish(controlKeys, value.action)
                                    : isReplyOver(value)
                                      ? PubSub.publish(repliesOver, value)
                                      : Queue.offer(replies, Option.some(value)),
      ),
      Effect.ignore,
      Effect.ensuring(Queue.offer(replies, Option.none())),
      // An exit we didn't ask for: the running helper is still current.
      Effect.ensuring(
        Ref.get(current).pipe(
          Effect.flatMap((now) =>
            Option.isSome(now) && now.value.scope === scope
              ? Ref.set(current, Option.none()).pipe(
                  Effect.andThen(recordEnd(now.value, "exited")),
                  Effect.andThen(PubSub.publish(exits, undefined)),
                  Effect.andThen(PubSub.publish(gone, undefined)),
                )
              : Effect.void,
          ),
        ),
      ),
      Effect.forkIn(scope),
    );
    yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
    const startedAt = yield* Clock.currentTimeMillis;
    const running: Running = { startedAt, scope, handle, replies };
    yield* Ref.set(current, Option.some(running));
    failsToStart = false;
    return running;
  }).pipe(
    Effect.tapError(() => {
      if (failsToStart) return Effect.void;
      failsToStart = true;
      return record("tandem.helper.ended", { how: "not-started" });
    }),
  );

  const CANCEL_ACT = '{"op":"cancel-act"}';
  const writeLine = (running: Running, line: string) =>
    Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), running.handle.stdin);

  /** Stops the batch at work, whose caller goes on: its reply says where it stopped. */
  const cancelAct = Ref.get(current).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.void,
        onSome: (running) => writing.withPermits(1)(writeLine(running, CANCEL_ACT)),
      }),
    ),
    Effect.ignore,
  );

  // The helper answers one request at a time, in order, so a request is one line out and the next
  // line back.
  /**
   * A request that was sent is always answered, so an interrupted caller leaves its reply to be read
   * before the next request goes out: read later, it would answer that one and end the helper.
   * `cancels` also has the helper stop the request's steps, which would otherwise run to the end.
   */
  const request = (
    body: Record<string, unknown>,
    timeout: Duration.Input | undefined,
    cancels = false,
    allowed?: Effect.Effect<boolean>,
  ) => {
    /** The helper at work on this request; unset again before the next request can go out. */
    let sentTo: Running | undefined;
    const exchange = lock.withPermits(1)(
      Effect.gen(function* () {
        const running = Option.getOrUndefined(yield* Ref.get(current)) ?? (yield* start);
        const id = nextId++;
        const lost = (reason: string, how: "exited" | "lost" = "lost") =>
          recordEnd(running, how).pipe(
            Effect.andThen(end(running)),
            Effect.andThen(PubSub.publish(lostHelpers, undefined)),
            Effect.andThen(Effect.fail(unavailable(reason))),
          );
        const line = yield* encodeRequest({ ...body, id }).pipe(
          Effect.catch(() => lost("The Hub could not encode a desktop helper request.")),
        );
        // Checked with the line about to leave, so a cancel is either behind it or seen here.
        const written = yield* Effect.gen(function* () {
          if (allowed !== undefined && !(yield* allowed)) return false;
          sentTo = running;
          yield* writeLine(running, line);
          return true;
        }).pipe(
          writing.withPermits(1),
          Effect.catch(() => lost(`${helperName} stopped.`, "exited")),
        );
        if (!written) return { id, ok: true, results: [], stopped: "cancelled" };
        const take = Queue.take(running.replies);
        const next =
          timeout === undefined
            ? take.pipe(Effect.asSome)
            : take.pipe(Effect.timeoutOption(timeout));
        const reply = yield* next;
        if (Option.isNone(reply)) return yield* lost(`${helperName} did not answer.`);
        if (Option.isNone(reply.value)) return yield* lost(`${helperName} stopped.`, "exited");
        const value = reply.value.value;
        const header = yield* decodeReply(value).pipe(
          Effect.catch(() => lost(`${helperName} answered in a form The Hub does not read.`)),
        );
        if (header.id !== id) {
          return yield* lost(`${helperName} answered out of order.`);
        }
        if (!header.ok) {
          return yield* unavailable(`${helperName} failed: ${header.error ?? "unknown"}.`);
        }
        return value;
      }).pipe(Effect.ensuring(Effect.sync(() => (sentTo = undefined)))),
    );
    // The one line with no id and no reply. A helper that is gone has stopped too.
    const cancelSent = writing
      .withPermits(1)(
        Effect.suspend(() => (sentTo === undefined ? Effect.void : writeLine(sentTo, CANCEL_ACT))),
      )
      .pipe(Effect.ignore);
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const running = yield* exchange.pipe(
          Effect.interruptible,
          Effect.forkIn(layerScope, { startImmediately: true }),
        );
        return yield* restore(Fiber.join(running)).pipe(
          Effect.onInterrupt(() =>
            sentTo === undefined ? Fiber.interrupt(running) : cancels ? cancelSent : Effect.void,
          ),
        );
      }),
    );
  };

  const unreadable = () => unavailable(`${helperName} answered in a form The Hub does not read.`);

  const permissions = new Map<string, boolean>();
  const recordPermission = Effect.fnUntraced(function* (
    kind: "accessibility" | "screen-recording",
    granted: boolean,
  ) {
    if (permissions.get(kind) === granted) return;
    permissions.set(kind, granted);
    yield* record("tandem.permission", { kind, granted });
  });
  const info = request({ op: "info" }, Duration.seconds(10)).pipe(
    Effect.flatMap((value) => decodeInfo(value).pipe(Effect.mapError(unreadable))),
    Effect.tap(({ accessibility, screenRecording }) =>
      Effect.andThen(
        recordPermission("accessibility", accessibility),
        recordPermission("screen-recording", screenRecording),
      ),
    ),
  );

  const capture = (
    displayId: number,
    size: { readonly width: number; readonly height: number },
    options?: CaptureOptions,
  ) =>
    request(
      {
        op: "capture",
        display: displayId,
        ...size,
        jpeg: true,
        ...(options?.quiet ? { quiet: true } : {}),
        ...(options?.rect === undefined ? {} : { rect: options.rect }),
      },
      Duration.seconds(20),
    ).pipe(Effect.flatMap((value) => decodeCapture(value).pipe(Effect.mapError(unreadable))));

  // A batch can wait as long as its lines say, so it has no timeout; the user's stop ends it.
  const act = (
    steps: ReadonlyArray<HelperStep>,
    generation: number,
    allowed?: Effect.Effect<boolean>,
  ) =>
    request({ op: "act", steps, generation }, undefined, true, allowed).pipe(
      Effect.flatMap((value) => decodeAct(value).pipe(Effect.mapError(unreadable))),
    );

  // Longer than the helper's own limits: a waitFor of 10s, and a browser script of 8s.
  const extended = (
    op: TandemOp,
    params: Readonly<Record<string, unknown>>,
    allowed?: Effect.Effect<boolean>,
  ) => request({ ...params, op }, Duration.seconds(40), TANDEM_WRITES.has(op), allowed);

  const stop = lock.withPermits(1)(
    Ref.get(current).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: end }))),
  );

  const done = (value: unknown) =>
    decodeReply(value).pipe(Effect.mapError(unreadable), Effect.asVoid);
  const openLauncher = request({ op: "launcher" }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const status = (working: boolean, text: string) =>
    request({ op: "status", working, text }, undefined).pipe(Effect.flatMap(done));
  const notice = (text: string) =>
    request({ op: "notice", text }, Duration.seconds(5)).pipe(Effect.flatMap(done));
  const reply = (text: string) =>
    request({ op: "reply", text }, undefined).pipe(Effect.flatMap(done));
  const answer = (text: string) =>
    request({ op: "answer", name: ANSWER_CALLOUT, text }, undefined).pipe(Effect.flatMap(done));
  const speak = (text: string, turn?: number) =>
    request({ op: "speak", text, turn }, Duration.seconds(5)).pipe(Effect.flatMap(done));
  const replies: NonNullable<MacHelper["Service"]["replies"]> = {
    end: (turn, cut) =>
      request({ op: "reply-end", turn, cut }, Duration.seconds(5)).pipe(Effect.flatMap(done)),
    over: Stream.fromPubSub(repliesOver),
    gone: Stream.fromPubSub(gone),
  };
  const windowsPlayer = windows ? yield* makeWindowsVoicePlayer() : undefined;
  const play = (pcm: Int16Array, rate: number, first: boolean, turn?: number) =>
    windowsPlayer === undefined
      ? request(
          {
            op: "play",
            pcm: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64"),
            rate,
            first,
            turn,
          },
          Duration.seconds(5),
        ).pipe(Effect.flatMap(done))
      : windowsPlayer
          .play(pcm, rate, first)
          .pipe(Effect.mapError(() => unavailable("Windows could not play Tandem's voice.")));
  // `card`, not `id`: a request's `id` numbers the helper's replies.
  const reader = ({ id, ...input }: TandemCards.ReaderInput) =>
    request({ op: "reader", card: id, ...input }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const cards: TandemCards.CardSurface = {
    show: (card: TandemCard) => request({ op: "card", card }, undefined).pipe(Effect.flatMap(done)),
    clear: (cardId) => request({ op: "card-clear", cardId }, undefined).pipe(Effect.flatMap(done)),
    events: Stream.fromPubSub(cardEvents),
  };
  const voice = (
    careful: boolean,
    realtime: boolean,
    provider: TandemVoiceProvider,
    session = false,
    aloud = false,
  ) =>
    request(
      {
        op: "voice",
        careful,
        realtime,
        provider,
        ...(session ? { session } : {}),
        ...(aloud ? { aloud } : {}),
      },
      Duration.seconds(10),
    ).pipe(Effect.flatMap(done));
  const liveSession = (grant: TruSphereVoiceSessionGrant) =>
    request({ op: "live-session", grant }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const liveUnavailable = (message: string) =>
    request({ op: "live-unavailable", message }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const liveResult = (callId: string, summary: string) =>
    request({ op: "live-result", callId, summary }, Duration.seconds(10)).pipe(
      Effect.flatMap(done),
    );
  const listening = (on: boolean, sleeping = false) =>
    request({ op: "listening", on, sleeping }, Duration.seconds(10)).pipe(
      Effect.tap(done),
      Effect.flatMap((value) =>
        decodeListening(value).pipe(
          Effect.map((decoded) => decoded.listening),
          Effect.mapError(unreadable),
        ),
      ),
    );
  const sessionPill = (mood: TandemSessionPill.PillMood) =>
    request({ op: "session-pill", ...mood }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  // No id and no reply, and read at once: a request can be running for a while.
  const call = Effect.fn("MacHelper.call")(
    function* (line: TandemCallSource.CallLine | TandemCallSource.MicrophoneLine) {
      const running = yield* Ref.get(current);
      if (Option.isNone(running)) return;
      const text = yield* encodeRequest(line);
      yield* writeLine(running.value, `{"op":"tandem-call",${text.slice(1)}`);
    },
    writing.withPermits(1),
    (sending) => Effect.ignore(sending),
  );
  const stream = (fps: number) =>
    request({ op: "stream", fps }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const pointerHome = request({ op: "pointer-home" }, Duration.seconds(10)).pipe(
    Effect.flatMap(done),
  );
  const cursor = (style: TandemCursorStyle, color: string) =>
    request({ op: "cursor", style, color }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const ack = (id: string, rev: number, outcome: UtteranceAckOutcome) =>
    request({ op: "ack", utterance: id, rev, outcome }, Duration.seconds(5)).pipe(
      Effect.flatMap(done),
    );

  const helper = MacHelper.of({
    info,
    capture,
    act,
    cancelAct,
    pointerHome,
    extended,
    stop,
    stops: Stream.fromPubSub(stops),
    prompts: Stream.fromPubSub(prompts),
    exits: Stream.fromPubSub(exits),
    gone: Stream.fromPubSub(gone),
    lost: Stream.fromPubSub(lostHelpers),
    frames: Stream.fromPubSub(frames),
    stream,
    openLauncher,
    status,
    notice,
    reply,
    answer,
    speak,
    play,
    reader,
    voice,
    live: Stream.fromPubSub(live),
    liveSession,
    liveUnavailable,
    liveResult,
    listening,
    cursor,
    ack,
    ...(platform === "darwin" ? { cards, sessionPill, call, replies } : {}),
    ...(windows ? { controlKeys: Stream.fromPubSub(controlKeys) } : {}),
  });
  const surface = windows ? yield* TandemSurface.attached : undefined;
  if (surface === undefined) return helper;
  return yield* TandemSurface.drawnBy(helper, surface, yield* TandemLocalHearing.ears);
});

export const layerMacHelper = Layer.effect(MacHelper, makeMacHelper());

export const layer = Layer.effect(DesktopControl, make()).pipe(
  // The same SpeechService dictation uses, so both fetch the silence model one at a time.
  Layer.provide(
    layerMacHelper.pipe(
      Layer.provide(SpeechService.layer.pipe(Layer.provide(SpeechCleanupTagger.layer))),
      Layer.provide(SpeechModelStore.layer),
    ),
  ),
  // The same LocalSpeechSynthesis layer Read Aloud uses, so both share one model and runtime.
  Layer.provide(
    TandemVoice.layer.pipe(
      Layer.provide(LocalSpeechSynthesis.layer),
      Layer.provide(SpeechModelStore.layer),
    ),
  ),
  // desktop_step reads the same click finder to decide how to send clicks.
  Layer.provideMerge(ClickFinder.layer),
  Layer.provide(Layer.effect(Turns, makeTurns())),
  Layer.provide(TandemSession.layer),
  Layer.provide(TandemTaskLedger.layer),
);

/** Opens the pill from The Hub's own interface; refuses while the `desktop_control` flag is off. */
export class DesktopLauncher extends Context.Service<
  DesktopLauncher,
  {
    readonly open: Effect.Effect<void, DesktopControlUnavailableError>;
    readonly pingPill: (text: string) => Effect.Effect<void>;
    readonly useThread: (
      threadId: ThreadId,
    ) => Effect.Effect<TandemUseThreadResult, DesktopControlUnavailableError>;
    readonly pillThread: Effect.Effect<ThreadId | undefined>;
    readonly voiceState: Effect.Effect<TandemVoiceState, DesktopControlUnavailableError>;
    readonly previewVoice: (
      input: TandemVoicePreviewInput,
    ) => Effect.Effect<TandemVoicePreviewResult, DesktopControlUnavailableError>;
  }
>()("t3/desktopControl/DesktopControl/DesktopLauncher") {}

const toUnavailable = (error: DesktopControlError) =>
  error._tag === "DesktopControlUnavailableError" ? error : unavailable(error.message);

const launcherOff = () =>
  unavailable("Desktop control is off. Start The Hub with the desktop_control flag.");

/** Opens the pill; servers built without the launcher layer (tests, the CLI) answer as if it were off. */
export const openLauncher = (launcher: Option.Option<DesktopLauncher["Service"]>) =>
  Option.match(launcher, {
    onNone: () => Effect.fail(launcherOff()),
    onSome: (found) => found.open,
  });

/** Makes a thread the pill's, from The Hub's own interface. */
export const useThread = (
  launcher: Option.Option<DesktopLauncher["Service"]>,
  threadId: ThreadId,
) =>
  Option.match(launcher, {
    onNone: () => Effect.fail(launcherOff()),
    onSome: (found) => found.useThread(threadId),
  });

export const voiceState = (launcher: Option.Option<DesktopLauncher["Service"]>) =>
  Option.match(launcher, {
    onNone: () => Effect.fail(launcherOff()),
    onSome: (found) => found.voiceState,
  });

export const previewVoice = (
  launcher: Option.Option<DesktopLauncher["Service"]>,
  input: TandemVoicePreviewInput,
) =>
  Option.match(launcher, {
    onNone: () => Effect.fail(launcherOff()),
    onSome: (found) => found.previewVoice(input),
  });

export const pillThread = (launcher: Option.Option<DesktopLauncher["Service"]>) =>
  Option.match(launcher, {
    onNone: () => Effect.undefined,
    onSome: (found) => found.pillThread,
  });

/** Built at startup, so the helper and its pill are up whenever desktop control is on. */
export const layerLauncher = Layer.unwrap(
  Effect.map(Effect.serviceOption(FeatureFlags.FeatureFlags), (flags) =>
    Option.isSome(flags) && flags.value.desktopControl
      ? Layer.effect(
          DesktopLauncher,
          Effect.map(DesktopControl, (desktop) =>
            DesktopLauncher.of({
              open: desktop.openLauncher.pipe(Effect.mapError(toUnavailable)),
              pingPill: desktop.pingPill,
              pillThread: desktop.pillThread,
              voiceState: desktop.voiceState,
              previewVoice: Effect.fn("DesktopLauncher.previewVoice")(function* (input) {
                return yield* desktop.previewVoice(input).pipe(Effect.mapError(toUnavailable));
              }),
              useThread: Effect.fn("DesktopLauncher.useThread")(function* (threadId) {
                return yield* desktop.useThread(threadId).pipe(Effect.mapError(toUnavailable));
              }),
            }),
          ),
        ).pipe(Layer.provide(layer))
      : Layer.succeed(
          DesktopLauncher,
          DesktopLauncher.of({
            open: Effect.fail(launcherOff()),
            pingPill: Effect.fn("DesktopLauncher.pingPill")(() => Effect.void),
            pillThread: Effect.undefined,
            useThread: Effect.fn("DesktopLauncher.useThread")(function* () {
              return yield* launcherOff();
            }),
            voiceState: Effect.fail(launcherOff()),
            previewVoice: Effect.fn("DesktopLauncher.previewVoice")(function* () {
              return yield* launcherOff();
            }),
          }),
        ),
  ),
);
