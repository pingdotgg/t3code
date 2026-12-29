import * as DateTime from "effect/DateTime";
import * as Clock from "effect/Clock";
import type {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
  PreviewAutomationOperation,
} from "@t3tools/contracts/previewAutomation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as RcMap from "effect/RcMap";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Base64 from "effect/encoding/Base64";

import { pageAgent, type PageResult } from "./pageAgent.ts";
import {
  AutomationFailure,
  DIAGNOSTIC_TEXT_LIMIT,
  executionFailure,
  fromApiError,
  fromPageResult,
  jpegSize,
  LIVE_JPEG_QUALITY,
  LIVE_MAX_WIDTH,
  movedFailure,
  OPAQUE_ORIGIN,
  type PageDialog,
  PageEngine,
  type PageTarget,
  pushBounded,
  SCRIPTED_OPERATIONS,
  toScreenshot,
  withoutDataPayload,
} from "./PageEngine.ts";
import { call, type DebuggerTarget, listen, type WebExtensionApi } from "./WebExtension.ts";

const OPERATIONS: ReadonlyArray<PreviewAutomationOperation> = [
  ...SCRIPTED_OPERATIONS,
  "setColorScheme",
  "resize",
];

// The browser shows a "being debugged" bar on every tab while a debugger is attached, so an
// agent tab lets go of it once it has been quiet this long.
const IDLE_DETACH = "45 seconds";

// A page that shows a dialog from before the debugger attached never answers it, and the
// protocol neither reports that dialog nor can answer it.
const ATTACH_TIMEOUT = "5 seconds";
// How long a page has to answer before what runs in it counts as stuck. The environment gives
// a request that timed out one more second to say so.
const BUSY_AFTER = "500 millis";
const NO_ANSWER = new AutomationFailure({
  tag: "PreviewAutomationExecutionError",
  message:
    "The page does not answer. It most likely shows a dialog that opened while no agent was working in it, which only the user can answer: ask them to, then try again. Navigating the tab elsewhere dismisses it.",
});

const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** The keys an agent presses by name; a single character is sent as itself. */
const NAMED_KEYS: Record<
  string,
  { readonly code: string; readonly keyCode: number; readonly text?: string }
> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};

const keyEvent = (key: string, modifiers: ReadonlyArray<string>) => {
  const bits = modifiers.reduce((mask, modifier) => mask | (MODIFIER_BITS[modifier] ?? 0), 0);
  const named = NAMED_KEYS[key];
  if (named !== undefined) {
    return {
      key,
      code: named.code,
      windowsVirtualKeyCode: named.keyCode,
      modifiers: bits,
      // A chord is a shortcut, not typing.
      ...(named.text !== undefined && (bits & ~MODIFIER_BITS.Shift!) === 0
        ? { text: named.text }
        : {}),
    };
  }
  const upper = key.toUpperCase();
  const single = key.length === 1;
  return {
    key,
    ...(single && /[A-Z]/.test(upper) ? { code: `Key${upper}` } : {}),
    ...(single && /\d/.test(key) ? { code: `Digit${key}` } : {}),
    ...(single ? { windowsVirtualKeyCode: upper.charCodeAt(0) } : {}),
    modifiers: bits,
    ...(single && (bits & ~MODIFIER_BITS.Shift!) === 0 ? { text: key } : {}),
  };
};

const PAGE_AGENT = pageAgent.toString();
const encodeCommand = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const MOVED_MARK = "__t3_agent_tab_moved__";
const originGuard = (origin: string) =>
  `if (location.origin !== ${encodeCommand(origin)}) throw new Error(${encodeCommand(MOVED_MARK)});`;

// The browser sends a picture when the page changes; this caps how often one is taken.
const SCREENCAST_INTERVAL_MS = 200;

interface ScreencastFrame {
  readonly sessionId: number;
  readonly data: string;
}

const MOUSE_BUTTONS = { left: 1, right: 2, middle: 4 } as const;

/** A request the page sent and the browser has not finished, by the protocol's request id. */
interface PendingRequest {
  readonly url: string;
  readonly method: string;
  readonly resourceType: string;
  /** Seconds, on the protocol's monotonic clock. */
  readonly startedAt: number;
  /** Milliseconds since the epoch at `startedAt`. */
  readonly wallMs: number;
  /** The site of the document that asked, and of the address it asked for first. */
  readonly site: string;
  readonly asked: string | undefined;
  /** Once a response came: the entry, so its end or failure lands on it. */
  entry?: Mutable<PreviewAutomationNetworkEntry>;
}

