// oxlint-disable effecttsgo/node-builtin-import -- Names download files on the shared disk.
/** The manager owns the single debugger attachment; the relay shares it. */
import {
  DesktopBrowserCommand,
  DesktopBrowserEvent,
  type DesktopBrowserEvent as DesktopBrowserEventType,
} from "@t3tools/contracts/desktopBrowser";
import type { PreviewAutomationLoadError } from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { createCdpRelayConnection, type CdpRelayConnection } from "./CdpRelay.ts";
import {
  type FrameDetachWatch,
  type PointerRoute,
  routeKeysToFrame,
  routeMouseToFrame,
  sendPageCommand,
} from "./GuestInput.ts";

const encodeEvent = Schema.encodeSync(Schema.fromJsonString(DesktopBrowserEvent));
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(DesktopBrowserCommand));
const lineEncoder = new TextEncoder();
const AGENT_INPUT_COMMAND =
  /"method":"(?:Input\.|Page\.navigate"|Runtime\.(?:evaluate|callFunctionOn)")/;
/** The same commands as above, by method, for the relay's sends. */
const AGENT_INPUT_METHOD = /^(?:Input\.|Page\.navigate$|Runtime\.(?:evaluate|callFunctionOn)$)/;
const AGENT_INPUT_WINDOW_MS = 5_000;
/** A viewer's pointer travelling over the stream activates nothing on the page. */
const POINTER_TRAVEL = new Set<unknown>(["mouseMoved", "mouseWheel"]);
const LOCAL_PRESS = new Set<string>(["mouseDown", "keyDown", "touchStart"]);
/** The relayed input Electron reports as one of those. */
const RELAYED_PRESS = new Set<unknown>(["mousePressed", "keyDown", "rawKeyDown", "touchStart"]);
/**
 * Commands that can leave work running in the page. The server's own reads run in a world of
 * their own or fetch a plain value, and Playwright's calls look the same whoever they are for.
 */
const claimsPage = (method: string, params: Record<string, unknown>) =>
  method.startsWith("Input.") ||
  method === "Page.navigate" ||
  (method === "Runtime.evaluate" &&
    params["contextId"] === undefined &&
    (params["awaitPromise"] !== undefined || params["returnByValue"] !== true));
/** Page-level commands whose navigation a page can block with an unsaved-changes guard. */
const LEAVE_METHODS = new Set(["Page.navigate", "Page.navigateToHistoryEntry", "Page.reload"]);
const ANNOTATING_MESSAGE =
  "This page is being annotated in the desktop app. Input resumes when the annotation ends.";
const FOCUS_IDLE = "5 seconds";
/** How long a screenshot waits for the client to draw its guest at full detail. */
const CAPTURE_DRAW_WAIT = "1 second";
/** Most waits settle within a frame or two of this, so a quick one is never prodded. */
const PAINT_NUDGE_FIRST_MS = 250;
/** A hidden guest draws no frame of a new document by itself, so the agent's first wait there is prodded soon. */
const PAINT_NUDGE_UNDRAWN_MS = 25;
/** A long wait, such as a page awaiting a timer, is prodded less often as it goes on. */
const PAINT_NUDGE_LONGEST_MS = 2_000;
/** Electron's capture has no deadline and a cold guest can stall one, so a second may follow. */
const PAINT_NUDGE_IN_FLIGHT = 2;
/** Well inside the server's 10 s DESKTOP_ATTACH_TIMEOUT, for a first page that never reports it is up. */
const FIRST_PAGE_TIMEOUT = "5 seconds";
const DOWNLOAD_COPY_TIMEOUT = "30 seconds";
const ERR_ABORTED = -3;

export interface DesktopBrowserTabKey {
  readonly threadId: string;
  readonly tabId: string;
}

export interface DesktopBrowserTabDebugger {
  readonly webContents: Electron.WebContents;
  readonly debugger: Electron.Debugger;
  /** Runs after the server clears the tab's cookies, so state kept beside them goes too. */
  readonly cookiesCleared?: () => Promise<void>;
  /** Whether the person at this window is annotating the page, whose overlay is theirs alone. */
  readonly annotating?: () => boolean;
  /** Paints a base64 PNG's transparent pixels white. */
  readonly flattenScreenshot?: (pngBase64: string) => string;
}

const keyOf = ({ threadId, tabId }: DesktopBrowserTabKey) => `${threadId}\u0000${tabId}`;

const trackFrameSession = (
  tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
  },
  method: string,
  params: unknown,
): string | undefined => {
  if (method === "Target.attachedToTarget") {
    const { sessionId, targetInfo } = params as {
      readonly sessionId?: string;
      readonly targetInfo?: { readonly targetId?: string; readonly type?: string };
    };
    if (targetInfo?.type === "iframe" && targetInfo.targetId && sessionId) {
      tab.frameSessions.set(targetInfo.targetId, sessionId);
      return sessionId;
    }
  } else if (method === "Target.detachedFromTarget") {
    const { sessionId } = params as { readonly sessionId?: string };
    for (const [frameId, frameSession] of tab.frameSessions) {
      if (frameSession === sessionId) tab.frameSessions.delete(frameId);
    }
    if (sessionId === undefined) return undefined;
    const listeners = tab.frameDetachListeners.get(sessionId);
    tab.frameDetachListeners.delete(sessionId);
    for (const listener of listeners ?? []) listener();
  }
  return undefined;
};

/**
 * A worker has no frame to wait on, and target bookkeeping never waits on one. Playwright sets up
 * every worker a page starts, and once a screenshot has taken Chromium's capture wake lock, each
 * focus hold takes it again, so holding focus for these kept the display awake beside idle pages.
 */
const mayWaitOnFrame = (
  frameSessions: ReadonlyMap<string, string>,
  method: string,
  sessionId: string | undefined,
) =>
  !method.startsWith("Target.") &&
  (sessionId === undefined || [...frameSessions.values()].includes(sessionId));

const watchFrameDetach =
  (tab: {
    readonly frameSessions: Map<string, string>;
    readonly frameDetachListeners: Map<string, Set<() => void>>;
  }): FrameDetachWatch =>
  (sessionId, listener) => {
    if (![...tab.frameSessions.values()].includes(sessionId)) {
      listener();
      return () => {};
    }
    const listeners = tab.frameDetachListeners.get(sessionId) ?? new Set();
    tab.frameDetachListeners.set(sessionId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && tab.frameDetachListeners.get(sessionId) === listeners) {
        tab.frameDetachListeners.delete(sessionId);
      }
    };
  };

type DownloadCopy = (source: string, fileName: string) => Effect.Effect<void>;

/** One child session's Network recording, saved so it can restart with the same params. */
interface NetworkChildRecording {
  params: Record<string, unknown>;
  recording: boolean;
  suspended: boolean;
  generation: number;
}

