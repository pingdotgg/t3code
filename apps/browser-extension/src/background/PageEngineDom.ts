import {
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
} from "@t3tools/contracts/previewAutomation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Base64 from "effect/encoding/Base64";

import { pageAgent, type PageCommand, type PageResult } from "./pageAgent.ts";
import {
  DIAGNOSTIC_LIMIT,
  DIAGNOSTIC_TEXT_LIMIT,
  DIAGNOSTIC_URL_LIMIT,
  executionFailure,
  fromApiError,
  fromPageResult,
  jpegSize,
  LIVE_JPEG_QUALITY,
  LIVE_MAX_WIDTH,
  type LivePicture,
  movedFailure,
  NO_DIAGNOSTICS,
  OPAQUE_ORIGIN,
  type PageDiagnostics,
  PageEngine,
  type PageTarget,
  SCRIPTED_OPERATIONS,
  toScreenshot,
} from "./PageEngine.ts";
import { pageShim, type ShimCommand } from "./pageShim.ts";
import { call, type WebExtensionApi } from "./WebExtension.ts";

interface EvaluateOutcome {
  readonly ok: boolean;
  readonly value?: unknown;
  readonly error?: string;
  readonly moved?: boolean;
}

/**
 * Runs in the page's own world, where the page's content security policy decides whether a
 * string may run as script. Self-contained, as `pageAgent` is. The value is the script's
 * completion value, as the debugger protocol's is; only a script that does not parse as one,
 * such as one with a top-level `await` or `return`, runs as the body of an async function.
 */
export async function evaluateInPage(
  expression: string,
  origin: string,
  awaitPromise: boolean,
): Promise<EvaluateOutcome> {
  if (location.origin !== origin) return { ok: false, moved: true };
  const RAN = "__t3AgentEvalRan";
  const host = globalThis as unknown as Record<string, unknown>;
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const blockedByPolicy = (error: unknown) =>
    error instanceof EvalError ||
    /unsafe-eval|content security policy|blocked by csp/i.test(message(error));
  // The marker comes first, and a directive counts only at the very start.
  const strict =
    /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/|"[^"\\\n]*"[^\S\n]*[;\n]|'[^'\\\n]*'[^\S\n]*[;\n])*(["'])use strict\1\s*(?:;|\n|$)/.test(
      expression,
    );
  try {
    let value: unknown;
    try {
      host[RAN] = false;
      // Indirect, so it runs as a script of the page's own; the first statement marks that
      // it ran, which tells a syntax error from one the script threw.
      // oxlint-disable-next-line no-eval -- evaluate exists to run the agent's script
      value = (0, eval)(
        `${strict ? '"use strict";' : ""}void (globalThis[${JSON.stringify(RAN)}] = true);${expression}`,
      );
    } catch (error) {
      if (!(error instanceof SyntaxError) || host[RAN] === true) throw error;
      const AsyncFunction = (async () => undefined).constructor as new (
        body: string,
      ) => () => Promise<unknown>;
      let run: () => Promise<unknown>;
      try {
        run = new AsyncFunction(`return (${expression}\n);`);
      } catch {
        try {
          run = new AsyncFunction(expression);
        } catch {
          throw error;
        }
      }
      const running = run();
      if (awaitPromise) value = await running;
      else {
        // One that ended without waiting still answers; nobody hears of how any other ends.
        running.catch(() => undefined);
        value = await Promise.race([running, Promise.resolve({})]);
      }
    } finally {
      delete host[RAN];
    }
    if (awaitPromise) value = await value;
    // As the debugger protocol returns a value: as JSON, so nothing the page holds goes along.
    const json = value === undefined ? undefined : JSON.stringify(value);
    return { ok: true, value: json === undefined ? null : (JSON.parse(json) as unknown) };
  } catch (error) {
    if (blockedByPolicy(error)) {
      return {
        ok: false,
        error:
          "This page's content security policy does not let a script run from text here, so it cannot be evaluated in this browser.",
      };
    }
    return { ok: false, error: message(error) };
  }
}

const originOf = (url: string | undefined) => {
  if (url === undefined) return undefined;
  if (url === "" || !URL.canParse(url)) return OPAQUE_ORIGIN;
  return new URL(url).origin;
};

// Each picture is a capture the worker asks for, so they are taken slowly.
const CAPTURE_INTERVAL_MS = 500;