type Mutable<A> = { -readonly [K in keyof A]: A[K] };

// A page that never finishes its requests, as one that streams, does not grow this unbounded.
const PENDING_LIMIT = 500;

/** An entry with the site of the document it is of: an agent reads only those of its own site. */
interface Sited<A> {
  readonly site: string;
  readonly entry: A;
}

/** What a tab's pages logged and loaded while the debugger was attached to it. */
interface TabLog {
  readonly consoleEntries: Array<Sited<PreviewAutomationConsoleEntry>>;
  readonly networkEntries: Array<Sited<PreviewAutomationNetworkEntry>>;
  readonly pending: Map<string, PendingRequest>;
  /** The site of each script context, and of each recent request, by the protocol's ids. */
  readonly contexts: Map<number, string>;
  readonly requestSites: Map<string, string>;
  /** The site the tab itself shows. */
  mainSite?: string | undefined;
  /**
   * When the debugger last let go, or the user gave the tab back: what the browser replays
   * from before then is kept already, or not the agent's to read.
   */
  keptUntilMs?: number;
}

/** The site of a document at `url`; none for one whose address does not say whose it is. */
const siteOf = (url: unknown) => {
  if (typeof url !== "string" || !URL.canParse(url)) return undefined;
  const { origin } = new URL(url);
  return origin === OPAQUE_ORIGIN ? undefined : origin;
};

const ofSite = <A extends object>(entries: ReadonlyArray<Sited<A>> | undefined, site: string) =>
  (entries ?? []).flatMap((kept) => (kept.site === site ? [{ ...kept.entry }] : []));

/** Sets a key of a map that forgets its oldest past `PENDING_LIMIT`. */
const setBounded = <K, V>(map: Map<K, V>, key: K, value: V) => {
  map.delete(key);
  map.set(key, value);
  for (const oldest of map.keys()) {
    if (map.size <= PENDING_LIMIT) break;
    map.delete(oldest);
  }
};

interface RemoteObject {
  readonly type?: string;
  readonly value?: unknown;
  readonly unserializableValue?: string;
  readonly description?: string;
}

const remoteText = (argument: RemoteObject) => {
  if (typeof argument.value === "string") return argument.value;
  if (argument.value !== undefined) return JSON.stringify(argument.value) ?? String(argument.value);
  return argument.unserializableValue ?? argument.description ?? argument.type ?? "";
};

// The browser's own messages quote a `data:` URL whole; everything from the first one goes.
const withoutDataUrls = (text: string) =>
  text.replace(/(?<![a-z\d])data:[^,;]*[,;][\s\S]*/i, withoutDataPayload);

