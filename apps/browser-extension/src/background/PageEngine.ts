import type {
  PreviewAutomationColorScheme,
  PreviewAutomationOperation,
} from "@t3tools/contracts/previewAutomation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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
  },
) {}

export const executionFailure = (message: string) =>
  new AutomationFailure({ tag: "PreviewAutomationExecutionError", message });

export const fromApiError = (error: WebExtensionError) =>
  executionFailure(`${error.api} failed: ${error.message}`);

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
}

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
    /** The `alert`, `confirm` or `prompt` the page is blocked on. */
    readonly dialog: (tabId: number) => Effect.Effect<Option.Option<PageDialog>>;
    readonly answerDialog: (
      tabId: number,
      accept: boolean,
      promptText: string | undefined,
    ) => Effect.Effect<void, AutomationFailure>;
    /** Lets go of a tab that closed. */
    readonly release: (tabId: number) => Effect.Effect<void>;
  }
>()("@t3tools/browser-extension/background/PageEngine") {}

/** What every browser can do. The debugger protocol adds colour scheme emulation and dialogs. */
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
] as const satisfies ReadonlyArray<PreviewAutomationOperation>;
