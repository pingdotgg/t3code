import * as React from "react";
import * as Schema from "effect/Schema";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import {
  getActiveAppWindow,
  getRegisteredChildWindows,
  registerChildWindow,
} from "../lib/ownerWindow";
import { useStableCallback } from "./useStableCallback";

export function registerClipboardWindow(child: Window): () => void {
  return registerChildWindow(child);
}

function focusedChildWindow(): Window | undefined {
  for (const child of getRegisteredChildWindows()) {
    if (typeof child.document?.hasFocus === "function" && child.document.hasFocus()) return child;
  }
  if (
    typeof window === "undefined" ||
    (typeof document !== "undefined" &&
      typeof document.hasFocus === "function" &&
      document.hasFocus())
  ) {
    return undefined;
  }
  const active = getActiveAppWindow();
  return active !== window ? active : undefined;
}

/** The navigator of the window the user is in: the main one or a registered pop-out. */
export function clipboardNavigator(): Navigator {
  return focusedChildWindow()?.navigator ?? navigator;
}

/** `msg()` sentences, resolved when the error is shown, so users read whole ones. */
export interface ClipboardTarget {
  /** An English noun for logs. */
  readonly target: string;
  /** Shown when the clipboard API is missing. */
  readonly unavailableMessage: string;
  /** Shown when the browser rejects the copy or read. */
  readonly failureMessage: string;
}

/** Copying something the user named, such as a file: its name goes into the sentences as is. */
export function namedClipboardTarget(name: string): ClipboardTarget {
  return {
    target: name,
    unavailableMessage: msg("Clipboard API is unavailable while copying {target}.", {
      target: name,
    }),
    failureMessage: msg("Failed to copy {target} to the clipboard.", { target: name }),
  };
}

const DEFAULT_CLIPBOARD_TARGET = "text";

function clipboardTargetFields(
  target: ClipboardTarget | undefined,
  failure: "unavailable" | "failure",
) {
  if (target === undefined) return { target: DEFAULT_CLIPBOARD_TARGET };
  return {
    target: target.target,
    displayMessage: failure === "unavailable" ? target.unavailableMessage : target.failureMessage,
  };
}

export class ClipboardApiUnavailableError extends Schema.TaggedError<ClipboardApiUnavailableError>()(
  "ClipboardApiUnavailableError",
  {
    target: Schema.String,
    displayMessage: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.displayMessage !== undefined) return m(this.displayMessage);
    return m(msg("Clipboard API is unavailable while copying text."));
  }
}

export class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()(
  "ClipboardWriteError",
  {
    target: Schema.String,
    displayMessage: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.displayMessage !== undefined) return m(this.displayMessage);
    return m(msg("Failed to copy text to the clipboard."));
  }
}

export class ClipboardReadUnavailableError extends Schema.TaggedError<ClipboardReadUnavailableError>()(
  "ClipboardReadUnavailableError",
  {
    target: Schema.String,
    displayMessage: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    if (this.displayMessage !== undefined) return m(this.displayMessage);
    return m(msg("Clipboard API is unavailable while reading text."));
  }
}

export class ClipboardReadError extends Schema.TaggedError<ClipboardReadError>()(
  "ClipboardReadError",
  {
    target: Schema.String,
    displayMessage: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    if (this.displayMessage !== undefined) return m(this.displayMessage);
    return m(msg("Failed to read text from the clipboard."));
  }
}

function writeTextWithExecCommand(
  value: string,
  extraFlavors?: Readonly<Record<string, string>>,
  requireHtml = false,
): boolean {
  if (typeof document === "undefined") return false;
  const doc = focusedChildWindow()?.document ?? document;
  if (typeof doc.execCommand !== "function") return false;

  const textarea = doc.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "");
  textarea.setAttribute("aria-hidden", "true");
  textarea.style.position = "fixed";
  textarea.style.top = "0";
  textarea.style.left = "0";
  textarea.style.opacity = "0";
  textarea.style.fontSize = "16px";

  const previouslyFocused = doc.activeElement;
  let copiedHtml = false;
  const copy = (event: ClipboardEvent) => {
    if (!extraFlavors || !event.clipboardData) return;
    event.clipboardData.setData("text/plain", value);
    for (const [type, data] of Object.entries(extraFlavors))
      event.clipboardData.setData(type, data);
    event.preventDefault();
    copiedHtml = Boolean(extraFlavors["text/html"]);
  };
  doc.body.appendChild(textarea);
  textarea.addEventListener("copy", copy);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    return doc.execCommand("copy") && (!requireHtml || copiedHtml);
  } catch {
    return false;
  } finally {
    textarea.removeEventListener("copy", copy);
    textarea.remove();
    const restoreFocus = (previouslyFocused as { focus?: unknown } | null)?.focus;
    if (typeof restoreFocus === "function") {
      restoreFocus.call(previouslyFocused);
    }
  }
}