interface AttachedTab {
  readonly key: DesktopBrowserTabKey;
  readonly debuggee: DesktopBrowserTabDebugger;
  relay: CdpRelayConnection | null;
  navigation: number;
  screenshotTurn: object | null;
  /** Each keeps the guest painting while whoever queued it still waits, and focused while `held`. */
  readonly waitingScreenshots: Array<{
    readonly start: () => void;
    readonly live: () => boolean;
    held: boolean;
  }>;
  downloadDirectory: string | null;
  pendingDownloadGuid: string | null;
  readonly downloadCompletions: Map<string, (() => void) | null>;
  agentInputAt: number;
  /** When the agent last drove the page with no person's input through a viewer since. */
  agentLedAt: number;
  /** The agent drove the page and no person has since, so what it still does is the agent's. */
  agentOwnsPage: boolean;
  /**
   * Relayed presses sent and not answered. Electron reports each as a press before its answer,
   * but over some cross-site frames, such as a rounded one, only after the send has returned.
   */
  relayedPresses: number;
  readonly onLocalInput: (event: Electron.Event, input: { readonly type: string }) => void;
  focusEmulated: boolean;
  focusChange: Promise<void> | null;
  /** The server's streamed viewer size, which the renderer gives the webview while it hides it. */
  viewerSize: { readonly width: number; readonly height: number } | null;
  focusUses: number;
  /**
   * Each pending command, by the extra session waiting on it (the main connection's have none)
   * and the target session it was sent to.
   */
  readonly focusPending: Map<
    object,
    { readonly owner: string | undefined; readonly sessionId: string | undefined }
  >;
  /** Screenshots Chromium was sent and has not answered; each keeps its wake lock until then. */
  readonly capturing: Set<object>;
  /** Each wait on the guest's next frame, as whether it still waits; the guest is prodded until none do. */
  readonly frameWaits: Set<() => boolean>;
  /** Sessions of the guest's cross-site frames that Chromium attached, by frame id. */
  readonly frameSessions: Map<string, string>;
  /** Input sent to a frame session, waiting to learn if the frame detaches first. */
  readonly frameDetachListeners: Map<string, Set<() => void>>;
  nudging: Fiber.Fiber<void> | null;
  /** The document has not been prodded, so while hidden it has probably drawn nothing. */
  undrawn: boolean;
  /** A wait outlasted its first nudge, so the guest is painted and unthrottled like a capture. */
  frameStalled: boolean;
  /** Whether the client keeps the guest painting, as published on `painting`. */
  painting: boolean;
  /**
   * Driven by the agent since its thread's last turn ended or the guest last throttled. A
   * turn's start can reach us after its first command, so this holds focus once it does.
   */
  agentUsed: boolean;
  focusReleasing: boolean;
  /** Whether Chromium's Network recording is on for this guest, as far as this host sent it. */
  networkRecording: boolean;
  /** Recording the client asked for that this host is holding off while nobody needs it. */
  networkSuspended: boolean;
  networkEnableParams: Record<string, unknown>;
  /** Bumped by each recording transition, so a refusal landing late cannot restore older state. */
  networkGeneration: number;
  /** Each child session's recording state, as a root disable does not reach it. */
  readonly networkChildren: Map<string, NetworkChildRecording>;
  /** Requests started while recording, keyed by id, so suspending can retire them. */
  readonly networkRequests: Map<
    string,
    {
      readonly sessionId: string;
      readonly type: string;
      readonly timestamp: number;
      readonly startedAt: number;
    }
  >;
  /** The sessions sharing the guest's one Chromium screencast; it stops with the last of them. */
  readonly screencasts: Map<string | undefined, { started: boolean; pending: number }>;
  readonly onMessage: (
    event: Electron.Event,
    method: string,
    params: unknown,
    sessionId: string,
  ) => void;
  readonly onNewDocument: () => void;
  /**
   * The server's last command that leaves the page. Electron answers a page's unsaved-changes
   * guard before the server can, so a `blocked` one keeps the server's dialog open and is sent
   * again, `approved`, when that dialog is accepted.
   */
  leave: {
    readonly method: string;
    readonly params: Record<string, unknown>;
    state: "sent" | "blocked" | "approved";
  } | null;
  readonly onPreventUnload: (event: Electron.Event) => void;
  readonly onNavigationStarted: (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => void;
  /** Stops waiting for the first page; set until the tab is announced. */
  stopWaiting: (() => void) | null;
}

export class DesktopBrowserHost extends Context.Service<
  DesktopBrowserHost,
  {
    readonly events: Stream.Stream<Uint8Array>;
    readonly handleCommandLine: (line: string) => Effect.Effect<void>;
    readonly attach: (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => void;
    readonly detach: (key: DesktopBrowserTabKey) => void;
    readonly loadFailed: (key: DesktopBrowserTabKey, failure: PreviewAutomationLoadError) => void;
    readonly isShown: (key: DesktopBrowserTabKey) => boolean;
    readonly setShown: (key: DesktopBrowserTabKey, shown: boolean | undefined) => void;
    readonly setRecording: (key: DesktopBrowserTabKey, recording: boolean) => void;
    /** Whether the client draws the guest at full detail while it is captured. */
    readonly setCaptureDrawn: (key: DesktopBrowserTabKey, drawn: boolean | undefined) => void;
    readonly humanStartedDownload: (source: Electron.WebContents) => boolean;
    /** A person used this window's own controls, such as the address bar, on the page. */
    readonly personTookPage: (source: Electron.WebContents) => void;
    /** Whether what the page does now follows the agent's input, not a viewer's. */
    readonly agentLedPage: (source: Electron.WebContents) => boolean;
    readonly placeDownload: (
      source: Electron.WebContents,
      item: Electron.DownloadItem,
      copy?: DownloadCopy,
    ) => boolean;
    readonly pointers: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly phase: "move" | "click";
      readonly x: number;
      readonly y: number;
    }>;
    /** Whether a guest needs its frames painted while the panel hides it. */
    readonly painting: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly active: boolean;
    }>;
    readonly viewerSizes: Stream.Stream<{
      readonly key: DesktopBrowserTabKey;
      readonly size: { readonly width: number; readonly height: number } | null;
    }>;
  }
>()("@t3tools/desktop/preview/DesktopBrowserHost") {}

