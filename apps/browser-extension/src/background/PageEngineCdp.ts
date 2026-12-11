import type { PreviewAutomationOperation } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { pageAgent, type PageResult } from "./pageAgent.ts";
import {
  AutomationFailure,
  executionFailure,
  fromApiError,
  fromPageResult,
  type PageDialog,
  PageEngine,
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
      const dialogs = new Map<number, PageDialog>();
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
            call("debugger.detach", () => debuggerApi.detach({ tabId })).pipe(Effect.ignore),
          ),
        idleTimeToLive: IDLE_DETACH,
      });

      // Untraced, here and below: each is one step of a request that has its own span.
      const send = Effect.fnUntraced(function* (tabId: number, method: string, params?: object) {
        yield* RcMap.get(attached, tabId);
        return yield* command(tabId, method, params).pipe(Effect.mapError(fromApiError));
      }, Effect.scoped);

      const forget = Effect.fnUntraced(function* (tabId: number) {
        dialogs.delete(tabId);
        const pin = pinned.get(tabId);
        pinned.delete(tabId);
        if (pin !== undefined) yield* Scope.close(pin, Exit.void);
        yield* RcMap.invalidate(attached, tabId);
      });

      yield* listen(debuggerApi.onEvent).pipe(
        Stream.runForEach(([source, method, params]) =>
          Effect.sync(() => {
            const tabId = (source as DebuggerTarget).tabId;
            if (tabId === undefined) return;
            if (method === "Page.javascriptDialogClosed") dialogs.delete(tabId);
            if (method !== "Page.javascriptDialogOpening") return;
            const opened = params as {
              readonly type?: string;
              readonly message?: string;
              readonly defaultPrompt?: string;
            };
            dialogs.set(tabId, {
              type: opened.type ?? "alert",
              message: opened.message ?? "",
              defaultValue: opened.defaultPrompt ?? "",
            });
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

      const evaluate = Effect.fnUntraced(function* (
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
          return yield* executionFailure(exception?.description ?? text ?? "The script threw.");
        }
        return response.result?.value ?? null;
      });

      return PageEngine.of({
        operations: OPERATIONS,
        run: Effect.fnUntraced(function* (tabId, input) {
          const value = yield* evaluate(tabId, `(${PAGE_AGENT})(${encodeCommand(input)})`, false);
          return yield* fromPageResult(value as PageResult | undefined);
        }),
        pointer: Effect.fnUntraced(function* (tabId, input) {
          yield* unlessDialog(tabId);
          const at = { x: input.x, y: input.y };
          yield* send(tabId, "Input.dispatchMouseEvent", { type: "mouseMoved", ...at });
          if (input.action === "hover") return;
          for (let clickCount = 1; clickCount <= input.clickCount; clickCount++) {
            const press = { ...at, button: input.button, clickCount };
            yield* send(tabId, "Input.dispatchMouseEvent", {
              type: "mousePressed",
              buttons: MOUSE_BUTTONS[input.button],
              ...press,
            });
            yield* send(tabId, "Input.dispatchMouseEvent", { type: "mouseReleased", ...press });
          }
        }),
        insertText: Effect.fnUntraced(function* (tabId, text) {
          yield* unlessDialog(tabId);
          yield* send(tabId, "Input.insertText", { text });
        }),
        press: Effect.fnUntraced(function* (tabId, key, modifiers) {
          yield* unlessDialog(tabId);
          const event = keyEvent(key, modifiers);
          yield* send(tabId, "Input.dispatchKeyEvent", {
            type: "text" in event ? "keyDown" : "rawKeyDown",
            ...event,
          });
          yield* send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...event });
        }),
        screenshot: Effect.fnUntraced(function* (tabId, page) {
          const captured = (yield* send(tabId, "Page.captureScreenshot", { format: "png" })) as {
            readonly data?: string;
          };
          return yield* toScreenshot(captured.data ?? "", page);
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
          Effect.sync(() => Option.fromUndefinedOr(dialogs.get(tabId))),
        ),
        answerDialog: Effect.fnUntraced(function* (tabId, accept, promptText) {
          if (!dialogs.has(tabId)) return yield* executionFailure("The page shows no dialog.");
          yield* send(tabId, "Page.handleJavaScriptDialog", {
            accept,
            ...(promptText === undefined ? {} : { promptText }),
          });
          dialogs.delete(tabId);
        }),
        release: forget,
      });
    }),
  );
