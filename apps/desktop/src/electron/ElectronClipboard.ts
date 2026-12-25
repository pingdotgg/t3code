import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import { isWaylandSession } from "../snapShot/snapShot.ts";

export class ClipboardWriteError extends Schema.TaggedError<ClipboardWriteError>()(
  "ClipboardWriteError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not write to the clipboard.";
  }
}

export type ClipboardFormats = ConstructorParameters<typeof Electron.ClipboardItem>[0];

const OWN_COPY_FORMAT = 'electron application/osclipboard;format="application/x-t3code-copy"';

export const windowFocused = Effect.callback<void>((resume) => {
  if (Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onFocus = () => resume(Effect.void);
  Electron.app.once("browser-window-focus", onFocus);
  return Effect.sync(() => Electron.app.removeListener("browser-window-focus", onFocus));
});

const windowBlurred = Effect.callback<void>((resume) => {
  if (!Electron.BrowserWindow.getFocusedWindow()) return resume(Effect.void);
  const onBlur = () => resume(Effect.void);
  Electron.app.once("browser-window-blur", onBlur);
  return Effect.sync(() => Electron.app.removeListener("browser-window-blur", onBlur));
});

const write = (formats: ClipboardFormats) =>
  Effect.tryPromise({
    try: () => Electron.clipboard.write([new Electron.ClipboardItem(formats)]),
    catch: (cause) => new ClipboardWriteError({ cause }),
  });

// The clipboard is shared, so a write that waits for focus must not replace a newer one.
let latestWrite = 0;

/**
 * Wayland compositors silently drop a clipboard write from an app without the keyboard focus, and
 * wlroots ones also drop it from XWayland. Chromium still believes it owns the clipboard, so T3 Code
 * then pastes the dropped copy over anything copied later in another app.
 */
export const writeClipboard = Effect.fn("ElectronClipboard.write")(function* (
  formats: ClipboardFormats,
) {
  const current = ++latestWrite;
  if (!isWaylandSession(yield* HostProcess.Platform, yield* HostProcess.Environment)) {
    return yield* write(formats);
  }
  yield* windowFocused;
  if (current !== latestWrite) return;
  const ownCopy = { ...formats, [OWN_COPY_FORMAT]: "1" };
  yield* write(ownCopy);
  // Electron learns late that the focus is gone, and encoding an image takes long enough to lose it.
  // An accepted copy that another app replaced is no longer Chromium's; a dropped one still is.
  yield* Effect.gen(function* () {
    if (Option.isNone(yield* windowBlurred.pipe(Effect.timeoutOption("1 second")))) return;
    yield* windowFocused;
    if (current !== latestWrite) return;
    const stillOwned = yield* Effect.tryPromise({
      try: () => Electron.clipboard.has(OWN_COPY_FORMAT),
      catch: (cause) => new ClipboardWriteError({ cause }),
    });
    if (stillOwned && current === latestWrite) yield* write(ownCopy);
  }).pipe(
    Effect.catch((error) => Effect.logWarning("Could not repeat a clipboard write.", error)),
    Effect.forkDetach,
  );
});
