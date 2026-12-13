import type { PreviewAutomationOperation } from "@t3tools/contracts";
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
  executionFailure,
  fromApiError,
  fromPageResult,
  jpegSize,
  LIVE_JPEG_QUALITY,
  LIVE_MAX_WIDTH,
  movedFailure,
  type PageDialog,
  PageEngine,
  type PageTarget,
  SCRIPTED_OPERATIONS,
  toScreenshot,
} from "./PageEngine.ts";
import { call, type DebuggerTarget, listen, type WebExtensionApi } from "./WebExtension.ts";

const OPERATIONS: ReadonlyArray<PreviewAutomationOperation> = [
  ...SCRIPTED_OPERATIONS,
  "setColorScheme",
  "dialog",
];

// The browser shows a "being debugged" bar on every tab while a debugger is attached, so an
// agent tab lets go of it once it has been quiet this long.
const IDLE_DETACH = "45 seconds";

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
      /** Tabs whose emulated colour scheme lasts only while the debugger stays attached. */
      const pinned = new Map<number, Scope.Closeable>();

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
          Effect.mapError(
            (error) =>
              new AutomationFailure({
                tag: "PreviewAutomationUnavailableError",
                message: `The browser's debugger could not attach to the tab: ${error.message}`,
              }),
          ),
        );

      const attached = yield* RcMap.make({
        lookup: (tabId: number) =>
          Effect.acquireRelease(attach(tabId), () =>
            // Detached, the browser no longer says when a dialog closes.
            Effect.sync(() => dialogs.delete(tabId)).pipe(
              Effect.andThen(call("debugger.detach", () => debuggerApi.detach({ tabId }))),
              Effect.ignore,
            ),
          ),
        idleTimeToLive: IDLE_DETACH,
      });

      // Untraced, here and below: each is one step of a request that has its own span.
      const send = Effect.fnUntraced(function* (tabId: number, method: string, params?: object) {
        yield* RcMap.get(attached, tabId);
        return yield* command(tabId, method, params).pipe(Effect.mapError(fromApiError));
      }, Effect.scoped);

      const closeDialog = Effect.fnUntraced(function* (tabId: number) {
        const open = dialogs.get(tabId);
        dialogs.delete(tabId);
        if (open !== undefined) yield* Scope.close(open.hold, Exit.void);
      });

      const forget = Effect.fnUntraced(function* (tabId: number) {
        yield* closeDialog(tabId);
        const pin = pinned.get(tabId);
        pinned.delete(tabId);
        if (pin !== undefined) yield* Scope.close(pin, Exit.void);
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
            if (method !== "Page.javascriptDialogOpening") return;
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
          }),
        ),
        Effect.forkScoped,
      );
      // The user dismissing the browser's debugging bar detaches behind the worker's back.
      yield* listen(debuggerApi.onDetach).pipe(
        Stream.runForEach(([source]) => {
          const tabId = (source as DebuggerTarget).tabId;
          return tabId === undefined ? Effect.void : forget(tabId);
        }),
        Effect.forkScoped,
      );

      // A page blocked on a dialog answers nothing until the dialog is answered.
      const unlessDialog = (tabId: number) =>
        dialogs.has(tabId)
          ? Effect.fail(
              new AutomationFailure({
                tag: "PreviewAutomationControlInterruptedError",
                message: "The page is showing a dialog.",
                detail: "dialogPending",
              }),
            )
          : Effect.void;

      const evaluateRaw = Effect.fnUntraced(function* (
        tabId: number,
        expression: string,
        awaitPromise: boolean,
      ) {
        yield* unlessDialog(tabId);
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
      const evaluate = (page: PageTarget, expression: string, awaitPromise: boolean) =>
        evaluateRaw(page.tabId, `${originGuard(page.origin)}\n${expression}`, awaitPromise);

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
          yield* send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
          if (pointer.action === "hover") return;
          for (let clickCount = 1; clickCount <= pointer.clickCount; clickCount++) {
            const press = { ...at, button: pointer.button, clickCount };
            yield* send(tabId, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              buttons: MOUSE_BUTTONS[pointer.button],
              ...press,
            });
            yield* send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...press });
          }
        }),
        insertText: Effect.fnUntraced(function* (page, text) {
          yield* input(page);
          yield* send(page.tabId, "Input.insertText", { text });
        }),
        press: Effect.fnUntraced(function* (page, key, modifiers) {
          yield* input(page);
          const event = keyEvent(key, modifiers);
          yield* send(page.tabId, "Input.dispatchKeyEvent", {
            type: "text" in event ? "keyDown" : "rawKeyDown",
            ...event,
          });
          yield* send(page.tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...event });
        }),
        screenshot: Effect.fnUntraced(function* (page, size) {
          yield* input(page);
          const captured = (yield* send(page.tabId, "Page.captureScreenshot", {
            format: "png",
          })) as { readonly data?: string };
          // The debugger captures this tab whatever the window shows, so only the site can
          // have changed under it.
          yield* input(page);
          return yield* toScreenshot(captured.data ?? "", size);
        }),
        evaluate,
        setColorScheme: Effect.fnUntraced(function* (tabId, colorScheme) {
          const pin = pinned.get(tabId);
          if (colorScheme === "system") {
            pinned.delete(tabId);
            yield* send(tabId, "Emulation.setEmulatedMedia", { features: [] });
            if (pin !== undefined) yield* Scope.close(pin, Exit.void);
            return;
          }
          if (pin === undefined) {
            const scope = yield* Scope.make();
            pinned.set(tabId, scope);
            yield* RcMap.get(attached, tabId).pipe(Scope.provide(scope));
          }
          yield* send(tabId, "Emulation.setEmulatedMedia", {
            features: [{ name: "prefers-color-scheme", value: colorScheme }],
          });
        }),
        dialog: Effect.fn("PageEngine.dialog")((tabId) =>
          Effect.sync(() => Option.fromUndefinedOr(dialogs.get(tabId)?.dialog)),
        ),
        answerDialog: Effect.fnUntraced(function* (tabId, accept, promptText) {
          if (!dialogs.has(tabId)) return yield* executionFailure("The page shows no dialog.");
          // Answered or not, the dialog is no longer waited on: when the browser says there
          // is none to answer, a remembered one would block the tab for good.
          yield* send(tabId, "Page.handleJavaScriptDialog", {
            accept,
            ...(promptText === undefined ? {} : { promptText }),
          }).pipe(Effect.ensuring(closeDialog(tabId)));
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
        release: forget,
      });
    }),
  );