interface EvaluateResult {
  readonly result?: { readonly value?: unknown };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

/** Drives a page over the Chrome DevTools Protocol, with the input a person's would be. */
export const layer = (
  api: WebExtensionApi,
  debuggerApi: NonNullable<WebExtensionApi["debugger"]>,
) =>
  Layer.effect(
    PageEngine,
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      /**
       * Each open dialog with what keeps the debugger attached while it is open. Detached,
       * nothing would say the dialog closed, and the tab would read as blocked for good.
       */
      const dialogs = new Map<
        number,
        { readonly dialog: PageDialog; readonly hold: Scope.Closeable }
      >();
      /** Tabs being watched, with the pictures the browser sent and nobody has taken yet. */
      const screencasts = new Map<number, Queue.Queue<ScreencastFrame, AutomationFailure>>();
      /**
       * Tabs whose emulated colour scheme, or viewport, lasts only while the debugger stays
       * attached, so each holds the attachment.
       */
      const colorSchemes = new Map<number, Scope.Closeable>();
      const viewports = new Map<number, Scope.Closeable>();
      /**
       * Each agent tab's console and network, kept across detaching. Nothing is seen while the
       * debugger is detached; on attaching again the browser replays the console messages it
       * kept for the page, and those from before the detach are dropped as already kept.
       */
      const logs = new Map<number, TabLog>();
      /** Tabs the user has: nothing they do there is kept. */
      const withUser = new Set<number>();
      const logOf = (tabId: number) => {
        const known = logs.get(tabId);
        if (known !== undefined) return known;
        const created: TabLog = {
          consoleEntries: [],
          networkEntries: [],
          pending: new Map(),
          contexts: new Map(),
          requestSites: new Map(),
        };
        logs.set(tabId, created);
        return created;
      };

      /** Completed when a tab's next dialog opens. */
      const openings = new Map<number, Deferred.Deferred<void>>();
      const nextDialog = (tabId: number) =>
        Effect.suspend(() => {
          const known = openings.get(tabId) ?? Deferred.makeUnsafe<void>();
          openings.set(tabId, known);
          return Deferred.await(known);
        });

      const command = (tabId: number, method: string, params?: object) =>
        call(`debugger ${method}`, () => debuggerApi.sendCommand({ tabId }, method, params));

      const attach = (tabId: number) =>
        call("debugger.attach", () => debuggerApi.attach({ tabId }, "1.3")).pipe(
          // This extension's own attachment outlives a restart of its worker.
          Effect.catchIf(
            (error) => /already attached/i.test(error.message),
            () =>
              call("debugger.detach", () => debuggerApi.detach({ tabId })).pipe(
                Effect.andThen(call("debugger.attach", () => debuggerApi.attach({ tabId }, "1.3"))),
              ),
          ),
          Effect.andThen(command(tabId, "Page.enable")),
          // Diagnostics only: a tab that cannot report them is still driven.
          Effect.andThen(
            command(tabId, "Page.getFrameTree").pipe(
              Effect.map((tree) => {
                const { frameTree } = tree as { frameTree?: { frame?: { url?: string } } };
                logOf(tabId).mainSite = siteOf(frameTree?.frame?.url);
              }),
              Effect.ignore,
            ),
          ),
          Effect.andThen(
            Effect.forEach(
              ["Runtime.enable", "Network.enable", "Log.enable"],
              (method) => command(tabId, method).pipe(Effect.ignore),
              { discard: true },
            ),
          ),
          Effect.mapError(
            (error) =>
              new AutomationFailure({
                tag: "PreviewAutomationUnavailableError",
                message: `The browser's debugger could not attach to the tab: ${error.message}`,
              }),
          ),
          Effect.timeoutOrElse({ duration: ATTACH_TIMEOUT, orElse: () => Effect.fail(NO_ANSWER) }),
          Effect.tapError(() =>
            call("debugger.detach", () => debuggerApi.detach({ tabId })).pipe(Effect.ignore),
          ),
        );

      const attached = yield* RcMap.make({
        lookup: (tabId: number) =>
          Effect.acquireRelease(attach(tabId), () =>
            Effect.gen(function* () {
              // Detached, the browser no longer says when a dialog closes, or a request ends.
              dialogs.delete(tabId);
              const log = logs.get(tabId);
              if (log !== undefined) {
                log.pending.clear();
                log.contexts.clear();
                log.keptUntilMs = yield* Clock.currentTimeMillis;
              }
              yield* call("debugger.detach", () => debuggerApi.detach({ tabId }));
            }).pipe(Effect.ignore),
          ),
        idleTimeToLive: IDLE_DETACH,
      });

      const hold = (tabId: number) =>
        RcMap.get(attached, tabId).pipe(
          // A failure would be kept for as long as an attachment is; the next request tries again.
          Effect.tapError(() => RcMap.invalidate(attached, tabId)),
        );

      // Untraced, here and below: each is one step of a request that has its own span.
      /** Fails once the page shows a dialog: until that is answered, the page answers nothing. */
      const send = Effect.fnUntraced(function* (tabId: number, method: string, params?: object) {
        yield* hold(tabId);
        yield* unlessDialog(tabId);
        return yield* Effect.raceFirst(
          command(tabId, method, params).pipe(Effect.mapError(fromApiError)),
          Effect.andThen(nextDialog(tabId), dialogPending),
        );
      }, Effect.scoped);

      const untilDialog = (tabId: number, effect: Effect.Effect<void, AutomationFailure>) =>
        // Attached for as long as it runs, or no dialog would be heard of.
        RcMap.getOption(attached, tabId).pipe(
          Effect.ignore,
          Effect.andThen(Effect.raceFirst(effect, nextDialog(tabId))),
          Effect.scoped,
        );

      /**
       * Sends a person's input. All of it goes out at once, in order: ended in between, a press
       * would be left without its release. A dialog it opens is what it did, not a failure.
       */
      const dispatch = Effect.fnUntraced(function* (
        tabId: number,
        method: string,
        events: ReadonlyArray<object>,
      ) {
        yield* hold(tabId);
        yield* unlessDialog(tabId);
        yield* untilDialog(
          tabId,
          call(`debugger ${method}`, () =>
            Promise.all(events.map((event) => debuggerApi.sendCommand({ tabId }, method, event))),
          ).pipe(Effect.mapError(fromApiError)),
        );
      }, Effect.scoped);

      const closeDialog = Effect.fnUntraced(function* (tabId: number) {
        const open = dialogs.get(tabId);
        dialogs.delete(tabId);
        if (open !== undefined) yield* Scope.close(open.hold, Exit.void);
      });

      const pin = Effect.fnUntraced(function* (pins: Map<number, Scope.Closeable>, tabId: number) {
        if (pins.has(tabId)) return;
        const scope = yield* Scope.make();
        pins.set(tabId, scope);
        // Kept only once it holds: a request that ends first leaves nothing behind.
        yield* hold(tabId).pipe(
          Scope.provide(scope),
          Effect.onError(() => unpin(pins, tabId)),
        );
      });

      const unpin = Effect.fnUntraced(function* (
        pins: Map<number, Scope.Closeable>,
        tabId: number,
      ) {
        const scope = pins.get(tabId);
        pins.delete(tabId);
        if (scope !== undefined) yield* Scope.close(scope, Exit.void);
      });

      const isoAt = (ms: number) =>
        DateTime.formatIso(DateTime.makeUnsafe(Number.isFinite(ms) ? ms : 0));

      /** Keeps what a tab's page logged or loaded, from the protocol's events. */
      const collect = (tabId: number, method: string, params: unknown): void => {
        const event = (params ?? {}) as Record<string, unknown>;
        const log = logOf(tabId);
        const keepRequest = (site: string, entry: PreviewAutomationNetworkEntry) =>
          pushBounded(log.networkEntries, { site, entry });
        const logged = (
          site: string | undefined,
          level: string,
          text: string,
          timestamp: unknown,
          source: string | undefined,
        ) => {
          if (site === undefined || withUser.has(tabId)) return;
          const at = typeof timestamp === "number" ? timestamp : undefined;
          if (at !== undefined && log.keptUntilMs !== undefined && at <= log.keptUntilMs) return;
          pushBounded(log.consoleEntries, {
            site,
            entry: {
              level,
              text: text.slice(0, DIAGNOSTIC_TEXT_LIMIT),
              timestamp: isoAt(at ?? 0),
              ...(source === undefined ? {} : { source }),
            },
          });
        };
        switch (method) {
          case "Page.frameNavigated": {
            const { frame } = event as { frame?: { parentId?: string; url?: string } };
            if (frame !== undefined && frame.parentId === undefined) {
              log.mainSite = siteOf(frame.url);
            }
            return;
          }
          case "Runtime.executionContextCreated": {
            const { context } = event as { context?: { id?: number; origin?: string } };
            const site = siteOf(context?.origin);
            if (context?.id === undefined) return;
            if (site === undefined) log.contexts.delete(context.id);
            else log.contexts.set(context.id, site);
            return;
          }
          case "Runtime.executionContextDestroyed":
            return void log.contexts.delete(event.executionContextId as number);
          case "Runtime.executionContextsCleared":
            return log.contexts.clear();
          case "Runtime.consoleAPICalled": {
            const args = Array.isArray(event.args) ? (event.args as Array<RemoteObject>) : [];
            return logged(
              log.contexts.get(event.executionContextId as number),
              typeof event.type === "string" ? event.type : "log",
              args.map(remoteText).join(" "),
              event.timestamp,
              undefined,
            );
          }
          case "Runtime.exceptionThrown": {
            const details = (event.exceptionDetails ?? {}) as {
              readonly text?: string;
              readonly exception?: RemoteObject;
              readonly executionContextId?: number;
            };
            return logged(
              log.contexts.get(details.executionContextId ?? -1),
              "error",
              details.exception?.description ?? details.text ?? "Uncaught exception",
              event.timestamp,
              "exception",
            );
          }
          case "Log.entryAdded": {
            const entry = (event.entry ?? {}) as {
              readonly level?: string;
              readonly text?: string;
              readonly source?: string;
              readonly timestamp?: number;
              readonly url?: string;
              readonly networkRequestId?: string;
            };
            // Verbose entries are the browser's performance hints, many and seldom useful.
            if (entry.level === "verbose") return;
            // The browser does not say which document one is of. It is told by the request it is
            // about, or else by naming an address of the very site the tab shows.
            const named = siteOf(entry.url);
            return logged(
              entry.networkRequestId === undefined
                ? named === log.mainSite
                  ? named
                  : undefined
                : log.requestSites.get(entry.networkRequestId),
              entry.level ?? "info",
              withoutDataUrls(entry.text ?? ""),
              entry.timestamp,
              entry.source,
            );
          }
          case "Network.requestWillBeSent": {
            const requestId = event.requestId as string;
            const request = (event.request ?? {}) as {
              readonly url?: string;
              readonly method?: string;
            };
            const redirect = event.redirectResponse as { readonly status?: number } | undefined;
            const earlier = log.pending.get(requestId);
            const startedAt = typeof event.timestamp === "number" ? event.timestamp : 0;
            const wallMs = typeof event.wallTime === "number" ? event.wallTime * 1000 : 0;
            // A redirect reuses the request's id: the hop that ended is an entry of its own.
            if (earlier !== undefined && redirect !== undefined && earlier.entry === undefined) {
              keepRequest(earlier.site, {
                url: earlier.url,
                method: earlier.method,
                status: redirect.status ?? null,
                failed: false,
                timestamp: isoAt(earlier.wallMs + (startedAt - earlier.startedAt) * 1000),
                resourceType: earlier.resourceType,
                durationMs: Math.round((startedAt - earlier.startedAt) * 1000),
              });
            }
            log.pending.delete(requestId);
            log.requestSites.delete(requestId);
            if (withUser.has(tabId) || (log.keptUntilMs !== undefined && wallMs <= log.keptUntilMs))
              return;
            // A chain that began unseen: with the user, or on a site that is nobody's here.
            if (redirect !== undefined && earlier === undefined) return;
            // A page's own load is of the site it leads to, each hop of it in turn; anything
            // else is of the document that asked.
            const site = siteOf(event.documentURL);
            const target = siteOf(request.url);
            const asked = earlier === undefined ? target : earlier.asked;
            if (site === undefined) return;
            // Where a third site then sends a page's request is not for the page to know either.
            if (redirect !== undefined && target !== site && target !== asked) return;
            setBounded(log.requestSites, requestId, site);
            setBounded(log.pending, requestId, {
              site,
              asked,
              url: withoutDataPayload(request.url ?? ""),
              method: request.method ?? "GET",
              resourceType: typeof event.type === "string" ? event.type.toLowerCase() : "other",
              startedAt,
              wallMs,
            });
            return;
          }
          case "Network.responseReceived": {
            const pending = log.pending.get(event.requestId as string);
            if (pending === undefined || pending.entry !== undefined) return;
            const response = (event.response ?? {}) as { readonly status?: number };
            const at = typeof event.timestamp === "number" ? event.timestamp : pending.startedAt;
            // Kept at its response, as the built-in browser keeps it: a stream may never end.
            const entry: Mutable<PreviewAutomationNetworkEntry> = {
              url: pending.url,
              method: pending.method,
              status: response.status ?? null,
              failed: false,
              timestamp: isoAt(pending.wallMs + (at - pending.startedAt) * 1000),
              resourceType: pending.resourceType,
              durationMs: Math.round((at - pending.startedAt) * 1000),
            };
            pending.entry = entry;
            return keepRequest(pending.site, entry);
          }
          case "Network.loadingFinished":
          case "Network.loadingFailed": {
            const requestId = event.requestId as string;
            const pending = log.pending.get(requestId);
            log.pending.delete(requestId);
            if (pending === undefined) return;
            const at = typeof event.timestamp === "number" ? event.timestamp : pending.startedAt;
            const durationMs = Math.round((at - pending.startedAt) * 1000);
            if (method === "Network.loadingFinished") {
              if (pending.entry !== undefined) pending.entry.durationMs = durationMs;
              return;
            }
            const errorText =
              event.canceled === true ? "canceled" : String(event.errorText ?? "failed");
            if (pending.entry !== undefined) {
              pending.entry.failed = true;
              pending.entry.errorText = errorText;
              pending.entry.durationMs = durationMs;
              return;
            }
            return keepRequest(pending.site, {
              url: pending.url,
              method: pending.method,
              status: null,
              failed: true,
              errorText,
              timestamp: isoAt(pending.wallMs + durationMs),
              resourceType: pending.resourceType,
              durationMs,
            });
          }
        }
      };

      const forget = Effect.fnUntraced(function* (tabId: number) {
        yield* closeDialog(tabId);
        openings.delete(tabId);
        logs.delete(tabId);
        yield* unpin(colorSchemes, tabId);
        yield* unpin(viewports, tabId);
        const screencast = screencasts.get(tabId);
        if (screencast !== undefined) {
          yield* Queue.fail(
            screencast,
            executionFailure("The browser's debugger let go of the tab."),
          );
        }
        yield* RcMap.invalidate(attached, tabId);
      });

      yield* listen(debuggerApi.onEvent).pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* ([source, method, params]) {
            const tabId = (source as DebuggerTarget).tabId;
            if (tabId === undefined) return;
            if (method === "Page.screencastFrame") {
              const frame = params as Partial<ScreencastFrame>;
              const screencast = screencasts.get(tabId);
              if (frame.sessionId === undefined) return;
              if (screencast === undefined || frame.data === undefined) {
                return yield* command(tabId, "Page.screencastFrameAck", {
                  sessionId: frame.sessionId,
                }).pipe(Effect.ignore);
              }
              return yield* Queue.offer(screencast, {
                sessionId: frame.sessionId,
                data: frame.data,
              });
            }
            if (method === "Page.javascriptDialogClosed") return yield* closeDialog(tabId);
            if (method !== "Page.javascriptDialogOpening") return collect(tabId, method, params);
            const opened = params as {
              readonly type?: string;
              readonly message?: string;
              readonly defaultPrompt?: string;
            };
            yield* closeDialog(tabId);
            const hold = yield* Scope.make();
            dialogs.set(tabId, {
              dialog: {
                type: opened.type ?? "alert",
                message: opened.message ?? "",
                defaultValue: opened.defaultPrompt ?? "",
              },
              hold,
            });
            yield* RcMap.get(attached, tabId).pipe(Scope.provide(hold), Effect.ignore);
            const opening = openings.get(tabId);
            openings.delete(tabId);
            if (opening !== undefined) yield* Deferred.succeed(opening, undefined);
          }),
        ),
        Effect.forkScoped,
      );
      // The user dismissing the browser's debugging bar detaches behind the worker's back.
      yield* listen(debuggerApi.onDetach).pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* ([source]) {
            const tabId = (source as DebuggerTarget).tabId;
            if (tabId === undefined) return;
            const wasKept = logs.has(tabId);
            yield* forget(tabId);
            // Attached again, the browser replays what the page logged, whoever had it then.
            if (wasKept) logOf(tabId).keptUntilMs = yield* Clock.currentTimeMillis;
          }),
        ),
        Effect.forkScoped,
      );

      const dialogPending = new AutomationFailure({
        tag: "PreviewAutomationControlInterruptedError",
        message: "The page is showing a dialog.",
        detail: "dialogPending",
      });
      const unlessDialog = (tabId: number) =>
        Effect.suspend(() => (dialogs.has(tabId) ? dialogPending : Effect.void));

      const evaluateRaw = Effect.fnUntraced(function* (
        tabId: number,
        expression: string,
        awaitPromise: boolean,
      ) {
        const response = (yield* send(tabId, "Runtime.evaluate", {
          expression,
          awaitPromise,
          returnByValue: true,
          userGesture: true,
        })) as EvaluateResult;
        if (response.exceptionDetails !== undefined) {
          const { exception, text } = response.exceptionDetails;
          const thrown = exception?.description ?? text ?? "The script threw.";
          return yield* thrown.includes(MOVED_MARK) ? movedFailure : executionFailure(thrown);
        }
        return response.result?.value ?? null;
      });

      // The guard is a statement of its own ahead of the script, so it runs in the same
      // document as the script does and leaves the script's value as the result.
      const evaluate = Effect.fnUntraced(function* (
        page: PageTarget,
        expression: string,
        awaitPromise: boolean,
      ) {
        yield* hold(page.tabId);
        return yield* evaluateRaw(
          page.tabId,
          `${originGuard(page.origin)}\n${expression}`,
          awaitPromise,
        ).pipe(Effect.onInterrupt(() => stopIfBusy(page.tabId)));
      }, Effect.scoped);

      /**
       * Ends a script nobody waits for any more, or a loop would hold the page up for good.
       * One that awaits is left alone: with no script running, it is the page's next that ends.
       */
      const stopIfBusy = Effect.fnUntraced(function* (tabId: number) {
        const answered = yield* command(tabId, "Runtime.evaluate", { expression: "0" }).pipe(
          Effect.exit,
          Effect.timeoutOption(BUSY_AFTER),
        );
        if (Option.isSome(answered) || dialogs.has(tabId)) return;
        // Not waited on: a page held up by something else may never acknowledge it.
        yield* command(tabId, "Runtime.terminateExecution").pipe(
          Effect.ignore,
          Effect.forkIn(scope, { startImmediately: true }),
        );
      });

      // Input goes to whatever document the tab holds, so the site is checked right before it.
      const input = Effect.fnUntraced(function* (page: PageTarget) {
        yield* evaluateRaw(page.tabId, originGuard(page.origin), false);
      });

      return PageEngine.of({
        operations: OPERATIONS,
        run: Effect.fnUntraced(function* (page, command) {
          const value = yield* evaluateRaw(
            page.tabId,
            `(${PAGE_AGENT})(${encodeCommand(command)},${encodeCommand(page.origin)})`,
            false,
          );
          return yield* fromPageResult(value as PageResult | undefined);
        }),
        pointer: Effect.fnUntraced(function* (page, pointer) {
          yield* input(page);
          const { tabId } = page;
          const at = { x: pointer.x, y: pointer.y };
          const events: Array<object> = [{ type: "mouseMoved", ...at }];
          for (let clickCount = 1; clickCount <= pointer.clickCount; clickCount++) {
            const press = { ...at, button: pointer.button, clickCount };
            events.push(
              { type: "mousePressed", buttons: MOUSE_BUTTONS[pointer.button], ...press },
              { type: "mouseReleased", ...press },
            );
          }
          yield* dispatch(tabId, "Input.dispatchMouseEvent", events);
        }),
        insertText: Effect.fnUntraced(function* (page, text) {
          yield* input(page);
          yield* dispatch(page.tabId, "Input.insertText", [{ text }]);
        }),
        press: Effect.fnUntraced(function* (page, key, modifiers) {
          yield* input(page);
          const event = keyEvent(key, modifiers);
          yield* dispatch(page.tabId, "Input.dispatchKeyEvent", [
            { type: "text" in event ? "keyDown" : "rawKeyDown", ...event },
            { type: "keyUp", ...event },
          ]);
        }),
        screenshot: Effect.fnUntraced(function* (page, size) {
          // The browser's own id of the document, new for each one: between two of the same site,
          // another site's may have shown.
          const shown = send(page.tabId, "Page.getFrameTree").pipe(
            Effect.map(
              (tree) =>
                (tree as { frameTree?: { frame?: { loaderId?: string } } }).frameTree?.frame
                  ?.loaderId,
            ),
          );
          const before = yield* shown;
          yield* input(page);
          const captured = (yield* send(page.tabId, "Page.captureScreenshot", {
            format: "png",
          })) as { readonly data?: string };
          // The debugger captures this tab whatever the window shows, so only the document can
          // have changed under it.
          if (!before || (yield* shown) !== before) return yield* movedFailure;
          return yield* toScreenshot(captured.data ?? "", size);
        }),
        evaluate,
        setColorScheme: Effect.fnUntraced(function* (tabId, colorScheme) {
          if (colorScheme === "system") {
            // Let go of even when it fails: once detached, the tab is back to its own anyway.
            yield* send(tabId, "Emulation.setEmulatedMedia", { features: [] }).pipe(
              Effect.ensuring(unpin(colorSchemes, tabId)),
            );
            return;
          }
          yield* pin(colorSchemes, tabId);
          yield* send(tabId, "Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: colorScheme }],
          });
        }),
        // The page lays out at the size asked for; the window, and its tab, keep theirs.
        resize: Effect.fnUntraced(function* (tabId, setting) {
          if (setting._tag === "fill") {
            // An override lasts only while attached, so a tab that holds none has none.
            if (!viewports.has(tabId)) return;
            yield* send(tabId, "Emulation.clearDeviceMetricsOverride").pipe(
              Effect.ensuring(unpin(viewports, tabId)),
            );
            return;
          }
          yield* pin(viewports, tabId);
          yield* send(tabId, "Emulation.setDeviceMetricsOverride", {
            width: setting.width,
            height: setting.height,
            // The display's own density, as the built-in browser keeps it.
            deviceScaleFactor: 0,
            mobile: false,
          });
        }),
        // Attached now, a page loaded next has its requests seen from the first.
        adopt: Effect.fnUntraced(function* (tabId) {
          yield* hold(tabId).pipe(Effect.scoped, Effect.ignore);
        }),
        // The browser shows its own dialogs to whoever has the tab. What the user does there is
        // not the agent's to read, then or once the tab comes back.
        prepare: Effect.fnUntraced(function* (tabId, userHas) {
          if (withUser.has(tabId) === userHas) return;
          if (userHas) withUser.add(tabId);
          else withUser.delete(tabId);
          const log = logOf(tabId);
          log.pending.clear();
          log.requestSites.clear();
          if (!userHas) log.keptUntilMs = yield* Clock.currentTimeMillis;
        }),
        diagnostics: Effect.fnUntraced(function* (page) {
          const log = yield* Effect.sync(() => logs.get(page.tabId));
          return {
            consoleEntries: ofSite(log?.consoleEntries, page.origin),
            networkEntries: ofSite(log?.networkEntries, page.origin),
          };
        }),
        dialog: Effect.fn("PageEngine.dialog")((tabId) =>
          Effect.sync(() => Option.fromUndefinedOr(dialogs.get(tabId)?.dialog)),
        ),
        answerDialog: Effect.fnUntraced(function* (tabId, accept, promptText) {
          if (!dialogs.has(tabId)) return yield* executionFailure("The page shows no dialog.");
          // Answered or not, the dialog is no longer waited on: when the browser says there
          // is none to answer, a remembered one would block the tab for good.
          yield* command(tabId, "Page.handleJavaScriptDialog", {
            accept,
            ...(promptText === undefined ? {} : { promptText }),
          }).pipe(Effect.mapError(fromApiError), Effect.ensuring(closeDialog(tabId)));
        }),
        watch: Effect.fnUntraced(function* (tabId) {
          yield* RcMap.get(attached, tabId);
          const frames = yield* Queue.unbounded<ScreencastFrame, AutomationFailure>();
          const acknowledge = (frame: ScreencastFrame) =>
            command(tabId, "Page.screencastFrameAck", { sessionId: frame.sessionId }).pipe(
              Effect.ignore,
            );
          yield* Effect.acquireRelease(
            Effect.sync(() => screencasts.set(tabId, frames)),
            () =>
              Effect.sync(() => screencasts.delete(tabId)).pipe(
                Effect.andThen(command(tabId, "Page.stopScreencast")),
                Effect.ignore,
              ),
          );
          yield* command(tabId, "Page.startScreencast", {
            format: "jpeg",
            quality: LIVE_JPEG_QUALITY,
            maxWidth: LIVE_MAX_WIDTH,
            maxHeight: LIVE_MAX_WIDTH,
          }).pipe(Effect.mapError(fromApiError));
          // The browser sends its next picture once this one is acknowledged, so it captures
          // no faster than pictures are taken from here.
          let taken: ScreencastFrame | undefined;
          return {
            intervalMs: SCREENCAST_INTERVAL_MS,
            next: Effect.gen(function* () {
              if (taken !== undefined) yield* acknowledge(taken);
              taken = undefined;
              const waiting = [yield* Queue.take(frames), ...(yield* Queue.clear(frames))];
              const latest = waiting.pop();
              yield* Effect.forEach(waiting, acknowledge, { discard: true });
              taken = latest;
              const jpeg = Result.getOrUndefined(Base64.decode(latest?.data ?? ""));
              const size = jpeg === undefined ? undefined : jpegSize(jpeg);
              if (jpeg === undefined || size === undefined) {
                return yield* executionFailure("The browser sent no picture of the tab.");
              }
              return { ...size, jpeg };
            }),
          };
        }),
        untilDialog,
        release: Effect.fnUntraced(function* (tabId) {
          withUser.delete(tabId);
          yield* forget(tabId);
        }),
      });
    }),
  );
