import {
  CommandId,
  DesktopCommandError,
  type DesktopActLineResult,
  type DesktopActResult,
  type DesktopControlError,
  DesktopControlUnavailableError,
  type DesktopInk,
  type DesktopObserveResult,
  MessageId,
  type OrchestrationV2RunStatus,
  type RunId,
  TANDEM_MESSAGE_ID_PREFIX,
  type ThreadId,
} from "@t3tools/contracts";
import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { INSTALL_IDENTITY } from "@t3tools/shared/installIdentity";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";
import * as ClickFinder from "./ClickFinder.ts";
import { ANSWER_CALLOUT, answerCalloutChange, pillLine, pillTitle } from "./PillAnswer.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  type DesktopCommand,
  type Ink,
  type MouseButton,
  type MoveSpeedPreset,
  parseCommands,
  type Point,
  type RasterTool,
} from "./Commands.ts";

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
  revises: Schema.optional(Schema.Boolean),
});
const HelperClosed = Schema.Struct({ event: Schema.Literal("closed") });
const HelperOpened = Schema.Struct({ event: Schema.Literal("opened") });
const HelperHeard = Schema.Struct({ event: Schema.Literal("heard") });
/** From the pill: the user opening it, a request they typed or said, or closing it, which ends its session. */
export type PillEvent =
  | { readonly kind: "opened" }
  /** `revises`: the pill resent, whole, a request it had sent before the user finished it. */
  | { readonly kind: "prompt"; readonly text: string; readonly revises?: boolean }
  | { readonly kind: "closed" }
  /** The user is still talking into the pill (careful voice only); at most once a second. */
  | { readonly kind: "heard" };
/** Why a batch ended early: a stop, steering, or the user taking back the pointer. */
const BatchStop = Schema.Literals(["escape", "button", "shortcut", "steer", "user-input"]);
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
});
export type HelperInfo = typeof HelperInfo.Type;
type HelperDisplay = HelperInfo["displays"][number];

const HelperActOutput = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      status: Schema.Literals(["done", "failed"]),
      detail: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
      ms: Schema.optional(Schema.Number),
    }),
  ),
  stopped: Schema.optional(BatchStop),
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
    /** A JPEG of the display, or of `rect` in its points, at `size` pixels, base64. */
    readonly capture: (
      displayId: number,
      size: { readonly width: number; readonly height: number },
      options?: CaptureOptions,
    ) => Effect.Effect<string, DesktopControlUnavailableError>;
    readonly act: (
      steps: ReadonlyArray<HelperStep>,
    ) => Effect.Effect<HelperActOutput, DesktopControlUnavailableError>;
    /** Ends the helper, which takes its cursor and ink off the screen. */
    readonly stop: Effect.Effect<void>;
    /** The user stopping the agent from the Mac: Escape twice, the pill's Stop, or the shortcut. */
    readonly stops: Stream.Stream<StopReason>;
    readonly prompts: Stream.Stream<PillEvent>;
    /** The helper ended without being asked to, as on a crash. */
    readonly exits: Stream.Stream<void>;
    /** Opens the pill's composer. */
    readonly openLauncher: Effect.Effect<void, DesktopControlUnavailableError>;
    /** The agent's turn, for the pill: working, or over with a last word. */
    readonly status: (
      working: boolean,
      text: string,
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** The answer card under the pill, which Tandem now only clears (empty), as Skydive has none. */
    readonly reply: (text: string) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** New words for a callout already on screen, grown in place; false when none has that name. */
    readonly calloutText: (
      name: string,
      text: string,
    ) => Effect.Effect<boolean, DesktopControlUnavailableError>;
    /** Whether the pill waits for finished sentences before it sends speech. */
    readonly voice: (careful: boolean) => Effect.Effect<void, DesktopControlUnavailableError>;
  }
>()("t3/desktopControl/DesktopControl/MacHelper") {}

/** A thread's turns, as desktop control needs them: which run is current, and ending it. */
export class Turns extends Context.Service<
  Turns,
  {
    /** The thread's active run, else its latest; null when the thread is gone or unreadable. */
    readonly current: (
      threadId: ThreadId,
    ) => Effect.Effect<{ readonly run: RunId | null; readonly running: boolean } | null>;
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
    ) => Effect.Effect<void, DesktopControlUnavailableError>;
    /** A new thread in the scratch project for the user's request, with `like`'s model if set. */
    readonly launch: (
      text: string,
      like: ThreadId | undefined,
    ) => Effect.Effect<ThreadId, DesktopControlUnavailableError>;
    /** Every change of every run's status. */
    readonly runs: Stream.Stream<{
      readonly threadId: ThreadId;
      readonly status: OrchestrationV2RunStatus;
    }>;
    /** Every assistant message as it streams: the whole text so far. */
    readonly answers: Stream.Stream<{ readonly threadId: ThreadId; readonly text: string }>;
  }
