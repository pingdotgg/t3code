import type { PreviewViewportSetting } from "@t3tools/contracts/preview";
import type {
  PreviewAutomationColorScheme,
  PreviewAutomationConsoleEntry,
  PreviewAutomationNetworkEntry,
  PreviewAutomationOperation,
} from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Base64 from "effect/encoding/Base64";

import type { PageCommand, PageResult } from "./pageAgent.ts";
import type { WebExtensionError } from "./WebExtension.ts";

/** A refused or failed request, as the environment's preview broker reads it off the wire. */
export class AutomationFailure extends Schema.TaggedError<AutomationFailure>()(
  "AutomationFailure",
  {
    tag: Schema.Literals([
      "PreviewAutomationExecutionError",
      "PreviewAutomationTabNotFoundError",
      "PreviewAutomationTimeoutError",
      "PreviewAutomationControlInterruptedError",
      "PreviewAutomationInvalidSelectorError",
      "PreviewAutomationTargetNotEditableError",
      "PreviewAutomationResultTooLargeError",
      "PreviewAutomationUnavailableError",
    ]),
    message: Schema.String,
    detail: Schema.optional(Schema.Unknown),
    /** What failed beneath it. It stays in the browser. */
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const executionFailure = (message: string) =>
  new AutomationFailure({ tag: "PreviewAutomationExecutionError", message });

export const fromApiError = (error: WebExtensionError) =>
  new AutomationFailure({
    tag: "PreviewAutomationExecutionError",
    message: error.message,
    cause: error,
  });

export type PageSuccess = Extract<PageResult, { readonly ok: true }>;

/** The page's answer as the request's outcome. */
export const fromPageResult = (
  result: PageResult | null | undefined,
): Effect.Effect<PageSuccess, AutomationFailure> => {
  // A script that threw in the page comes back as nothing.
  if (result == null) return Effect.fail(executionFailure("The page did not answer."));
  if (result.ok) return Effect.succeed(result);
  const { failure, message } = result;
  if (failure === "not-editable") {
    return Effect.fail(
      new AutomationFailure({ tag: "PreviewAutomationTargetNotEditableError", message }),
    );
  }
  if (failure === "moved") return Effect.fail(movedFailure);
  if (failure === "no-option") return Effect.fail(executionFailure(message));
  if (failure === "not-found" || failure === "covered") {
    return Effect.fail(
      new AutomationFailure({
        tag: "PreviewAutomationExecutionError",
        message,
        detail: failure === "covered" ? { covered: true } : { notFound: true },
      }),
    );
  }
  return Effect.fail(
    new AutomationFailure({
      tag: "PreviewAutomationInvalidSelectorError",
      message,
      ...(failure === "stale-ref" ? { detail: { staleRef: true } } : {}),
    }),
  );
};

/**
 * A tab and the site its thread was admitted to. The check that admits a request reads the
 * tab's address, and the page can leave before the request runs, so each command carries the
 * origin and the document it lands in refuses it when its own differs.
 */
export interface PageTarget {
  readonly tabId: number;
  /** As `location.origin` reads it: `"null"` for a blank tab. */
  readonly origin: string;
}

/** `location.origin` of a page whose address has no origin of its own. */
export const OPAQUE_ORIGIN = "null";

/** The document a command reached is not of the site its request was admitted for. */
export const movedFailure = new AutomationFailure({
  tag: "PreviewAutomationExecutionError",
  message: "The tab went to another site before this ran. Take a snapshot and try again.",
  detail: { moved: true },
});

export const isMoved = (failure: AutomationFailure) => failure === movedFailure;

export interface PointerInput {
  readonly action: "click" | "hover";
  readonly x: number;
  readonly y: number;
  readonly button: "left" | "right" | "middle";
  readonly clickCount: number;
}

export interface PageDialog {
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
  /** Set where the page could not be held on the dialog: what it got, and went on with. */
  readonly answered?: { readonly accept: boolean; readonly promptText?: string };
}

/** What a page logged and loaded, as the built-in browser reports it in a snapshot. */
export interface PageDiagnostics {
  readonly consoleEntries: ReadonlyArray<PreviewAutomationConsoleEntry>;
  readonly networkEntries: ReadonlyArray<PreviewAutomationNetworkEntry>;
}

export const NO_DIAGNOSTICS: PageDiagnostics = { consoleEntries: [], networkEntries: [] };

/** The built-in browser's caps, so a snapshot from either reads the same. */
export const DIAGNOSTIC_LIMIT = 200;
export const DIAGNOSTIC_TEXT_LIMIT = 2_000;
export const DIAGNOSTIC_URL_LIMIT = 2_048;

export const pushBounded = <A>(buffer: Array<A>, entry: A) => {
  buffer.push(entry);
  if (buffer.length > DIAGNOSTIC_LIMIT) buffer.splice(0, buffer.length - DIAGNOSTIC_LIMIT);
};

/** A `data:` URL carries its whole content; only its media type is kept. */
export const withoutDataPayload = (url: string) => {
  const parsed = /^\s*data:([^,;]*)/i.exec(url);
  if (parsed === null) return url.slice(0, DIAGNOSTIC_URL_LIMIT);
  const type = (parsed[1] ?? "").trim();
  return `data:${/^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : ""},\u2026`;
};

/** A PNG states its size in its header: width at byte 16, height at byte 20. */
const pngSize = (base64: string) =>
  Result.match(Base64.decode(base64.slice(0, 32)), {
    onFailure: () => undefined,
    onSuccess: (bytes) => {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return bytes.byteLength < 24
        ? undefined
        : { width: view.getUint32(16), height: view.getUint32(20) };
    },
  });

const redraw = (data: string, width: number, height: number) =>
  Effect.tryPromise({
    try: async () => {
      const bytes = new Uint8Array(Result.getOrThrow(Base64.decode(data)));
      const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
      const canvas = new OffscreenCanvas(width, height);
      canvas.getContext("2d")?.drawImage(bitmap, 0, 0, width, height);
      bitmap.close();
      const redrawn = await canvas.convertToBlob({ type: "image/png" });
      return Base64.encode(new Uint8Array(await redrawn.arrayBuffer()));
    },
    catch: (cause) => executionFailure(`The capture could not be resized: ${String(cause)}`),
  });

/**
 * A browser's capture of `page` as the screenshot an agent gets. A dense display captures
 * several pixels per CSS pixel, and the image is redrawn at one.
 */
export const toScreenshot = Effect.fnUntraced(function* (png: string, page: PageSuccess) {
  const size = pngSize(png);
  if (size === undefined) return yield* executionFailure("The browser returned no screenshot.");
  if (size.width === page.width) return { mimeType: "image/png" as const, data: png, ...size };
  const { width, height } = page;
  return { mimeType: "image/png" as const, data: yield* redraw(png, width, height), width, height };
});

/**
 * The tab as the user sees it, at one image pixel per CSS pixel whatever the display's
 * density: an agent clicks at the point it reads off the image.
 */
export interface Screenshot {
  readonly mimeType: "image/png";
  readonly data: string;
  readonly width: number;
  readonly height: number;
}

/** One picture of a tab for whoever watches it, no wider than `LIVE_MAX_WIDTH`. */
export interface LivePicture {
  readonly width: number;
  readonly height: number;
  readonly jpeg: Uint8Array;
}

export const LIVE_MAX_WIDTH = 1280;
export const LIVE_JPEG_QUALITY = 60;

/** A tab being watched. Nothing is captured between two `next`s. */
export interface LiveCapture {
  /** The shortest wait between two pictures. */
  readonly intervalMs: number;
  /**
   * The tab as it looks now, or `hidden` when its window shows another tab. Where the browser
   * says when a page changes, this waits for the change.
   */
  readonly next: Effect.Effect<LivePicture | "hidden", AutomationFailure>;
}

/** A JPEG states its size in its frame header, the first `SOF` segment. */
export const jpegSize = (bytes: Uint8Array) => {
  for (let at = 2; at + 9 < bytes.length;) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1] ?? 0;
    const isFrameHeader =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrameHeader) {
      return {
        height: ((bytes[at + 5] ?? 0) << 8) | (bytes[at + 6] ?? 0),
        width: ((bytes[at + 7] ?? 0) << 8) | (bytes[at + 8] ?? 0),
      };
    }
    at += 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
  }
  return undefined;
};

