import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pageAgent, type PageCommand, type PageResult } from "./pageAgent.ts";
import {
  executionFailure,
  fromApiError,
  fromPageResult,
  PageEngine,
  SCRIPTED_OPERATIONS,
  toScreenshot,
} from "./PageEngine.ts";
import { call, type WebExtensionApi } from "./WebExtension.ts";

interface EvaluateOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
}

// Runs in the page's own world, where the page's content security policy decides whether a
// string may run as script. Self-contained, as `pageAgent` is.
async function evaluateInPage(expression: string): Promise<EvaluateOutcome> {
  try {
    const AsyncFunction = (async () => undefined).constructor as new (
      body: string,
    ) => () => Promise<unknown>;
    let run: () => Promise<unknown>;
    try {
      run = new AsyncFunction(`return (${expression}\n);`);
    } catch {
      run = new AsyncFunction(expression);
    }
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const unsupported = (what: string) =>
  Effect.fail(executionFailure(`This browser cannot ${what} for an extension.`));

/** Drives a page with scripts the extension injects. Works wherever WebExtensions do. */
export const layer = (api: WebExtensionApi) => {
  // Untraced, here and below: each is one step of a request that has its own span.
  const run = Effect.fnUntraced(function* (tabId: number, command: PageCommand) {
    const [frame] = yield* call("scripting.executeScript", () =>
      api.scripting.executeScript({
        target: { tabId },
        func: pageAgent as (...args: Array<never>) => unknown,
        args: [command],
      }),
    ).pipe(Effect.mapError(fromApiError));
    return yield* fromPageResult(frame?.result as PageResult | undefined);
  });

  return Layer.succeed(PageEngine)(
    PageEngine.of({
      operations: SCRIPTED_OPERATIONS,
      run,
      pointer: Effect.fnUntraced(function* (tabId, input) {
        yield* run(tabId, { kind: "pointer", ...input });
      }),
      insertText: Effect.fnUntraced(function* (tabId, text) {
        yield* run(tabId, { kind: "insertText", text });
      }),
      press: Effect.fnUntraced(function* (tabId, key, modifiers) {
        yield* run(tabId, { kind: "key", key, modifiers });
      }),
      screenshot: Effect.fnUntraced(function* (tabId, page) {
        const capture = api.tabs.captureVisibleTab?.bind(api.tabs);
        const tab = yield* call("tabs.get", () => api.tabs.get(tabId)).pipe(
          Effect.mapError(fromApiError),
        );
        // Only the tab in front of its window can be captured without the debugger.
        if (capture === undefined || !tab.active) {
          return yield* executionFailure(
            "This browser captures only the tab in front. Bring the agent's tab forward and try again.",
          );
        }
        const dataUrl = yield* call("tabs.captureVisibleTab", () =>
          capture(tab.windowId, { format: "png" }),
        ).pipe(Effect.mapError(fromApiError));
        return yield* toScreenshot(dataUrl.slice(dataUrl.indexOf(",") + 1), page);
      }),
      evaluate: Effect.fnUntraced(function* (tabId, expression) {
        const [frame] = yield* call("scripting.executeScript", () =>
          api.scripting.executeScript({
            target: { tabId },
            world: "MAIN",
            func: evaluateInPage as (...args: Array<never>) => unknown,
            args: [expression],
          }),
        ).pipe(Effect.mapError(fromApiError));
        const outcome = frame?.result as EvaluateOutcome | undefined;
        if (outcome === undefined) return yield* executionFailure("The page did not answer.");
        if (!outcome.ok) return yield* executionFailure(outcome.error ?? "The script threw.");
        return outcome.value ?? null;
      }),
      setColorScheme: Effect.fnUntraced(function* () {
        return yield* unsupported("emulate a colour scheme");
      }),
      dialog: Effect.fnUntraced(function* () {
        return yield* Effect.succeedNone;
      }),
      answerDialog: Effect.fnUntraced(function* () {
        return yield* unsupported("answer a page's dialog");
      }),
      release: Effect.fnUntraced(function* () {}),
    }),
  );
};