>()("t3/desktopControl/DesktopControl/Turns") {}

/** What the agent replies, with careful voice on, while it waits for the rest of a request. */
const WAITING_REPLY = "…";
const isWaiting = (text: string) => ["…", "..."].includes(text.trim());

// The agent sees only the text, so it says where the request came from and what to reach for.
// Readability comes first: a glass card beside the thing asked about, never over it.
const ON_SCREEN = ` When I ask about something specific on screen, answer on screen beside it: first draw \`callout X Y W H "…" id ${ANSWER_CALLOUT}\`, where X Y W H is the box around the thing it is about in screenshot pixels, then write the answer as your reply. Tandem streams your reply into that glass card next to the box as you write it, so it never covers the thing, and the pill only shows what I asked. Keep it to a sentence or two. A reply to a general question stays one short line in the pill.`;

// Speech can arrive in pieces; with careful voice on, an unfinished piece gets no answer at all.
const fromPill = (text: string, patient: boolean, answerOnScreen = false) =>
  `[Said or typed in the Tandem pill on my Mac, about what's on my screen. Look with desktop_observe and act with desktop_act.${
    patient
      ? ` When I speak, this is live speech-to-text from my microphone: words can be misheard (names especially), so read for what I most likely meant; fillers like "um" are left in; and one request can reach you as several messages while I'm still talking, each continuing the ones before. Act or answer only once what I said reads as a complete request. If it may still be unfinished, don't act and don't answer: reply with only "${WAITING_REPLY}", and the rest will come as my next message. Don't ask me to go on.`
      : ""
  } Your reply shows in the pill as one short line: when you did what I asked, reply only "Done." and don't describe it. Answer in one short sentence only when I asked a question or you need something from me.${answerOnScreen ? ON_SCREEN : ""}]\n\n${text}`;

// Orchestration cannot take back a sent message, so the agent is told which request this replaces.
const revisedFromPill = (text: string, patient: boolean, answerOnScreen: boolean) =>
  fromPill(
    `[This replaces my last message from the pill, which was sent before I finished. Act on this one.]\n\n${text}`,
    patient,
    answerOnScreen,
  );

const CLARIFY =
  "[Nothing more came from the Tandem pill. If you still can't act on what I said, ask me in one short sentence for what you need; your question shows in the pill. If you can act now, do.]";

const makeTurns = Effect.fn("Turns.make")(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const couldNot = (what: string) => () =>
    unavailable(`The Hub could not ${what} the request from the pill.`);
  const patient = settings.getSettings.pipe(
    Effect.map((current) => current.desktopControlCarefulVoice),
    Effect.orElseSucceed(() => false),
  );
  const answerOnScreen = settings.getSettings.pipe(
    Effect.map((current) => current.tandemAnswerOnScreen),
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
  return Turns.of({
    current: Effect.fn("Turns.current")(function* (threadId) {
      const shell = yield* shellOf(threadId);
      return shell === null
        ? null
        : { run: shell.activeRunId ?? shell.latestRunId, running: shell.activeRunId !== null };
    }),
    send: Effect.fn("Turns.send")(function* (threadId, text, revises) {
      const shell = yield* shellOf(threadId);
      if (shell === null) return yield* couldNot("send")();
      const careful = yield* patient;
      const onScreen = yield* answerOnScreen;
      const dispatch = Effect.fn("Turns.dispatch")(function* (mode: "auto" | "restart") {
        const id = yield* random.uuidV4();
        yield* threads.sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`desktop-pill:${id}`),
          threadId,
          messageId: MessageId.make(`${TANDEM_MESSAGE_ID_PREFIX}${id}`),
          text:
            revises === true
              ? revisedFromPill(text, careful, onScreen)
              : fromPill(text, careful, onScreen),
          attachments: [],
          mode,
          createdBy: "user",
          creationSource: "server",
        });
      });
      // A turn that can't be restarted (or just ended) takes the revision as its next message.
      yield* (
        revises === true && shell.activeRunId !== null
          ? dispatch("restart").pipe(Effect.catch(() => dispatch("auto")))
          : dispatch("auto")
      ).pipe(Effect.mapError(couldNot("send")));
      yield* snooze(threadId);
    }),
    launch: Effect.fn("Turns.launch")(function* (text, like) {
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
      const launched = yield* launches
        .launch({
          commandId: CommandId.make(`desktop-pill:${id}`),
          projectId,
          title: text.slice(0, 80),
          generateTitle: true,
          modelSelection,
          runtimeMode: model?.runtimeMode ?? "full-access",
          interactionMode: "default",
          // Kept together in the sidebar, apart from the user's own threads.
          group: { id: "tandem", name: "Tandem" },
          workspaceStrategy: { type: "root" },
          initialMessage: {
            messageId: MessageId.make(`${TANDEM_MESSAGE_ID_PREFIX}${id}`),
            text: fromPill(text, careful, current?.tandemAnswerOnScreen === true),
            attachments: [],
          },
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(Effect.mapError(couldNot("start a thread for")));
      yield* snooze(launched.threadId);
      return launched.threadId;
    }),
    runs: orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "run.created" || event.type === "run.updated"),
      Stream.map((event) => ({ threadId: event.payload.threadId, status: event.payload.status })),
      Stream.catchCause(() => Stream.empty),
    ),
    answers: orchestrator.streamDomainEvents.pipe(
      Stream.filter((event) => event.type === "message.updated"),
      Stream.map((event) => event.payload),
      Stream.filter((message) => message.role === "assistant"),
      Stream.map((message) => ({ threadId: message.threadId, text: message.text })),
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
      const shell = yield* shellOf(threadId);
      if (shell === null) return;
      const id = yield* random.uuidV4();
      yield* threads
        .sendToThread({
          projectId: shell.projectId,
          commandId: CommandId.make(`tandem-nudge:${id}`),
          threadId,
          messageId: MessageId.make(`tandem-nudge:${id}`),
          text: CLARIFY,
          attachments: [],
          mode: "auto",
          createdBy: "user",
          creationSource: "server",
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Desktop control could not ask the pill's thread to clarify", {
              threadId,
              cause,
            }),
          ),
        );
      yield* snooze(threadId);
    }),
  });
});