export const make = Effect.gen(function* () {
  const outbox = yield* PubSub.unbounded<DesktopBrowserEventType>();
  const pointers = yield* PubSub.sliding<{
    readonly key: DesktopBrowserTabKey;
    readonly phase: "move" | "click";
    readonly x: number;
    readonly y: number;
  }>(16);
  const painting = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly active: boolean;
  }>();
  const viewerSizes = yield* PubSub.unbounded<{
    readonly key: DesktopBrowserTabKey;
    readonly size: { readonly width: number; readonly height: number } | null;
  }>();
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const tabs = new Map<string, AttachedTab>();
  /** Threads whose agent turn runs, by the server's account. */
  const agentTurns = new Set<string>();
  // Kept apart from attachment: the renderer can show a webview before its debugger attaches,
  // and the server forgets these on detach, for example while DevTools holds the debugger.
  const shownTabs = new Map<string, boolean>();
  const recordingTabs = new Set<string>();
  const isShown = (key: DesktopBrowserTabKey) => shownTabs.get(keyOf(key)) === true;
  const drawnTabs = new Set<string>();
  const drawWaiters = new Map<string, Set<() => void>>();
  const emit = (event: DesktopBrowserEventType) => runFork(PubSub.publish(outbox, event));
  const announcement = (key: DesktopBrowserTabKey): ReadonlyArray<DesktopBrowserEventType> => {
    const shown = shownTabs.get(keyOf(key));
    return [
      { type: "attached", ...key },
      ...(shown === undefined ? [] : [{ type: "shown" as const, ...key, shown }]),
      ...(recordingTabs.has(keyOf(key))
        ? [{ type: "recording" as const, ...key, recording: true }]
        : []),
    ];
  };

  const nextScreenshot = (tab: AttachedTab) => {
    tab.screenshotTurn = null;
    tab.waitingScreenshots.shift()?.start();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /**
   * Chromium below 157 crashes the whole app when a guest's renderer exits with a
   * screenshot copy in flight (crbug.com/567321049). Overlapping screenshots make that
   * far likelier, and one the server gave up on stays pending in Chromium, so each guest
   * gets one at a time. One whose relay or session has since gone is dropped unsent.
   */
  const takeScreenshot = (
    tab: AttachedTab,
    relay: CdpRelayConnection,
    ownerLive: () => boolean,
    /** Sends only while `current` holds; holds focus only while `held`. */
    capture: (current: () => boolean, held: boolean) => Promise<unknown>,
  ) =>
    new Promise<unknown>((resolve, reject) => {
      const live = () => tab.relay === relay && ownerLive();
      const waiting = {
        start: () => {
          if (!live()) {
            reject(new Error("The preview connection that asked for this screenshot closed."));
            nextScreenshot(tab);
            return;
          }
          const turn = {};
          tab.screenshotTurn = turn;
          capture(() => tab.screenshotTurn === turn && live(), waiting.held)
            .finally(() => {
              if (tab.screenshotTurn === turn) nextScreenshot(tab);
            })
            .then(resolve, reject);
        },
        live,
        held: true,
      };
      if (tab.screenshotTurn === null) waiting.start();
      else {
        // The one ahead may be abandoned mid-capture; it needs frames to finish and free its turn.
        tab.waitingScreenshots.push(waiting);
        setFocusEmulation(tab, true);
        syncPainting(tab);
      }
    });

  // Cross-site frames run their own FocusController and need the emulation too. A frame can detach
  // without answering, so its reply must not gate the relay; its session keeps the order anyway.
  const emulateFrameFocus = (tab: AttachedTab, sessionId: string, enabled: boolean) =>
    void tab.debuggee.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled }, sessionId)
      .catch(() => undefined);

  /**
   * Chromium counts a focus-emulated guest as captured, so a guest the panel hides would
   * never throttle. Without it, a hidden guest paints no frames and focus() fires no focus
   * events, so the guest is emulated focused while the server drives it or streams it.
   */
  const setFocusEmulation = (tab: AttachedTab, enabled: boolean) => {
    if (tab.focusEmulated === enabled) return;
    tab.focusEmulated = enabled;
    for (const sessionId of tab.frameSessions.values()) emulateFrameFocus(tab, sessionId, enabled);
    // A guest that refuses it, or a debugger already gone, behaves as unfocused.
    const change: Promise<void> = tab.debuggee.debugger
      .sendCommand("Emulation.setFocusEmulationEnabled", { enabled })
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (tab.focusChange === change) tab.focusChange = null;
      });
    tab.focusChange = change;
  };

  // Emulating the size through the debugger lays the page out but leaves the guest's surface, and
  // so every screencast frame, at the webview's own box. The renderer has to resize that box.
  const setViewerSize = (
    tab: AttachedTab,
    size: { readonly width: number; readonly height: number } | null,
  ) => {
    if (size?.width === tab.viewerSize?.width && size?.height === tab.viewerSize?.height) return;
    tab.viewerSize = size;
    runFork(PubSub.publish(viewerSizes, { key: tab.key, size }));
  };

  const waitingHolds = (tab: AttachedTab) =>
    tab.waitingScreenshots.some((waiting) => waiting.held && waiting.live());

  const releaseFocusWhenIdle = (tab: AttachedTab) => {
    if (tab.focusReleasing) return;
    tab.focusReleasing = true;
    runFork(
      Effect.gen(function* () {
        let uses: number;
        do {
          uses = tab.focusUses;
          yield* Effect.sleep(FOCUS_IDLE);
        } while (uses !== tab.focusUses);
        tab.focusReleasing = false;
        // The last pending command to settle starts another idle wait.
        if (tab.focusPending.size > 0 || tab.screencasts.size > 0 || waitingHolds(tab)) {
          return;
        }
        // The agent pauses to think between steps; its tab stays focused until the turn ends.
        if (tab.agentUsed && agentTurns.has(tab.key.threadId)) return;
        tab.agentUsed = false;
        if (tabs.get(keyOf(tab.key)) === tab) setFocusEmulation(tab, false);
      }),
    );
  };

  /**
   * Electron composites no offscreen guest, so a screenshot, screencast or stalled command waits for a frame
   * that never comes. The client paints the guest behind the app while one is pending; the
   * capture then finishes on its own, and the guest goes back offscreen once none is.
   */
  const syncPainting = (tab: AttachedTab) => {
    const active =
      tabs.get(keyOf(tab.key)) === tab &&
      (tab.screencasts.size > 0 ||
        tab.capturing.size > 0 ||
        tab.frameStalled ||
        tab.waitingScreenshots.some((waiting) => waiting.live()));
    if (tab.painting === active) return;
    tab.painting = active;
    runFork(PubSub.publish(painting, { key: tab.key, active }));
  };

  /** By guest rather than attachment, since reopening DevTools reattaches the same guest. */
  const nativeCaptures = new WeakMap<Electron.WebContents, number>();
  const startNudging = (tab: AttachedTab) => {
    const undrawn = tab.undrawn && tab.agentUsed && !isShown(tab.key);
    tab.nudging ??= runFork(
      nudgePaint(tab, undrawn ? PAINT_NUDGE_UNDRAWN_MS : PAINT_NUDGE_FIRST_MS),
    );
  };

  const endNudging = (tab: AttachedTab) => {
    tab.nudging = null;
    if (!tab.frameStalled) return;
    tab.frameStalled = false;
    syncPainting(tab);
  };

  /**
   * A hidden, minimized or covered window (which Electron reports as visible) stops drawing its
   * guest, so a wait on its next frame never ends. Electron's own capture still draws one.
   */
  const nudgePaint = (tab: AttachedTab, delayMs: number): Effect.Effect<void> =>
    Effect.sleep(delayMs).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          const { webContents } = tab.debuggee;
          for (const waits of tab.frameWaits) if (!waits()) tab.frameWaits.delete(waits);
          if (
            tab.frameWaits.size === 0 ||
            tabs.get(keyOf(tab.key)) !== tab ||
            webContents.isDestroyed()
          ) {
            endNudging(tab);
            return Effect.void;
          }
          tab.undrawn = false;
          // On Windows a hidden window's throttled guest draws nothing, and capturePage cannot wake it.
          if (!tab.frameStalled) {
            tab.frameStalled = true;
            syncPainting(tab);
          }
          const inFlight = nativeCaptures.get(webContents) ?? 0;
          if (inFlight < PAINT_NUDGE_IN_FLIGHT) {
            nativeCaptures.set(webContents, inFlight + 1);
            const settled = () => {
              nativeCaptures.set(webContents, (nativeCaptures.get(webContents) ?? 1) - 1);
            };
            webContents.capturePage().then(settled, settled);
          }
          return nudgePaint(
            tab,
            Math.min(Math.max(delayMs * 2, PAINT_NUDGE_FIRST_MS), PAINT_NUDGE_LONGEST_MS),
          );
        }),
      ),
    );

  /** Prods the guest while `work` is pending and `waits` holds; one loop serves all of a tab's waits. */
  const nudgedUntilSettled = <A>(
    tab: AttachedTab,
    waits: () => boolean,
    work: () => Promise<A>,
  ) => {
    tab.frameWaits.add(waits);
    startNudging(tab);
    return work().finally(() => {
      tab.frameWaits.delete(waits);
      if (tab.frameWaits.size > 0 || tab.nudging === null) return;
      runFork(Fiber.interrupt(tab.nudging));
      endNudging(tab);
    });
  };

  /** A command may wait on the page's next frame, so the guest stays focused until it settles. */
  const holdFocus = <A>(
    tab: AttachedTab,
    owner: string | undefined,
    sessionId: string | undefined,
    work: () => Promise<A>,
  ) => {
    const pending = {};
    tab.focusPending.set(pending, { owner, sessionId });
    tab.focusUses += 1;
    setFocusEmulation(tab, true);
    releaseFocusWhenIdle(tab);
    // Dropping the hold, at a turn's end or a new document, stops the prods too.
    return nudgedUntilSettled(tab, () => tab.focusPending.has(pending), work).finally(() => {
      if (!tab.focusPending.delete(pending)) return;
      tab.focusUses += 1;
      releaseFocusWhenIdle(tab);
    });
  };

  /**
   * A scaled guest rasters at its on-screen size until the client draws it at full detail,
   * and a screenshot taken before that copies the blurred frame. A client that cannot draw
   * (a hidden window, say) only delays the capture.
   */
  const whenDrawn = (tab: AttachedTab) =>
    new Promise<void>((resolve) => {
      const id = keyOf(tab.key);
      const waiters = drawWaiters.get(id) ?? new Set();
      drawWaiters.set(id, waiters);
      const done = () => {
        waiters.delete(done);
        if (waiters.size === 0 && drawWaiters.get(id) === waiters) drawWaiters.delete(id);
        resolve();
      };
      waiters.add(done);
      runFork(Effect.sleep(CAPTURE_DRAW_WAIT).pipe(Effect.andThen(Effect.sync(done))));
    });

  /** Chromium answers a capture, and frees its wake lock, only once the guest paints a frame. */
  const paintUntilAnswered = <A>(tab: AttachedTab, send: () => Promise<A>) => {
    const sent = {};
    tab.capturing.add(sent);
    syncPainting(tab);
    const sendNudged = () => nudgedUntilSettled(tab, () => tab.capturing.has(sent), send);
    // Sent at once when already drawn, so it keeps its place among the commands after it.
    return (drawnTabs.has(keyOf(tab.key)) ? sendNudged() : whenDrawn(tab).then(sendNudged)).finally(
      () => {
        tab.capturing.delete(sent);
        syncPainting(tab);
      },
    );
  };

  /**
   * Chromium can leave a command unanswered, so the screenshot guard's release points
   * also end every focus hold: a released relay has no one waiting, and a new document
   * answers nothing pending from the old one. A released relay's screencast has no viewer.
   */
  const dropFocusHolds = (tab: AttachedTab) => {
    tab.focusPending.clear();
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  const dropRelay = (tab: AttachedTab) => {
    tab.relay = null;
    tab.downloadCompletions.clear();
    tab.screencasts.clear();
    tab.agentUsed = false;
    setViewerSize(tab, null);
    dropFocusHolds(tab);
    // The screencast hold is gone with the relay, so recording follows it out rather
    // than staying on for a hidden guest the new backend has not asked about yet. Child
    // entries stay until their session detaches, so a later hide can still disable them.
    syncNetworkRecording(tab);
  };

  /** An owner that leaves without stopping would otherwise keep the screencast running unseen. */
  const leaveScreencast = (tab: AttachedTab, owner: string | undefined) => {
    if (!tab.screencasts.delete(owner) || tab.screencasts.size > 0) return;
    syncNetworkRecording(tab);
    void tab.debuggee.debugger.sendCommand("Page.stopScreencast").catch(() => {});
  };

  /** A detached session, such as a closed viewer, waits on nothing it sent. */
  const dropSessionHolds = (tab: AttachedTab, owner: string) => {
    leaveScreencast(tab, owner);
    for (const [pending, holder] of tab.focusPending) {
      if (holder.owner === owner) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
    syncPainting(tab);
  };

  /** Electron never answers a command sent to a target that went away, such as a removed iframe. */
  const dropTargetHolds = (tab: AttachedTab, sessionId: string) => {
    tab.networkChildren.delete(sessionId);
    retireNetworkRequests(tab, false, sessionId);
    for (const [pending, holder] of tab.focusPending) {
      if (holder.sessionId === sessionId) tab.focusPending.delete(pending);
    }
    releaseFocusWhenIdle(tab);
  };

  /**
   * Recording follows the same holds as focus: a running turn, a shown guest, a recording
   * or a viewer needs it. A missing shown report counts as shown until the renderer
   * reports the guest hidden. Playwright's enable is held off while nobody needs it.
   */
  const wantsNetworkRecording = (tab: AttachedTab) =>
    agentTurns.has(tab.key.threadId) ||
    shownTabs.get(keyOf(tab.key)) !== false ||
    recordingTabs.has(keyOf(tab.key)) ||
    tab.screencasts.size > 0;

  /**
   * Requests in flight when recording stops get no terminal event from Chromium, so the
   * client would keep them registered for the guest's life. Retire them with a failure
   * that says recording stopped. Long-lived streams are never tracked, as they resume
   * on the next enable.
   */
  const retireNetworkRequests = (tab: AttachedTab, notify: boolean, sessionId?: string) => {
    const requests = [...tab.networkRequests].filter(
      ([, request]) => sessionId === undefined || request.sessionId === sessionId,
    );
    for (const [requestId] of requests) tab.networkRequests.delete(requestId);
    if (!notify || requests.length === 0) return;
    const relay = tab.relay;
    if (!relay) return;
    const now = performance.now();
    for (const [requestId, request] of requests) {
      relay.event(
        "Network.loadingFailed",
        {
          requestId,
          timestamp: request.timestamp + (now - request.startedAt) / 1000,
          type: request.type,
          errorText: "Network recording suspended",
        },
        request.sessionId,
      );
    }
  };

  const sendNetworkDisable = (tab: AttachedTab, notify: boolean) => {
    tab.networkSuspended = true;
    tab.networkRecording = false;
    retireNetworkRequests(tab, notify);
    const generation = ++tab.networkGeneration;
    void tab.debuggee.debugger.sendCommand("Network.disable").catch(() => {
      if (tab.networkGeneration === generation) {
        tab.networkSuspended = false;
        tab.networkRecording = true;
      }
    });
  };

  /** A child session's recording follows the same holds, with its own saved params. */
  const syncChildNetworkRecording = (
    tab: AttachedTab,
    sessionId: string,
    child: NetworkChildRecording,
  ) => {
    if (wantsNetworkRecording(tab)) {
      if (!child.suspended) return;
      child.suspended = false;
      child.recording = true;
      const generation = ++child.generation;
      void tab.debuggee.debugger
        .sendCommand("Network.enable", child.params, sessionId)
        .catch(() => {
          if (child.generation === generation) {
            child.recording = false;
            child.suspended = true;
          }
        });
      return;
    }
    if (child.suspended || !child.recording) return;
    child.suspended = true;
    child.recording = false;
    retireNetworkRequests(tab, true, sessionId);
    const generation = ++child.generation;
    void tab.debuggee.debugger.sendCommand("Network.disable", {}, sessionId).catch(() => {
      if (child.generation === generation) {
        child.suspended = false;
        child.recording = true;
      }
    });
  };

  const syncNetworkRecording = (tab: AttachedTab) => {
    if (wantsNetworkRecording(tab)) {
      if (tab.networkSuspended) {
        tab.networkSuspended = false;
        tab.networkRecording = true;
        const generation = ++tab.networkGeneration;
        void tab.debuggee.debugger
          .sendCommand("Network.enable", tab.networkEnableParams)
          .catch(() => {
            if (tab.networkGeneration === generation) {
              tab.networkRecording = false;
              tab.networkSuspended = true;
            }
          });
      }
    } else if (!tab.networkSuspended && tab.networkRecording) {
      sendNetworkDisable(tab, true);
    }
    for (const [sessionId, child] of tab.networkChildren) {
      syncChildNetworkRecording(tab, sessionId, child);
    }
  };

  /**
   * A command the server stopped waiting on, such as a timed-out screenshot or evaluation,
   * may never settle; the turn's end ends every focus hold. The agent also sends on its own extra
   * session, so this cannot spare other sessions; a viewer's screencast still holds.
   */
  const endAgentTurn = (threadId: string) => {
    agentTurns.delete(threadId);
    for (const tab of tabs.values()) {
      if (tab.key.threadId !== threadId) continue;
      tab.agentUsed = false;
      // Still sent in turn, so the queue keeps moving, but no longer kept focused.
      for (const waiting of tab.waitingScreenshots) waiting.held = false;
      dropFocusHolds(tab);
      syncNetworkRecording(tab);
    }
  };

  const relayFor = (tab: AttachedTab) => {
    if (tab.relay) return tab.relay;
    const { webContents, debugger: debuggee, cookiesCleared } = tab.debuggee;
    const routeHidden = routeMouseToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    const routeKeys = routeKeysToFrame(debuggee, tab.frameSessions, watchFrameDetach(tab));
    // Read when the pointer queue reaches the event: a guest the window shows routes its own input.
    const routeMouse: PointerRoute = (params) =>
      isShown(tab.key) ? Promise.resolve(null) : routeHidden(params);
    // The annotation overlay lives in the guest and takes any input sent there as the
    // person's at this window, so relayed input waits until they finish.
    const annotated = (method: string) =>
      method.startsWith("Input.") && tab.debuggee.annotating?.() === true;
    // JPEG has no alpha, so Chromium has already turned transparent pixels black there.
    const flattenScreenshot = (result: unknown, params: Record<string, unknown>) => {
      const flatten = tab.debuggee.flattenScreenshot;
      const data = (result as { readonly data?: unknown } | null)?.data;
      if (!flatten || (params["format"] ?? "png") !== "png" || typeof data !== "string") {
        return result;
      }
      return { ...(result as object), data: flatten(data) };
    };
    const send = async (
      method: string,
      params: Record<string, unknown>,
      sessionId?: string,
      received?: () => void,
      owner?: string,
    ) => {
      const navigation = tab.navigation;
      // A press can wait for host composition while the document or the requesting session
      // changes. Its release still belongs to the delivered press, so only presses check the page.
      const press = params["type"] === "mousePressed" || params["type"] === "touchStart";
      const checkInput = () => {
        if (annotated(method)) throw new Error(ANNOTATING_MESSAGE);
        if (
          method.startsWith("Input.") &&
          (tab.relay !== relay ||
            (press && tab.navigation !== navigation) ||
            (owner !== undefined && detachedOwners.has(owner)))
        ) {
          throw new Error(
            "The preview changed before it took this input. Check the page before retrying.",
          );
        }
      };
      let pressSent = false;
      const beforeDispatch = () => {
        checkInput();
        if (fromAgent(owner) && claimsPage(method, params)) tab.agentOwnsPage = true;
        if (pressSent || !method.startsWith("Input.") || !RELAYED_PRESS.has(params["type"])) return;
        pressSent = true;
        tab.relayedPresses += 1;
      };
      // Pointer input can wait its turn, and a person's press until then is still theirs.
      if (method === "Input.dispatchMouseEvent" || method === "Input.dispatchTouchEvent")
        checkInput();
      else beforeDispatch();
      if (sessionId === undefined) {
        const blocked = tab.leave?.state === "blocked" ? tab.leave : null;
        if (blocked && method === "Page.handleJavaScriptDialog") {
          const accept = params["accept"] === true;
          if (accept) blocked.state = "approved";
          else tab.leave = null;
          tab.relay?.event("Page.javascriptDialogClosed", { result: accept, userInput: "" }, "");
          if (accept) {
            void sendPageCommand(webContents, debuggee, blocked.method, blocked.params).catch(
              () => {
                if (tab.leave === blocked) tab.leave = null;
              },
            );
          }
          return {};
        }
        if (LEAVE_METHODS.has(method)) tab.leave = { method, params, state: "sent" };
      }
      const result = await (method === "Page.getFrameTree" && received !== undefined
        ? debuggee.sendCommand(method, params, sessionId).then((result) => {
            received();
            return result;
          })
        : sendPageCommand(
            webContents,
            debuggee,
            method,
            params,
            sessionId,
            routeMouse,
            beforeDispatch,
            routeKeys,
          ).finally(() => {
            if (pressSent) tab.relayedPresses -= 1;
          }));
      if (method === "Network.clearBrowserCookies") await cookiesCleared?.();
      return result;
    };
    const detachedOwners = new Set<string>();
    /** Viewers and recordings stream; the agent's own sessions never do. */
    const streamingOwners = new Set<string>();
    const fromAgent = (owner: string | undefined) =>
      owner === undefined || !streamingOwners.has(owner);
    const relay: CdpRelayConnection = createCdpRelayConnection(
      {
        send: (method, params, sessionId, owner, received) => {
          // The client's one Network.enable at attach must not start recording a guest
          // nobody needs events from; hold it until a turn, showing, recording or viewer
          // asks, then send the same enable straight to the shared debugger.
          let networkGenerationForDispatch = -1;
          let networkChild:
            | {
                readonly sessionId: string;
                readonly child: NetworkChildRecording;
                readonly generation: number;
              }
            | undefined;
          if (method === "Network.enable") {
            if (sessionId === undefined) {
              tab.networkEnableParams = params;
              if (!wantsNetworkRecording(tab)) {
                // A previous relay may have left recording on; holding this enable off
                // does not turn that off, so take it down now and just clear the old
                // client's requests, which are no longer anyone's to retire.
                if (tab.networkRecording && !tab.networkSuspended) {
                  sendNetworkDisable(tab, false);
                } else {
                  tab.networkSuspended = true;
                  tab.networkRecording = false;
                  tab.networkGeneration += 1;
                }
                return Promise.resolve({});
              }
              tab.networkRecording = true;
              tab.networkSuspended = false;
              networkGenerationForDispatch = ++tab.networkGeneration;
            } else {
              // A child session records on its own, so the root hold has to cover it too:
              // save its enable and restart it with the same params when a hold returns.
              const child = tab.networkChildren.get(sessionId) ?? {
                params,
                recording: false,
                suspended: false,
                generation: 0,
              };
              child.params = params;
              tab.networkChildren.set(sessionId, child);
              if (!wantsNetworkRecording(tab)) {
                if (child.recording && !child.suspended) {
                  child.suspended = true;
                  child.recording = false;
                  const generation = ++child.generation;
                  retireNetworkRequests(tab, false, sessionId);
                  void tab.debuggee.debugger
                    .sendCommand("Network.disable", {}, sessionId)
                    .catch(() => {
                      if (child.generation === generation) {
                        child.suspended = false;
                        child.recording = true;
                      }
                    });
                } else {
                  child.suspended = true;
                  child.recording = false;
                  child.generation += 1;
                }
                return Promise.resolve({});
              }
              child.recording = true;
              child.suspended = false;
              networkChild = { sessionId, child, generation: ++child.generation };
            }
          } else if (method === "Network.disable") {
            if (sessionId === undefined) {
              tab.networkRecording = false;
              tab.networkSuspended = false;
              networkGenerationForDispatch = ++tab.networkGeneration;
            } else {
              const child = tab.networkChildren.get(sessionId);
              if (child) {
                child.recording = false;
                child.suspended = false;
                networkChild = { sessionId, child, generation: ++child.generation };
              }
            }
          }
          // A child session's screencast is not the page's, such as a late one on a detached session.
          const stream =
            sessionId === undefined && method === "Page.startScreencast"
              ? (tab.screencasts.get(owner) ?? { started: false, pending: 0 })
              : undefined;
          if (stream) {
            stream.pending += 1;
            tab.screencasts.set(owner, stream);
            if (owner !== undefined) streamingOwners.add(owner);
            syncNetworkRecording(tab);
            syncPainting(tab);
          } else if (sessionId === undefined && method === "Page.stopScreencast") {
            tab.screencasts.delete(owner);
            if (tab.screencasts.size === 0) syncNetworkRecording(tab);
            syncPainting(tab);
            if (tab.screencasts.size > 0) return Promise.resolve({});
          }
          if (annotated(method)) return Promise.reject(new Error(ANNOTATING_MESSAGE));
          // A person's input through a viewer, or Playwright's own housekeeping, is not the agent's.
          if (AGENT_INPUT_METHOD.test(method)) {
            if (fromAgent(owner)) {
              tab.agentUsed = true;
              tab.agentLedAt = performance.now();
            } else if (method.startsWith("Input.") && !POINTER_TRAVEL.has(params["type"])) {
              tab.agentLedAt = Number.NEGATIVE_INFINITY;
              tab.agentOwnsPage = false;
            }
          }
          // Waits for focus emulation; insertText and other non-CDP input would not queue behind it.
          const forward = (current?: () => boolean) => {
            const change = tab.focusChange;
            const stale = () =>
              tab.relay !== relay ||
              (current !== undefined && !current()) ||
              // A child enable queued behind the focus change must not reach a
              // session that detached while it waited; its entry is gone by then.
              (method === "Network.enable" &&
                sessionId !== undefined &&
                networkChild !== undefined &&
                tab.networkChildren.get(sessionId) !== networkChild.child);
            const sendUnlessStale = () =>
              stale()
                ? Promise.reject(new Error("The page this screenshot was for has moved on."))
                : send(method, params, sessionId, received, owner);
            const run = () =>
              current === undefined || stale()
                ? sendUnlessStale()
                : paintUntilAnswered(tab, sendUnlessStale);
            return change === null ? run() : change.then(run);
          };
          const dispatched =
            method === "Page.captureScreenshot"
              ? takeScreenshot(
                  tab,
                  relay,
                  () => owner === undefined || !detachedOwners.has(owner),
                  (current, held) =>
                    held
                      ? holdFocus(tab, owner, sessionId, () => forward(current))
                      : forward(current),
                ).then((result) => flattenScreenshot(result, params))
              : method === "Page.startScreencast"
                ? holdFocus(tab, owner, sessionId, forward).then(
                    (result) => {
                      if (stream) {
                        stream.pending -= 1;
                        stream.started = true;
                        // A detach's stop can overtake a start still waiting on focus; nobody owns it now.
                        if (tab.screencasts.get(owner) !== stream && tab.screencasts.size === 0) {
                          void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
                        }
                      }
                      return result;
                    },
                    (cause: unknown) => {
                      if (stream) stream.pending -= 1;
                      // A viewer can outlive a refused start; its running or pending stream still holds it.
                      if (
                        stream &&
                        !stream.started &&
                        stream.pending === 0 &&
                        tab.relay === relay &&
                        tab.screencasts.get(owner) === stream
                      ) {
                        leaveScreencast(tab, owner);
                      }
                      releaseFocusWhenIdle(tab);
                      syncPainting(tab);
                      throw cause;
                    },
                  )
                : mayWaitOnFrame(tab.frameSessions, method, sessionId)
                  ? holdFocus(tab, owner, sessionId, forward)
                  : forward();
          // A queued enable can land after a disable sent while it waited on focus, so
          // reconcile once it settles and the last command is the state the holds want.
          if (method !== "Network.enable" && method !== "Network.disable") return dispatched;
          if (sessionId !== undefined) {
            if (!networkChild) return dispatched;
            const { child, generation } = networkChild;
            if (method === "Network.enable") {
              return dispatched.then(
                (result) => {
                  child.generation += 1;
                  if (tab.networkChildren.get(sessionId) !== child) {
                    // The detach dropped this entry while the enable was in
                    // flight, so it reached the native session after the
                    // detach's own disable. Turn it back off now that it settled.
                    retireNetworkRequests(tab, false, sessionId);
                    void tab.debuggee.debugger
                      .sendCommand("Network.disable", {}, sessionId)
                      .catch(() => {});
                    return result;
                  }
                  child.recording = true;
                  child.suspended = false;
                  syncChildNetworkRecording(tab, sessionId, child);
                  return result;
                },
                (cause: unknown) => {
                  if (tab.networkChildren.get(sessionId) === child) {
                    if (child.generation === generation) {
                      child.recording = false;
                      child.suspended = true;
                    }
                    syncChildNetworkRecording(tab, sessionId, child);
                  }
                  throw cause;
                },
              );
            }
            return dispatched.then(
              (result) => {
                child.generation += 1;
                child.recording = false;
                child.suspended = false;
                retireNetworkRequests(tab, false, sessionId);
                return result;
              },
              (cause: unknown) => {
                if (child.generation === generation) {
                  child.recording = true;
                  child.suspended = false;
                }
                syncChildNetworkRecording(tab, sessionId, child);
                throw cause;
              },
            );
          }
          if (method === "Network.enable") {
            return dispatched.then(
              (result) => {
                if (tabs.get(keyOf(tab.key)) === tab) {
                  tab.networkGeneration += 1;
                  tab.networkRecording = true;
                  tab.networkSuspended = false;
                  syncNetworkRecording(tab);
                }
                return result;
              },
              (cause: unknown) => {
                if (tab.relay === relay) {
                  if (tab.networkGeneration === networkGenerationForDispatch) {
                    tab.networkRecording = false;
                    tab.networkSuspended = true;
                  }
                  syncNetworkRecording(tab);
                }
                throw cause;
              },
            );
          }
          return dispatched.then(
            (result) => {
              tab.networkGeneration += 1;
              tab.networkRecording = false;
              tab.networkSuspended = false;
              // A root disable does not reach child sessions, so their tracked
              // requests stay for their own suspension to retire.
              retireNetworkRequests(tab, false, "");
              return result;
            },
            (cause: unknown) => {
              if (tab.relay === relay) {
                if (tab.networkGeneration === networkGenerationForDispatch) {
                  tab.networkRecording = true;
                  tab.networkSuspended = false;
                }
                syncNetworkRecording(tab);
              }
              throw cause;
            },
          );
        },
        sessionDetached: (owner) => {
          detachedOwners.add(owner);
          if (tab.relay === relay) {
            const child = tab.networkChildren.get(owner);
            if (child !== undefined) {
              // A browser-scoped detach only drops relay state; Chromium still holds
              // the native session, so stop its recording before forgetting it.
              child.generation += 1;
              if (child.recording && !child.suspended) {
                retireNetworkRequests(tab, false, owner);
                void tab.debuggee.debugger
                  .sendCommand("Network.disable", {}, owner)
                  .catch(() => {});
              }
              tab.networkChildren.delete(owner);
            }
          }
          dropSessionHolds(tab, owner);
        },
        receivesScreencast: (owner) => tab.screencasts.has(owner),
        ackScreencastFrame: (frameId) =>
          void debuggee
            .sendCommand("Page.screencastFrameAck", { sessionId: frameId })
            .catch(() => {}),
        targetId: () =>
          debuggee
            .sendCommand("Target.getTargetInfo")
            .then((result: { targetInfo: { targetId: string } }) => result.targetInfo.targetId),
        url: () => webContents.getURL(),
        title: () => webContents.getTitle(),
        userAgent: () => webContents.getUserAgent(),
        setDownloadDirectory: (directory) => {
          tab.downloadDirectory = directory;
        },
      },
      (message) => {
        if (tab.relay === relay && tabs.get(keyOf(tab.key)) === tab) {
          emit({ type: "cdp", ...tab.key, message });
        }
      },
      // Announcing the tab again would reconnect Playwright, and the page could
      // replay the same oversized event, so the tab stays detached.
      () => {
        if (tab.relay !== relay || tabs.get(keyOf(tab.key)) !== tab) return;
        // Disabling auto-attach detaches child sessions and releases their debugger pauses.
        void debuggee
          .sendCommand("Target.setAutoAttach", {
            autoAttach: false,
            waitForDebuggerOnStart: false,
            flatten: true,
          })
          .catch(() => {});
        if (tab.screencasts.size > 0) {
          void debuggee.sendCommand("Page.stopScreencast").catch(() => {});
        }
        setFocusEmulation(tab, false);
        detach(tab.key);
      },
    );
    tab.relay = relay;
    return relay;
  };

  // CDP supplies the path before this runs; otherwise Electron opens a Save dialog.
  const placeDownload = (
    source: Electron.WebContents,
    item: Electron.DownloadItem,
    copy?: DownloadCopy,
  ) => {
    const tab = [...tabs.values()].find(
      (candidate) => candidate.debuggee.webContents === source && candidate.downloadDirectory,
    );
    const guid = tab?.pendingDownloadGuid;
    if (!tab?.downloadDirectory || !guid) return false;
    item.setSavePath(NodePath.join(tab.downloadDirectory, guid));
    tab.pendingDownloadGuid = null;
    if (copy) {
      tab.downloadCompletions.set(guid, null);
      const release = () => {
        const forward = tab.downloadCompletions.get(guid);
        tab.downloadCompletions.delete(guid);
        forward?.();
      };
      item.once("done", (_event, state) => {
        if (state !== "completed") return release();
        runFork(
          Effect.gen(function* () {
            const copying = yield* Effect.forkDetach(copy(item.getSavePath(), item.getFilename()));
            const copied = yield* Effect.timeoutOption(Fiber.await(copying), DOWNLOAD_COPY_TIMEOUT);
            if (Option.isNone(copied)) {
              yield* Effect.logWarning("preview download copy still pending after 30 seconds");
            }
          }).pipe(Effect.ensuring(Effect.sync(release))),
        );
      });
    }
    return true;
  };

  const detach = (key: DesktopBrowserTabKey) => {
    const id = keyOf(key);
    const tab = tabs.get(id);
    if (!tab) return;
    tabs.delete(id);
    const announced = tab.stopWaiting === null;
    tab.stopWaiting?.();
    tab.relay = null;
    tab.downloadCompletions.clear();
    tab.debuggee.debugger.off("message", tab.onMessage);
    tab.debuggee.webContents.off("before-mouse-event", tab.onLocalInput);
    tab.debuggee.webContents.off("before-input-event", tab.onLocalInput);
    tab.debuggee.webContents.off("input-event", tab.onLocalInput);
    tab.debuggee.webContents.off("did-navigate", tab.onNewDocument);
    tab.debuggee.webContents.off("will-prevent-unload", tab.onPreventUnload);
    tab.debuggee.webContents.off("did-start-navigation", tab.onNavigationStarted);
    // Input routed to a frame would wait for a detach event the tab no longer hears.
    const listeners = [...tab.frameDetachListeners.values()].flatMap((set) => [...set]);
    tab.frameDetachListeners.clear();
    // A route resolved after this would find no session and go to the page.
    tab.frameSessions.clear();
    for (const listener of listeners) listener();
    syncPainting(tab);
    setViewerSize(tab, null);
    if (announced) emit({ type: "detached", ...key });
  };

  const attach = (key: DesktopBrowserTabKey, debuggee: DesktopBrowserTabDebugger) => {
    const id = keyOf(key);
    if (tabs.get(id)?.debuggee.webContents === debuggee.webContents) return;
    detach(key);
    const tab: AttachedTab = {
      key,
      debuggee,
      relay: null,
      navigation: 0,
      screenshotTurn: null,
      waitingScreenshots: [],
      downloadDirectory: null,
      pendingDownloadGuid: null,
      downloadCompletions: new Map(),
      agentInputAt: Number.NEGATIVE_INFINITY,
      agentLedAt: Number.NEGATIVE_INFINITY,
      agentOwnsPage: false,
      relayedPresses: 0,
      onLocalInput: (_event, input) => {
        if (LOCAL_PRESS.has(input.type) && tab.relayedPresses === 0) tab.agentOwnsPage = false;
      },
      focusEmulated: false,
      focusChange: null,
      viewerSize: null,
      focusUses: 0,
      focusPending: new Map(),
      capturing: new Set(),
      frameWaits: new Set(),
      frameSessions: new Map(),
      frameDetachListeners: new Map(),
      nudging: null,
      undrawn: true,
      frameStalled: false,
      painting: false,
      agentUsed: false,
      focusReleasing: false,
      networkRecording: false,
      networkSuspended: false,
      networkEnableParams: {},
      networkGeneration: 0,
      networkChildren: new Map(),
      networkRequests: new Map(),
      screencasts: new Map(),
      onMessage: (_event, method, params, sessionId) => {
        if (method === "Page.downloadWillBegin") {
          const guid = (params as { guid?: unknown } | undefined)?.guid;
          tab.pendingDownloadGuid = typeof guid === "string" ? guid : null;
        }
        if (method === "Page.downloadProgress" || method === "Browser.downloadProgress") {
          const { guid, state } = (params ?? {}) as { guid?: string; state?: string };
          const relay = tab.relay;
          // Playwright can delete the shared file as soon as it sees completion.
          if (state === "completed" && relay && guid && tab.downloadCompletions.has(guid)) {
            tab.downloadCompletions.set(guid, () => relay.event(method, params, sessionId));
            return;
          }
        }
        if (method === "Page.javascriptDialogOpening") {
          // Any other dialog replaces the guard's at the server.
          if ((params as { type?: unknown } | undefined)?.type !== "beforeunload") tab.leave = null;
          else if (tab.leave?.state === "approved") return;
        }
        if (method === "Page.javascriptDialogClosed") {
          if (tab.leave?.state === "blocked") return;
          if (tab.leave?.state === "approved") {
            tab.leave = null;
            return;
          }
        }
        const attachedFrameSession = trackFrameSession(tab, method, params);
        if (attachedFrameSession !== undefined && tab.focusEmulated) {
          emulateFrameFocus(tab, attachedFrameSession, true);
        }
        if (method === "Target.detachedFromTarget") {
          const detached = (params as { readonly sessionId?: unknown } | undefined)?.sessionId;
          if (typeof detached === "string") dropTargetHolds(tab, detached);
        }
        if (
          method === "Network.requestWillBeSent" ||
          method === "Network.loadingFinished" ||
          method === "Network.loadingFailed"
        ) {
          const request = params as
            | {
                readonly requestId?: unknown;
                readonly type?: unknown;
                readonly timestamp?: unknown;
              }
            | undefined;
          if (typeof request?.requestId === "string") {
            if (method === "Network.requestWillBeSent") {
              // Streams outlive a suspension and resume on the next enable, so they
              // are left for the client to retire when they actually close.
              if (request.type !== "WebSocket" && request.type !== "EventSource") {
                tab.networkRequests.set(request.requestId, {
                  sessionId,
                  type: typeof request.type === "string" ? request.type : "",
                  timestamp:
                    typeof request.timestamp === "number"
                      ? request.timestamp
                      : performance.now() / 1000,
                  startedAt: performance.now(),
                });
              }
            } else {
              tab.networkRequests.delete(request.requestId);
            }
          }
        }
        tab.relay?.event(method, params, sessionId);
      },
      leave: null,
      onPreventUnload: (event) => {
        if (tab.leave?.state === "approved") event.preventDefault();
        // A choice made at this window may already have let the page go.
        else if (tab.leave?.state === "sent" && !event.defaultPrevented)
          tab.leave.state = "blocked";
      },
      onNavigationStarted: (event) => {
        if (!event.isMainFrame) return;
        if (!event.isSameDocument) tab.navigation++;
        if (tab.leave === null) return;
        if (tab.leave.state === "blocked") {
          if (event.isSameDocument) return;
          tab.relay?.event("Page.javascriptDialogClosed", { result: true, userInput: "" }, "");
        }
        tab.leave = null;
      },
      // A screenshot pending when the page loads a new document, a reload included, can
      // stay unanswered. A crashed page lands here once it reloads, well after its renderer died.
      onNewDocument: () => {
        // Before the next screenshot starts, so its own holds survive.
        tab.capturing.clear();
        tab.undrawn = true;
        dropFocusHolds(tab);
        // A press taken after the navigation started still aimed at the document it replaced.
        tab.navigation++;
        if (tab.screenshotTurn !== null) nextScreenshot(tab);
      },
      stopWaiting: null,
    };
    tabs.set(id, tab);
    debuggee.debugger.on("message", tab.onMessage);
    debuggee.webContents.on("before-mouse-event", tab.onLocalInput);
    debuggee.webContents.on("before-input-event", tab.onLocalInput);
    // The two above miss touch, and this one misses cross-site frames.
    debuggee.webContents.on("input-event", tab.onLocalInput);
    debuggee.webContents.on("did-navigate", tab.onNewDocument);
    debuggee.webContents.on("will-prevent-unload", tab.onPreventUnload);
    debuggee.webContents.on("did-start-navigation", tab.onNavigationStarted);
    const announce = () => {
      for (const event of announcement(key)) emit(event);
    };
    if (!debuggee.webContents.isLoadingMainFrame()) {
      announce();
      return;
    }
    // Electron does not pause a guest for the debugger, so Playwright connecting during its first
    // commit builds its utility world in the discarded document and every wait on it hangs.
    const { webContents } = debuggee;
    // ERR_ABORTED is a newer navigation replacing this one, whose commit is still to come.
    const onFailLoad = (
      _event: Electron.Event,
      code: number,
      _description: string,
      _url: string,
      isMainFrame: boolean,
    ) => {
      if (isMainFrame && code !== ERR_ABORTED) ready();
    };
    const ready = () => {
      if (tab.stopWaiting === null) return;
      // The manager's cleanup for a destroyed guest can still be queued behind another tab's attach.
      if (webContents.isDestroyed()) return detach(key);
      tab.stopWaiting();
      announce();
    };
    const timeout = runFork(
      Effect.sleep(FIRST_PAGE_TIMEOUT).pipe(Effect.andThen(Effect.sync(ready))),
    );
    tab.stopWaiting = () => {
      tab.stopWaiting = null;
      webContents.off("dom-ready", ready);
      webContents.off("did-stop-loading", ready);
      webContents.off("did-fail-load", onFailLoad);
      runFork(Fiber.interrupt(timeout));
    };
    webContents.on("dom-ready", ready);
    webContents.on("did-stop-loading", ready);
    webContents.on("did-fail-load", onFailLoad);
  };

  const setShown = (key: DesktopBrowserTabKey, shown: boolean | undefined) => {
    const id = keyOf(key);
    if (shown === undefined) {
      shownTabs.delete(id);
      const tab = tabs.get(id);
      if (tab) syncNetworkRecording(tab);
      return;
    }
    if (shownTabs.get(id) === shown) return;
    shownTabs.set(id, shown);
    const tab = tabs.get(id);
    if (tab) syncNetworkRecording(tab);
    if (tab?.stopWaiting === null) emit({ type: "shown", ...key, shown });
  };

  const setRecording = (key: DesktopBrowserTabKey, recording: boolean) => {
    const id = keyOf(key);
    if (recordingTabs.has(id) === recording) return;
    if (recording) recordingTabs.add(id);
    else recordingTabs.delete(id);
    const tab = tabs.get(id);
    if (tab) syncNetworkRecording(tab);
    if (tab?.stopWaiting === null) emit({ type: "recording", ...key, recording });
  };

  const setCaptureDrawn = (key: DesktopBrowserTabKey, drawn: boolean | undefined) => {
    const id = keyOf(key);
    if (!drawn) {
      drawnTabs.delete(id);
      return;
    }
    drawnTabs.add(id);
    for (const done of drawWaiters.get(id) ?? []) done();
    drawWaiters.delete(id);
  };

  const loadFailed: DesktopBrowserHost["Service"]["loadFailed"] = (key, failure) => {
    if (tabs.has(keyOf(key))) emit({ type: "loadFailed", ...key, ...failure });
  };

  const handleCommandLine = (line: string) =>
    Effect.sync(() => {
      const command = decodeCommand(line);
      if (Option.isNone(command)) return;
      if (command.value.type === "turn") {
        if (command.value.active) {
          agentTurns.add(command.value.threadId);
          for (const tab of tabs.values()) {
            if (tab.key.threadId === command.value.threadId) syncNetworkRecording(tab);
          }
        } else endAgentTurn(command.value.threadId);
        return;
      }
      const tab = tabs.get(keyOf(command.value));
      if (!tab) return;
      if (command.value.type === "pointer") {
        const { threadId, tabId, phase, x, y } = command.value;
        runFork(PubSub.publish(pointers, { key: { threadId, tabId }, phase, x, y }));
        return;
      }
      if (command.value.type === "release") {
        dropRelay(tab);
        return;
      }
      if (command.value.type === "viewerSize") {
        setViewerSize(tab, command.value.size);
        return;
      }
      if (AGENT_INPUT_COMMAND.test(command.value.message)) tab.agentInputAt = performance.now();
      relayFor(tab).receive(command.value.message);
    });

  const humanStartedDownload = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    return (
      tab !== undefined &&
      !tab.agentOwnsPage &&
      performance.now() - tab.agentInputAt > AGENT_INPUT_WINDOW_MS
    );
  };

  const personTookPage = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    if (tab) tab.agentOwnsPage = false;
  };

  const agentLedPage = (source: Electron.WebContents) => {
    const tab = [...tabs.values()].find((candidate) => candidate.debuggee.webContents === source);
    return tab !== undefined && performance.now() - tab.agentLedAt <= AGENT_INPUT_WINDOW_MS;
  };

  const announceAll = Effect.suspend(() => {
    // A new backend: the old one's turns ended without telling us.
    agentTurns.clear();
    return Effect.forEach(
      [...tabs.values()],
      (tab) => {
        dropRelay(tab);
        // Announced once its first page is up.
        if (tab.stopWaiting !== null) return Effect.void;
        return PubSub.publishAll(outbox, announcement(tab.key));
      },
      { discard: true },
    );
  });

  return DesktopBrowserHost.of({
    pointers: Stream.fromPubSub(pointers),
    painting: Stream.fromPubSub(painting),
    viewerSizes: Stream.fromPubSub(viewerSizes),
    // Subscribes before announcing, so no attach falls between the two.
    events: Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(outbox);
        yield* announceAll;
        return Stream.fromSubscription(subscription);
      }),
    ).pipe(
      Stream.map((event) => lineEncoder.encode(`${encodeEvent(event)}\n`)),
      // The backend that asked for these sizes has gone.
      Stream.ensuring(
        Effect.sync(() => {
          for (const tab of tabs.values()) setViewerSize(tab, null);
        }),
      ),
    ),
    handleCommandLine,
    attach,
    detach,
    loadFailed,
    isShown,
    setShown,
    setRecording,
    setCaptureDrawn,
    placeDownload,
    humanStartedDownload,
    personTookPage,
    agentLedPage,
  });
});

export const layer = Layer.effect(DesktopBrowserHost, make);