/** The capture as a picture no wider than a viewer needs. */
const toLivePicture = (dataUrl: string) =>
  Effect.tryPromise({
    try: async (): Promise<LivePicture | undefined> => {
      const jpeg = Result.getOrUndefined(Base64.decode(dataUrl.slice(dataUrl.indexOf(",") + 1)));
      const size = jpeg === undefined ? undefined : jpegSize(jpeg);
      if (jpeg === undefined || size === undefined) return undefined;
      if (size.width <= LIVE_MAX_WIDTH) return { ...size, jpeg };
      const width = LIVE_MAX_WIDTH;
      const height = Math.max(1, Math.round((size.height * width) / size.width));
      const bitmap = await createImageBitmap(
        new Blob([new Uint8Array(jpeg)], { type: "image/jpeg" }),
      );
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const scaled = await canvas.convertToBlob({
        type: "image/jpeg",
        quality: LIVE_JPEG_QUALITY / 100,
      });
      return { width, height, jpeg: new Uint8Array(await scaled.arrayBuffer()) };
    },
    catch: (cause) => executionFailure(`The capture could not be read: ${String(cause)}`),
  });

// What the page's world hands back is the page's to shape, so it is read as untrusted.
const decodeDiagnostics = Schema.decodeUnknownOption(
  Schema.Struct({
    consoleEntries: Schema.Array(PreviewAutomationConsoleEntry),
    networkEntries: Schema.Array(PreviewAutomationNetworkEntry),
  }),
);
const decodeDialog = Schema.decodeUnknownOption(
  Schema.Struct({
    dialog: Schema.Struct({
      type: Schema.String,
      message: Schema.String,
      defaultValue: Schema.String,
      answered: Schema.Struct({
        accept: Schema.Boolean,
        promptText: Schema.optionalKey(Schema.String),
      }),
    }),
  }),
);

const capped = (diagnostics: PageDiagnostics): PageDiagnostics => ({
  consoleEntries: diagnostics.consoleEntries.slice(-DIAGNOSTIC_LIMIT).map((entry) => ({
    ...entry,
    text: entry.text.slice(0, DIAGNOSTIC_TEXT_LIMIT),
  })),
  networkEntries: diagnostics.networkEntries.slice(-DIAGNOSTIC_LIMIT).map((entry) => ({
    ...entry,
    url: entry.url.slice(0, DIAGNOSTIC_URL_LIMIT),
  })),
});

