import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { pageAgent, type PageCommand, type PageResult } from "./pageAgent.ts";
import {
  executionFailure,
  fromApiError,
  fromPageResult,
  movedFailure,
  OPAQUE_ORIGIN,
  PageEngine,
  type PageTarget,
  SCRIPTED_OPERATIONS,
  toScreenshot,
} from "./PageEngine.ts";
import { call, type WebExtensionApi } from "./WebExtension.ts";

interface EvaluateOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly moved?: boolean;
}

// Runs in the page's own world, where the page's content security policy decides whether a
// string may run as script. Self-contained, as `pageAgent` is.
async function evaluateInPage(expression: string, origin: string): Promise<EvaluateOutcome> {
  if (location.origin !== origin) return { ok: false, moved: true };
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

const originOf = (url: string | undefined) => {
  if (url === undefined) return undefined;
  if (url === "" || !URL.canParse(url)) return OPAQUE_ORIGIN;
  return new URL(url).origin;
};

const unsupported = (what: string) =>
  Effect.fail(executionFailure(`This browser cannot ${what} for an extension.`));

/** Drives a page with scripts the extension injects. Works wherever WebExtensions do. */
export const layer = (api: WebExtensionApi) => {
  // Untraced, here and below: each is one step of a request that has its own span.
  const run = Effect.fnUntraced(function* (page: PageTarget, command: PageCommand) {
    const [frame] = yield* call("scripting.executeScript", () =>
      api.scripting.executeScript({
        target: { tabId: page.tabId },
        func: pageAgent as (...args: Array<never>) => unknown,
        args: [command, page.origin],
      }),
    ).pipe(Effect.mapError(fromApiError));
    return yield* fromPageResult(frame?.result as PageResult | undefined);
  });

  /** The tab's address, while it is on the site the thread may see. */
  const address = Effect.fnUntraced(function* (page: PageTarget) {
    const tab = yield* call("tabs.get", () => api.tabs.get(page.tabId)).pipe(
      Effect.mapError(fromApiError),
    );
    return originOf(tab.url) === page.origin ? (tab.url ?? "") : undefined;
  });

  return Layer.succeed(PageEngine)(
    PageEngine.of({
      operations: SCRIPTED_OPERATIONS,
      run,
      pointer: Effect.fnUntraced(function* (page, input) {
        yield* run(page, { kind: "pointer", ...input });
      }),
      insertText: Effect.fnUntraced(function* (page, text) {
        yield* run(page, { kind: "insertText", text });
      }),
      press: Effect.fnUntraced(function* (page, key, modifiers) {
        yield* run(page, { kind: "key", key, modifiers });
      }),
      screenshot: Effect.fnUntraced(function* (page, size) {
        // Only a capture the browser binds to the tab is the tab's. One of "the visible tab"
        // is of whatever the window shows by then, which the user may have changed, so a
        // browser that offers nothing else, as Safari, gives no picture.
        const capture = api.tabs.captureTab?.bind(api.tabs);
        if (capture === undefined) {
          return yield* executionFailure("This browser cannot capture one tab by itself.");
        }
        const before = yield* address(page);
        const dataUrl = yield* call("tabs.captureTab", () =>
          capture(page.tabId, { format: "png" }),
        ).pipe(Effect.mapError(fromApiError));
        // The tab is the agent's own, so only the site can have changed under the capture.
        if (before === undefined || (yield* address(page)) !== before) return yield* movedFailure;
        return yield* toScreenshot(dataUrl.slice(dataUrl.indexOf(",") + 1), size);
      }),
      evaluate: Effect.fnUntraced(function* (page, expression) {
        const [frame] = yield* call("scripting.executeScript", () =>
          api.scripting.executeScript({
            target: { tabId: page.tabId },
            world: "MAIN",
            func: evaluateInPage as (...args: Array<never>) => unknown,
            args: [expression, page.origin],
          }),
        ).pipe(Effect.mapError(fromApiError));
        const outcome = frame?.result as EvaluateOutcome | undefined;
        if (outcome === undefined) return yield* executionFailure("The page did not answer.");
        if (outcome.moved === true) return yield* movedFailure;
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