/** The thread whose agent is calling, which a stop interrupts. */
export interface Caller {
  readonly threadId?: ThreadId | undefined;
}

export class DesktopControl extends Context.Service<
  DesktopControl,
  {
    readonly observe: (
      input: { readonly display?: number | undefined },
      caller: Caller,
    ) => Effect.Effect<DesktopObserveResult, DesktopControlError>;
    readonly act: (
      input: { readonly display?: number | undefined; readonly commands: string },
      caller: Caller,
    ) => Effect.Effect<DesktopActResult, DesktopControlError>;
    /** Opens the pill's composer on the Mac, for The Hub's own button. */
    readonly openLauncher: Effect.Effect<void, DesktopControlError>;
  }
>()("t3/desktopControl/DesktopControl") {}

const unavailable = (reason: string) => new DesktopControlUnavailableError({ reason });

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
/** Above this shrink, as on an ultrawide, a description is found again on a closer look. */
const ZOOM_ABOVE_SHRINK = 1.6;

const STOPPED: Readonly<Record<StopReason, string>> = {
  escape: "The user pressed Escape twice",
  button: "The user pressed Stop",
  shortcut: "The user pressed Control-Option-Escape",
};

/** A pill request stopped the batch; it is the thread's next message. */
const STEERED =
  "The user sent you a new request from the Tandem pill, which stopped these actions. It's the next message in this thread: read it and follow it.";
const USER_INTERRUPTED =
  "Blocked or interrupted by user input. Earlier commands may already have taken effect; check a fresh screenshot before continuing.";

/** The pill's last word for a run that ended. */
const FINISHED: Partial<Record<OrchestrationV2RunStatus, string>> = {
  completed: "Done",
  interrupted: "Stopped",
  cancelled: "Stopped",
  rolled_back: "Stopped",
  failed: "Failed",
};
/** Restart a helper that ended on its own after this long. */
const HELPER_RESTART = Duration.seconds(1);
const ANSWER_BATCH = Duration.millis(120);
const QUIET_REPLY_WORDS = 3;
/** Quiet from the pill, after a turn that waited for more, before the agent is asked to clarify. */
const CLARIFY_AFTER = Duration.seconds(4);
const wordCount = (text: string) => text.split(/\s+/).filter((word) => word !== "").length;