// A page stuck on a native dialog the shim missed, as one shown while it loaded, answers no
// script; nothing that only reads waits on it for long.
const SHIM_TIMEOUT = "1 second";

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

  /** Runs the shim in the tab's top document, or with `allFrames` in each of its frames. */
  const shim = (tabId: number, command: ShimCommand, allFrames = false) =>
    call("scripting.executeScript", () =>
      api.scripting.executeScript({
        target: { tabId, ...(allFrames ? { allFrames } : {}) },
        world: "MAIN",
        func: pageShim as (...args: Array<never>) => unknown,
        args: [command],
      }),
    ).pipe(
      Effect.map(([frame]) => frame?.result),
      Effect.timeoutOption(SHIM_TIMEOUT),
      Effect.map(Option.getOrUndefined),
    );

  /**
   * A data URL of what the tab's window shows, or undefined unless that was this tab throughout:
   * the capture names a window, so any switch or move under it may have caught another tab.
   */
  const captureShown = Effect.fnUntraced(function* (
    tabId: number,
    options: { format: "png" } | { format: "jpeg"; quality: number },
  ) {
    const captureVisible = api.tabs.captureVisibleTab?.bind(api.tabs);
    if (captureVisible === undefined) {
      return yield* executionFailure("This browser cannot capture a tab.");
    }
    const showing = call("tabs.get", () => api.tabs.get(tabId)).pipe(Effect.mapError(fromApiError));
    let changed = false;
    const onChange = () => {
      changed = true;
    };
    const { onActivated, onAttached, onDetached } = api.tabs;
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        onActivated.addListener(onChange);
        onAttached?.addListener(onChange);
        onDetached?.addListener(onChange);
      }),
      () =>
        Effect.sync(() => {
          onActivated.removeListener(onChange);
          onAttached?.removeListener(onChange);
          onDetached?.removeListener(onChange);
        }),
    );
    const before = yield* showing;
    if (!before.active) return undefined;
    const dataUrl = yield* call("tabs.captureVisibleTab", () =>
      captureVisible(before.windowId, options),
    ).pipe(Effect.mapError(fromApiError));
    const after = yield* showing;
    return changed || !after.active || after.windowId !== before.windowId ? undefined : dataUrl;
  }, Effect.scoped);

  /**
   * A PNG data URL of the tab. Without `captureTab` (Safari) the capture is of whatever its
   * window shows, so it counts only when the tab was the one showing all along: any tab that
   * was switched to, or moved between windows, meanwhile may be what it shows.
   */
  const captureOne = Effect.fnUntraced(function* (tabId: number) {
    const captureTab = api.tabs.captureTab?.bind(api.tabs);
    if (captureTab !== undefined) {
      return yield* call("tabs.captureTab", () => captureTab(tabId, { format: "png" })).pipe(
        Effect.mapError(fromApiError),
      );
    }
    const dataUrl = yield* captureShown(tabId, { format: "png" });
    if (dataUrl === undefined) {
      return yield* executionFailure(
        "This browser captures only the tab its window shows. Ask the user to switch to the agent's tab, then retry.",
      );
    }
    return dataUrl;
  });

  // Each frame gets its own, so no frame of an agent tab blocks on a dialog either.
  const install = (tabId: number, native: boolean) =>
    Effect.suspend(() =>
      shim(tabId, { kind: "install", native, sinceMs: givenBackAtMs.get(tabId) ?? 0 }, true).pipe(
        Effect.ignore,
      ),
    );
  /** Tabs the user has, and when they gave back those they had. */
  const withUser = new Set<number>();
  const givenBackAtMs = new Map<number, number>();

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
        // The tab can go to another site and be back by the second look at its address.
        let navigated = false;
        const onUpdated = (tabId: number, change: { status?: string; url?: string }) => {
          if (tabId !== page.tabId) return;
          if (change.status === "loading" || change.url !== undefined) navigated = true;
        };
        yield* Effect.acquireRelease(
          Effect.sync(() => api.tabs.onUpdated.addListener(onUpdated)),
          () => Effect.sync(() => api.tabs.onUpdated.removeListener(onUpdated)),
        );
        const before = yield* address(page);
        const dataUrl = yield* captureOne(page.tabId);
        // The tab is the agent's own, so only the site can have changed under the capture.
        const after = yield* address(page);
        if (navigated || before === undefined || after !== before) return yield* movedFailure;
        return yield* toScreenshot(dataUrl.slice(dataUrl.indexOf(",") + 1), size);
      }, Effect.scoped),
      evaluate: Effect.fnUntraced(function* (page, expression, awaitPromise) {
        const [frame] = yield* call("scripting.executeScript", () =>
          api.scripting.executeScript({
            target: { tabId: page.tabId },
            world: "MAIN",
            func: evaluateInPage as (...args: Array<never>) => unknown,
            args: [expression, page.origin, awaitPromise],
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
      resize: Effect.fnUntraced(function* () {
        return yield* unsupported("emulate a viewport size");
      }),
      dialog: Effect.fnUntraced(function* (tabId) {
        const read = yield* shim(tabId, { kind: "dialog" }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        return Option.map(decodeDialog(read), ({ dialog }) => dialog);
      }),
      // The page went on when the dialog showed; the answer is the one its next dialog gets.
      answerDialog: Effect.fnUntraced(function* (tabId, accept, promptText) {
        const answered = yield* shim(tabId, {
          kind: "answer",
          accept,
          ...(promptText === undefined ? {} : { promptText }),
        }).pipe(Effect.mapError(fromApiError));
        if ((answered as { readonly installed?: boolean } | undefined)?.installed !== true) {
          return yield* executionFailure(
            "This page's dialogs cannot be answered from here. Reload the page and try again.",
          );
        }
      }),
      // A page's own dialogs are answered as they open, so nothing waits for one.
      untilDialog: Effect.fnUntraced(function* (_tabId, effect) {
        yield* effect;
      }),
      adopt: Effect.fnUntraced(function* (tabId) {
        yield* install(tabId, false);
      }),
      prepare: Effect.fnUntraced(function* (tabId, userHas) {
        if (userHas) withUser.add(tabId);
        else if (withUser.delete(tabId)) givenBackAtMs.set(tabId, yield* Clock.currentTimeMillis);
        yield* install(tabId, userHas);
      }),
      diagnostics: Effect.fnUntraced(function* (page) {
        const read = yield* shim(page.tabId, { kind: "diagnostics", origin: page.origin }).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        return Option.match(decodeDiagnostics(read), {
          onNone: () => NO_DIAGNOSTICS,
          onSome: capped,
        });
      }),
      watch: Effect.fnUntraced(function* (tabId) {
        if (api.tabs.captureVisibleTab === undefined) {
          return yield* executionFailure("This browser cannot capture what a window shows.");
        }
        // A page that has not changed captures to the same bytes, and is not read again.
        let last: { readonly dataUrl: string; readonly picture: LivePicture } | undefined;
        return {
          intervalMs: CAPTURE_INTERVAL_MS,
          next: Effect.gen(function* () {
            const dataUrl = yield* captureShown(tabId, {
              format: "jpeg",
              quality: LIVE_JPEG_QUALITY,
            });
            if (dataUrl === undefined) return "hidden" as const;
            if (last?.dataUrl === dataUrl) return last.picture;
            const picture = yield* toLivePicture(dataUrl);
            if (picture === undefined) {
              return yield* executionFailure("The browser returned no picture of the tab.");
            }
            last = { dataUrl, picture };
            return picture;
          }),
        };
      }),
      // The tab stays open as the user's own, and their page is theirs again.
      release: Effect.fnUntraced(function* (tabId) {
        withUser.delete(tabId);
        givenBackAtMs.delete(tabId);
        yield* shim(tabId, { kind: "remove" }, true).pipe(Effect.ignore);
      }),
    }),
  );
};