export async function writeTextToClipboard(
  value: string,
  target?: ClipboardTarget,
  extraFlavors?: Readonly<Record<string, string>>,
  options?: { requireHtml?: boolean },
) {
  if (typeof window === "undefined") {
    throw new ClipboardApiUnavailableError(clipboardTargetFields(target, "unavailable"));
  }

  if (!value) return false;
  if (extraFlavors) {
    extraFlavors = Object.fromEntries(
      Object.entries(extraFlavors).filter(([type]) => type !== "text/plain"),
    );
  }
  const contextFragment = extraFlavors?.[COMPOSER_CONTEXT_CLIPBOARD_MIME];
  if (contextFragment)
    extraFlavors = {
      ...extraFlavors,
      "text/html": encodeComposerContextClipboardHtml(
        value,
        contextFragment,
        extraFlavors?.["text/html"],
      ),
    };

  const clipboard = typeof navigator === "undefined" ? undefined : clipboardNavigator().clipboard;
  if (!clipboard?.writeText) {
    if (writeTextWithExecCommand(value, extraFlavors, options?.requireHtml)) return true;
    throw new ClipboardApiUnavailableError(clipboardTargetFields(target, "unavailable"));
  }

  try {
    if (extraFlavors && typeof ClipboardItem !== "undefined" && clipboard.write) {
      try {
        await clipboard.write([
          new ClipboardItem({
            "text/plain": new Blob([value], { type: "text/plain" }),
            ...Object.fromEntries(
              Object.entries(extraFlavors).map(([type, data]) => [
                type,
                new Blob([data], { type }),
              ]),
            ),
          }),
        ]);
        return true;
      } catch {
        // Safari/native bridges may accept HTML but reject Chromium's custom web flavor.
        const html = extraFlavors["text/html"];
        if (html) {
          try {
            await clipboard.write([
              new ClipboardItem({
                "text/plain": new Blob([value], { type: "text/plain" }),
                "text/html": new Blob([html], { type: "text/html" }),
              }),
            ]);
            return true;
          } catch {}
        }
      }
    }
    if (options?.requireHtml) {
      if (writeTextWithExecCommand(value, extraFlavors, true)) return true;
      throw new Error("HTML clipboard writing is unavailable or was rejected");
    }
    await clipboard.writeText(value);
    return true;
  } catch (cause) {
    if (!options?.requireHtml && writeTextWithExecCommand(value, extraFlavors)) {
      return true;
    }
    throw new ClipboardWriteError({ ...clipboardTargetFields(target, "failure"), cause });
  }
}

/** Takes a factory so the write starts inside the click while the PNG is still being made. */
export async function writePngToClipboard(
  png: () => Promise<Blob>,
  target?: ClipboardTarget,
): Promise<boolean> {
  const clipboard = typeof navigator === "undefined" ? undefined : clipboardNavigator().clipboard;
  if (!clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new ClipboardApiUnavailableError(clipboardTargetFields(target, "unavailable"));
  }
  try {
    const image = png();
    // The clipboard can refuse before it reads the image; its rejection then reports the copy.
    void image.catch(() => undefined);
    // Safari rejects a clipboard write that starts after an await, so hand it the promise.
    await clipboard.write([new ClipboardItem({ "image/png": image })]);
    return true;
  } catch (cause) {
    throw new ClipboardWriteError({ ...clipboardTargetFields(target, "failure"), cause });
  }
}

export async function readTextFromClipboard(target?: ClipboardTarget): Promise<string> {
  const clipboard =
    typeof window === "undefined" || typeof navigator === "undefined"
      ? undefined
      : clipboardNavigator().clipboard;
  if (!clipboard?.readText) {
    throw new ClipboardReadUnavailableError(clipboardTargetFields(target, "unavailable"));
  }

  try {
    return await clipboard.readText();
  } catch (cause) {
    throw new ClipboardReadError({ ...clipboardTargetFields(target, "failure"), cause });
  }
}

export function useCopyToClipboard<TContext = void>({
  timeout = 2000,
  target,
  onCopy,
  onError,
  extraFlavors,
}: {
  timeout?: number;
  target?: ClipboardTarget;
  onCopy?: (ctx: TContext) => void;
  onError?: (error: Error, ctx: TContext) => void;
  extraFlavors?: Readonly<Record<string, string>>;
} = {}): {
  copyToClipboard: (
    value: string,
    ctx: TContext,
    flavors?: Readonly<Record<string, string>>,
    options?: { requireHtml?: boolean },
  ) => void;
  copyPngToClipboard: (png: () => Promise<Blob>, ctx: TContext) => void;
  isCopied: boolean;
} {
  const [isCopied, setIsCopied] = React.useState(false);
  const timeoutIdRef = React.useRef<NodeJS.Timeout | null>(null);
  const settleCopy = (write: Promise<boolean>, ctx: TContext): void => {
    void write.then(
      (didCopy) => {
        if (!didCopy) return;
        if (timeoutIdRef.current) {
          clearTimeout(timeoutIdRef.current);
        }
        setIsCopied(true);

        onCopy?.(ctx);

        if (timeout !== 0) {
          timeoutIdRef.current = setTimeout(() => {
            setIsCopied(false);
            timeoutIdRef.current = null;
          }, timeout);
        }
      },
      (error) => {
        console.error(error);
        onError?.(error, ctx);
      },
    );
  };
  const copyToClipboard = useStableCallback(
    (
      value: string,
      ctx: TContext,
      flavors: Readonly<Record<string, string>> | undefined = extraFlavors,
      options?: { requireHtml?: boolean },
    ): void => {
      settleCopy(writeTextToClipboard(value, target, flavors, options), ctx);
    },
  );
  const copyPngToClipboard = useStableCallback((png: () => Promise<Blob>, ctx: TContext): void => {
    settleCopy(writePngToClipboard(png, target), ctx);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the copied-state reset timer on unmount
  React.useEffect(() => {
    return (): void => {
      if (timeoutIdRef.current) {
        clearTimeout(timeoutIdRef.current);
      }
    };
  }, []);

  return { copyToClipboard, copyPngToClipboard, isCopied };
}