/**
 * What differs between browsers when driving a page. Chromium sends real input over the
 * debugger protocol; Firefox and Safari have no such protocol, so the page is scripted.
 * Tabs are named by the browser's own tab id.
 */
export class PageEngine extends Context.Service<
  PageEngine,
  {
    readonly operations: ReadonlyArray<PreviewAutomationOperation>;
    readonly run: (
      page: PageTarget,
      command: PageCommand,
    ) => Effect.Effect<PageSuccess, AutomationFailure>;
    readonly pointer: (
      page: PageTarget,
      input: PointerInput,
    ) => Effect.Effect<void, AutomationFailure>;
    readonly insertText: (page: PageTarget, text: string) => Effect.Effect<void, AutomationFailure>;
    readonly press: (
      page: PageTarget,
      key: string,
      modifiers: ReadonlyArray<string>,
    ) => Effect.Effect<void, AutomationFailure>;
    /** Fails rather than return pixels that may not be the tab's own. */
    readonly screenshot: (
      page: PageTarget,
      size: PageSuccess,
    ) => Effect.Effect<Screenshot, AutomationFailure>;
    readonly evaluate: (
      page: PageTarget,
      expression: string,
      awaitPromise: boolean,
    ) => Effect.Effect<unknown, AutomationFailure>;
    readonly setColorScheme: (
      tabId: number,
      colorScheme: PreviewAutomationColorScheme,
    ) => Effect.Effect<void, AutomationFailure>;
    /** The `alert`, `confirm` or `prompt` the page is blocked on, or last showed unanswered. */
    readonly dialog: (tabId: number) => Effect.Effect<Option.Option<PageDialog>>;
    readonly answerDialog: (
      tabId: number,
      accept: boolean,
      promptText: string | undefined,
    ) => Effect.Effect<void, AutomationFailure>;
    /**
     * Runs `effect`, and ends the wait for it once the page shows a dialog: what it waits for
     * would not come before the dialog is answered.
     */
    readonly untilDialog: (
      tabId: number,
      effect: Effect.Effect<void, AutomationFailure>,
    ) => Effect.Effect<void, AutomationFailure>;
    /** Emulates a viewport size in the page, never the window's; `fill` clears it. */
    readonly resize: (
      tabId: number,
      setting: PreviewViewportSetting,
    ) => Effect.Effect<void, AutomationFailure>;
    /** An agent starts driving the tab, or is about to load a page in it. */
    readonly adopt: (tabId: number) => Effect.Effect<void>;
    /**
     * Readies the document an agent tab holds: on each load, when the worker wakes, and when
     * the tab passes between the agent and the user, who then has the page as it would be.
     */
    readonly prepare: (tabId: number, userHas: boolean) => Effect.Effect<void>;
    /** What the tab's pages logged and loaded, while the extension could see it. */
    readonly diagnostics: (page: PageTarget) => Effect.Effect<PageDiagnostics>;
    /** Starts watching a tab for a viewer, until the scope closes. */
    readonly watch: (tabId: number) => Effect.Effect<LiveCapture, AutomationFailure, Scope.Scope>;
    /** Lets go of a tab that closed. */
    readonly release: (tabId: number) => Effect.Effect<void>;
  }
>()("@t3tools/browser-extension/background/PageEngine") {}

/** What every browser can do. The debugger protocol adds colour scheme and viewport emulation. */
export const SCRIPTED_OPERATIONS = [
  "status",
  "open",
  "navigate",
  "snapshot",
  "click",
  "hover",
  "type",
  "press",
  "scroll",
  "select",
  "evaluate",
  "waitFor",
  "close",
  "handoff",
  "dialog",
] as const satisfies ReadonlyArray<PreviewAutomationOperation>;