/** An answer as the pill shows it: plain text, without Markdown's marks. */
const plainAnswer = (markdown: string) =>
  markdown
    .replace(/^ {0,3}(```|~~~).*$/gm, "")
    .replace(/^ {0,3}#{1,6}\s+/gm, "")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export const make = Effect.fn("DesktopControl.make")(function* () {
  const helper = yield* MacHelper;
  const finder = yield* ClickFinder.ClickFinder;
  const turns = yield* Turns;
  const layerScope = yield* Effect.scope;
  const settings = yield* ServerSettingsService;
  const platform = yield* HostProcess.Platform;
  const config = yield* ServerConfig.ServerConfig;
  const permissionHolder =
    config.mode === "desktop"
      ? INSTALL_IDENTITY.productName
      : "the app that started The Hub server (for example your terminal)";

  // The thread that last used the desktop, and per stopped thread the run the user stopped.
  const owner = yield* Ref.make<ThreadId | undefined>(undefined);
  const stopped = yield* Ref.make(new Map<ThreadId, RunId | null>());

  // A stop ends the agent's turn. Its later calls in that turn are refused, so a model that keeps
  // going anyway cannot touch the desktop again until the user sends a new message.
  const onStop = Effect.fn("DesktopControl.onStop")(function* (reason: StopReason) {
    const threadId = yield* Ref.get(owner);
    if (threadId === undefined) return;
    const current = yield* turns.current(threadId);
    if (current === null) return;
    yield* Ref.update(stopped, (map) => new Map(map).set(threadId, current.run));
    yield* turns.interrupt(threadId, `${STOPPED[reason]}, which stops Tandem`);
  });
  yield* helper.stops.pipe(Stream.runForEach(onStop), Effect.forkScoped);

  // While desktop control is on, the helper runs, so the pill and its shortcuts are always there.
  const wanted = settings.getSettings.pipe(
    Effect.map((current) => platform === "darwin" && current.enableDesktopControl),
    Effect.orElseSucceed(() => false),
  );
  // Starting the helper and telling it how to listen; it forgets on a restart, so this runs then too.
  const keep = Effect.gen(function* () {
    if (!(yield* wanted)) return yield* helper.stop;
    const careful = yield* settings.getSettings.pipe(
      Effect.map((current) => current.desktopControlCarefulVoice),
      Effect.orElseSucceed(() => false),
    );
    yield* helper.voice(careful).pipe(Effect.ignore);
  });
  yield* keep.pipe(Effect.forkScoped);
  yield* settings.streamChanges.pipe(
    Stream.map(
      (current) => `${current.enableDesktopControl}:${current.desktopControlCarefulVoice}`,
    ),
    Stream.changes,
    Stream.runForEach(() => keep),
    Effect.forkScoped,
  );
  yield* helper.exits.pipe(
    Stream.runForEach(() => Effect.sleep(HELPER_RESTART).pipe(Effect.andThen(keep))),
    Effect.forkScoped,
  );

  // The pill shows the owner's turn. Only changes reach the helper, which queues behind a batch.
  const shown = yield* Ref.make<string | undefined>(undefined);
  const show = Effect.fn("DesktopControl.show")(function* (working: boolean, text: string) {
    const key = `${working}:${text}`;
    if ((yield* Ref.getAndSet(shown, key)) === key || !(yield* wanted)) return;
    yield* helper.status(working, text).pipe(Effect.ignore);
  });
  // While the pill is open, its requests go to one thread (see onPrompt); closing it ends that.
  const session = yield* Ref.make<ThreadId | undefined>(undefined);
  // What the pill says it is working on: the latest request, so a revision visibly replaces it.
  const title = yield* Ref.make("");
  // The latest words of each turn, kept before batching so a finished run can show them at once.
  const lastAnswer = yield* Ref.make<{ readonly threadId?: ThreadId; readonly text: string }>({
    text: "",
  });
  // The thread whose answer callout is on screen; its reply streams into the card, not the pill.
  const calloutOf = yield* Ref.make<ThreadId | undefined>(undefined);
  // A turn that only waited for the rest of the request ends with nothing on the pill, not "Done".
  // If the rest doesn't come and the user has stopped talking, the agent is asked to clarify.
  const waiting = yield* Ref.make(new Set<ThreadId>());
  const lastHeard = yield* Ref.make(0);
  const heard = Ref.update(lastHeard, (n) => n + 1);
  const askLater = Effect.fn("DesktopControl.askLater")(function* (threadId: ThreadId) {
    const mark = yield* Ref.updateAndGet(lastHeard, (n) => n + 1);
    yield* Effect.gen(function* () {
      yield* Effect.sleep(CLARIFY_AFTER);
      if ((yield* Ref.get(lastHeard)) !== mark) return;
      if ((yield* Ref.get(session)) !== threadId) return;
      if (!(yield* Ref.get(waiting)).has(threadId)) return;
      yield* turns.nudge(threadId);
    }).pipe(Effect.forkIn(layerScope));
  });
  yield* turns.runs.pipe(
    Stream.runForEach(({ threadId, status }) =>
      Effect.gen(function* () {
        if (threadId !== (yield* Ref.get(owner))) return;
        const word = FINISHED[status];
        if (word === undefined) return yield* show(true, (yield* Ref.get(title)) || "Thinking");
        const quiet = word === "Done" && (yield* Ref.get(waiting)).has(threadId);
        // As in Skydive there is no answer card: a short answer is the pill's last line.
        const last = yield* Ref.get(lastAnswer);
        const answer =
          word === "Done" && last.threadId === threadId && (yield* Ref.get(calloutOf)) !== threadId
            ? pillLine(last.text)
            : "";
        yield* show(false, quiet ? "" : answer || word);
        if (quiet) yield* askLater(threadId);
      }),
    ),
    Effect.forkScoped,
  );

  // While the pill is open, its requests go to one thread: the one using the desktop if it is
  // running, else the session's. Closing the pill ends the session; the next request starts a thread.
  // The session's answers stream into its answer callout when one is open. Updates come in bursts;
  // only the latest of each short window reaches the helper, which waits behind a running batch.
  const answered = yield* Ref.make("");
  yield* turns.answers.pipe(
    Stream.tap(({ threadId, text }) => {
      const plain = plainAnswer(text);
      return Ref.set(lastAnswer, {
        threadId,
        text: isWaiting(plain) || wordCount(plain) <= QUIET_REPLY_WORDS ? "" : plain,
      });
    }),
    Stream.tap(({ threadId, text }) =>
      Ref.update(waiting, (all) => {
        if (isWaiting(text) === all.has(threadId)) return all;
        const next = new Set(all);
        if (isWaiting(text)) next.add(threadId);
        else next.delete(threadId);
        return next;
      }),
    ),
    Stream.filterEffect(({ threadId }) =>
      Ref.get(session).pipe(Effect.map((current) => current === threadId)),
    ),
    Stream.groupedWithin(256, ANSWER_BATCH),
    Stream.runForEach((batch) =>
      Effect.gen(function* () {
        const last = batch.at(-1);
        const text = plainAnswer(last?.text ?? "");
        if (last !== undefined && (yield* Ref.get(calloutOf)) === last.threadId) {
          if (text === "" || isWaiting(text)) return;
          if ((yield* Ref.getAndSet(answered, text)) === text) return;
          const grown = yield* helper
            .calloutText(ANSWER_CALLOUT, text)
            .pipe(Effect.orElseSucceed(() => false));
          if (grown) return;
          // The card was dismissed by hand; the answer shows in the pill instead.
          yield* Ref.set(calloutOf, undefined);
        }
      }),
    ),
    Effect.forkScoped,
  );
  const onPrompt = Effect.fn("DesktopControl.onPrompt")(function* (text: string, revises: boolean) {
    // New words make the last answer stale: it goes before the new request is worked on.
    yield* Ref.set(answered, "");
    yield* Ref.set(lastAnswer, { text: "" });
    yield* Ref.set(title, pillTitle(text));
    yield* helper.reply("").pipe(Effect.ignore);
    if ((yield* Ref.getAndSet(calloutOf, undefined)) !== undefined) {
      yield* helper
        .act([{ kind: "clear", id: undefined, name: ANSWER_CALLOUT }])
        .pipe(Effect.ignore);
    }
    const using = yield* Ref.get(owner);
    const running = using !== undefined && (yield* turns.current(using))?.running === true;
    const current = yield* Ref.get(session);
    const target = running ? using : current;
    // The cut-off request went to the session's thread; anywhere else the revision is a new request.
    const sent =
      target === undefined
        ? false
        : yield* turns.send(target, text, revises && target === current).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
    const threadId = sent && target !== undefined ? target : yield* turns.launch(text, using);
    yield* Ref.set(session, threadId);
    yield* Ref.set(owner, threadId);
    yield* show(true, (yield* Ref.get(title)) || "Thinking");
  });

  const admit = Effect.fn("DesktopControl.admit")(function* (caller: Caller) {
    const threadId = caller.threadId;
    if (threadId === undefined) return;
    const map = yield* Ref.get(stopped);
    if (map.has(threadId)) {
      const current = yield* turns.current(threadId);
      if (current !== null && current.run === map.get(threadId)) {
        return yield* unavailable(
          "The user stopped Tandem for this turn. Don't use it again until they send a new message.",
        );
      }
      yield* Ref.update(stopped, (all) => {
        const next = new Map(all);
        next.delete(threadId);
        return next;
      });
    }
    yield* Ref.set(owner, threadId);
  });

  const ready = Effect.gen(function* () {
    if (platform !== "darwin") {
      return yield* unavailable("Desktop control works only when The Hub server runs on macOS.");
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
  interface Shot extends ClickFinder.Frame {
    readonly displayId: number;
    readonly takenAt: number;
  }
  const latest = yield* Ref.make<Shot | undefined>(undefined);
  const lastAction = yield* Ref.make(0);
  const lastCall = yield* Ref.make(0);
  const streamed = yield* Ref.make<HelperDisplay | undefined>(undefined);
  const streaming = yield* Ref.make(false);
  const pillOpen = yield* Ref.make(false);

  const shoot = Effect.fn("DesktopControl.shoot")(function* (
    display: HelperDisplay,
    quiet: boolean,
  ) {
    const size = imageSize(display);
    const data = yield* helper.capture(display.id, size, { quiet });
    const shot: Shot = {
      data,
      width: size.width,
      height: size.height,
      displayId: display.id,
      takenAt: yield* Clock.currentTimeMillis,
    };
    const previous = yield* Ref.getAndSet(latest, shot);
    if (previous?.data !== data) yield* Effect.forkIn(finder.prefetch(shot), layerScope);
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
    if (!info.screenRecording) return;
    const index = displayOf(info.displays, info.pointer);
    const display = info.displays[index === -1 ? 0 : index];
    if (display === undefined) return;
    yield* Ref.set(streamed, display);
    yield* shoot(display, true);
    if (!(yield* Ref.getAndSet(streaming, true))) yield* Effect.forkIn(stream, layerScope);
  });
  yield* helper.prompts.pipe(
    Stream.runForEach((event) =>
      (event.kind === "opened"
        ? watchScreen().pipe(Effect.ignore)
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
                Effect.andThen(Ref.set(session, undefined)),
                Effect.andThen(Ref.set(answered, "")),
                Effect.andThen(heard),
              )
            : heard.pipe(Effect.andThen(onPrompt(event.text, event.revises === true)))
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Desktop control could not take the pill's request", {
            reason: error.reason,
          }).pipe(Effect.andThen(show(false, "Couldn't send"))),
        ),
      ),
    ),
    Effect.forkScoped,
  );

  /** A description to global points: once on the frame, then zoomed in when it was shrunk a lot. */
  const locate = Effect.fn("DesktopControl.locate")(function* (
    display: HelperDisplay,
    description: string,
  ) {
    const shot = yield* frameOf(display);
    const rough = yield* finder.locate(shot, description);
    const x = display.x + (rough.x / 1000) * display.width;
    const y = display.y + (rough.y / 1000) * display.height;
    if (display.width / shot.width < ZOOM_ABOVE_SHRINK) return { x, y };
    // An ultrawide shrunk to the image limit is too small to read, so look again at its half.
    const width = display.width / 2;
    const left = Math.min(Math.max(x - display.x - width / 2, 0), display.width - width);
    const size = imageSize({ width, height: display.height });
    const data = yield* helper.capture(display.id, size, {
      rect: { x: left, y: 0, width, height: display.height },
    });
    const fine = yield* finder.locate({ data, ...size }, description);
    return {
      x: display.x + left + (fine.x / 1000) * width,
      y: display.y + (fine.y / 1000) * display.height,
    };
  });

  const observe = Effect.fn("DesktopControl.observe")(function* (
    input: { readonly display?: number | undefined },
    caller: Caller,
  ) {
    yield* admit(caller);
    const info = yield* ready;
    if (!info.screenRecording) return yield* noScreenRecording();
    const { index: displayIndex, display } = yield* pickDisplay(info, input.display);
    yield* touch(display);
    const size = imageSize(display);
    const shot = yield* frameOf(display);
    const px = (info.pointer.x - display.x) * size.scale;
    const py = (info.pointer.y - display.y) * size.scale;
    const onDisplay = px >= 0 && py >= 0 && px < size.width && py < size.height;
    return {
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

  const act = Effect.fn("DesktopControl.act")(function* (
    input: { readonly display?: number | undefined; readonly commands: string },
    caller: Caller,
  ) {
    yield* admit(caller);
    const info = yield* ready;
    const { display } = yield* pickDisplay(info, input.display);
    const size = imageSize(display);
    const parsed = parseCommands(input.commands, size);
    if (!parsed.ok) {
      return yield* new DesktopCommandError({ line: parsed.line, reason: parsed.reason });
    }
    const calloutChange = answerCalloutChange(parsed.lines.map(({ command }) => command));
    if (calloutChange !== undefined) {
      yield* Ref.set(calloutOf, calloutChange === "opened" ? caller.threadId : undefined);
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
    const flush = Effect.gen(function* () {
      if (pending.length === 0) return true;
      const run = pending;
      pending = [];
      const output = yield* helper.act(run.map(({ step }) => step));
      yield* Ref.set(lastAction, yield* Clock.currentTimeMillis);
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
      return (
        output.stopped === undefined &&
        output.results.length === run.length &&
        output.results.every((result) => result.status === "done")
      );
    });

    for (const [index, { command, line }] of parsed.lines.entries()) {
      const described = describedOf(command);
      if (described === undefined) {
        pending.push({ index, step: stepOf(command, undefined) });
        continue;
      }
      if (!(yield* flush)) break;
      const started = yield* Clock.currentTimeMillis;
      const point = yield* locate(display, described).pipe(Effect.result);
      const ms = (yield* Clock.currentTimeMillis) - started;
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
    return stopped === undefined
      ? { results: all }
      : {
          results: all,
          stopped:
            stopped === "steer"
              ? STEERED
              : stopped === "user-input"
                ? USER_INTERRUPTED
                : `${STOPPED[stopped]}, which stops Tandem and ends this turn.`,
        };
  });

  const openLauncher = ready.pipe(Effect.andThen(helper.openLauncher));

  return DesktopControl.of({ observe, act, openLauncher });
});

const decodeInfo = Schema.decodeUnknownEffect(HelperInfo);
const decodeAct = Schema.decodeUnknownEffect(HelperActOutput);
const decodeCapture = Schema.decodeUnknownEffect(Schema.Struct({ data: Schema.String }));
const decodeFound = Schema.decodeUnknownEffect(Schema.Struct({ found: Schema.Boolean }));
const Reply = Schema.Struct({
  id: Schema.Number,
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
});
const decodeReply = Schema.decodeUnknownEffect(Reply);
const isHelperStop = Schema.is(HelperStop);
const isHelperPrompt = Schema.is(HelperPrompt);
const isHelperClosed = Schema.is(HelperClosed);
const isHelperOpened = Schema.is(HelperOpened);
const isHelperHeard = Schema.is(HelperHeard);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const HELPER_NAME = "t3-desktop-control";

interface Running {
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
  readonly replies: Queue.Queue<Option.Option<unknown>>;
}

const makeMacHelper = Effect.fn("MacHelper.make")(function* () {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const architecture = yield* HostProcess.Architecture;
  const layerScope = yield* Effect.scope;
  const lock = yield* Semaphore.make(1);
  const current = yield* Ref.make(Option.none<Running>());
  const stops = yield* PubSub.unbounded<StopReason>();
  const prompts = yield* PubSub.unbounded<PillEvent>();
  const exits = yield* PubSub.unbounded<void>();
  let nextId = 1;

  // An override, the path the desktop app passes, then a build in this checkout (dev servers).
  const candidates = [
    environment.T3CODE_DESKTOP_CONTROL_HELPER,
    config.desktopControlHelperPath,
    path.resolve(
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
      `Desktop control needs ${INSTALL_IDENTITY.productName}'s desktop app on a Mac; its helper is missing from this install.`,
    );
  });

  const end = (running: Running) =>
    Ref.set(current, Option.none()).pipe(Effect.andThen(Scope.close(running.scope, Exit.void)));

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
        Effect.mapError(() => unavailable("The macOS desktop helper could not start.")),
      );
    const replies = yield* Queue.unbounded<Option.Option<unknown>>();
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      // Lines with no id are the helper's own events; the rest answer requests in order.
      Stream.runForEach((value) =>
        isHelperStop(value)
          ? PubSub.publish(stops, value.reason)
          : isHelperPrompt(value)
            ? PubSub.publish(prompts, {
                kind: "prompt",
                text: value.text,
                ...(value.revises === true ? { revises: true } : {}),
              })
            : isHelperClosed(value)
              ? PubSub.publish(prompts, { kind: "closed" })
              : isHelperOpened(value)
                ? PubSub.publish(prompts, { kind: "opened" })
                : isHelperHeard(value)
                  ? PubSub.publish(prompts, { kind: "heard" })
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
                  Effect.andThen(PubSub.publish(exits, undefined)),
                )
              : Effect.void,
          ),
        ),
      ),
      Effect.forkIn(scope),
    );
    yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
    const running: Running = { scope, handle, replies };
    yield* Ref.set(current, Option.some(running));
    return running;
  });

  // The helper answers one request at a time, in order, so a request is one line out and the next
  // line back.
  const request = (body: Record<string, unknown>, timeout: Duration.Input | undefined) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const running = Option.getOrUndefined(yield* Ref.get(current)) ?? (yield* start);
        const id = nextId++;
        const lost = (reason: string) =>
          end(running).pipe(Effect.andThen(Effect.fail(unavailable(reason))));
        const line = yield* encodeRequest({ ...body, id }).pipe(
          Effect.catch(() => lost("The Hub could not encode a desktop helper request.")),
        );
        yield* Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), running.handle.stdin).pipe(
          Effect.catch(() => lost("The macOS desktop helper stopped.")),
        );
        const take = Queue.take(running.replies);
        const next =
          timeout === undefined
            ? take.pipe(Effect.asSome)
            : take.pipe(Effect.timeoutOption(timeout));
        const reply = yield* next;
        if (Option.isNone(reply)) return yield* lost("The macOS desktop helper did not answer.");
        if (Option.isNone(reply.value)) return yield* lost("The macOS desktop helper stopped.");
        const value = reply.value.value;
        const header = yield* decodeReply(value).pipe(
          Effect.catch(() =>
            lost("The macOS desktop helper answered in a form The Hub does not read."),
          ),
        );
        if (header.id !== id) {
          return yield* lost("The macOS desktop helper answered out of order.");
        }
        if (!header.ok) {
          return yield* unavailable(
            `The macOS desktop helper failed: ${header.error ?? "unknown"}.`,
          );
        }
        return value;
      }),
    );

  const unreadable = () =>
    unavailable("The macOS desktop helper answered in a form The Hub does not read.");

  const info = request({ op: "info" }, Duration.seconds(10)).pipe(
    Effect.flatMap((value) => decodeInfo(value).pipe(Effect.mapError(unreadable))),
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
    ).pipe(
      Effect.flatMap((value) => decodeCapture(value).pipe(Effect.mapError(unreadable))),
      Effect.map(({ data }) => data),
    );

  // A batch can wait as long as its lines say, so it has no timeout; the user's stop ends it.
  const act = (steps: ReadonlyArray<HelperStep>) =>
    request({ op: "act", steps }, undefined).pipe(
      Effect.flatMap((value) => decodeAct(value).pipe(Effect.mapError(unreadable))),
    );

  const stop = lock.withPermits(1)(
    Ref.get(current).pipe(Effect.flatMap(Option.match({ onNone: () => Effect.void, onSome: end }))),
  );

  const done = (value: unknown) =>
    decodeReply(value).pipe(Effect.mapError(unreadable), Effect.asVoid);
  const openLauncher = request({ op: "launcher" }, Duration.seconds(10)).pipe(Effect.flatMap(done));
  const status = (working: boolean, text: string) =>
    request({ op: "status", working, text }, undefined).pipe(Effect.flatMap(done));
  const reply = (text: string) =>
    request({ op: "reply", text }, undefined).pipe(Effect.flatMap(done));
  const calloutText = (name: string, text: string) =>
    request({ op: "callout-text", name, text }, undefined).pipe(
      Effect.flatMap((value) => decodeFound(value).pipe(Effect.mapError(unreadable))),
      Effect.map((reply) => reply.found),
    );
  const voice = (careful: boolean) =>
    request({ op: "voice", careful }, Duration.seconds(10)).pipe(Effect.flatMap(done));

  return MacHelper.of({
    info,
    capture,
    act,
    stop,
    stops: Stream.fromPubSub(stops),
    prompts: Stream.fromPubSub(prompts),
    exits: Stream.fromPubSub(exits),
    openLauncher,
    status,
    reply,
    calloutText,
    voice,
  });
});

export const layer = Layer.effect(DesktopControl, make()).pipe(
  Layer.provide(Layer.effect(MacHelper, makeMacHelper())),
  Layer.provide(ClickFinder.layer),
  Layer.provide(Layer.effect(Turns, makeTurns())),
);

/** Opens the pill from The Hub's own interface; refuses while the `desktop_control` flag is off. */
export class DesktopLauncher extends Context.Service<
  DesktopLauncher,
  { readonly open: Effect.Effect<void, DesktopControlUnavailableError> }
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

/** Built at startup, so the helper and its pill are up whenever desktop control is on. */
export const layerLauncher = Layer.unwrap(
  Effect.map(Effect.serviceOption(FeatureFlags.FeatureFlags), (flags) =>
    Option.isSome(flags) && flags.value.desktopControl
      ? Layer.effect(
          DesktopLauncher,
          Effect.map(DesktopControl, (desktop) =>
            DesktopLauncher.of({ open: desktop.openLauncher.pipe(Effect.mapError(toUnavailable)) }),
          ),
        ).pipe(Layer.provide(layer))
      : Layer.succeed(
          DesktopLauncher,
          DesktopLauncher.of({
            open: Effect.fail(launcherOff()),
          }),
        ),
  ),
);
