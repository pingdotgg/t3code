import * as Command from "effect/ui/Command";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { msg } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { messagesFor } from "../../../i18n/messages.ts";
import { desktopBridge } from "../../../lib/desktop.ts";
import { hostEnvironmentId } from "../../../services/connection/desktop.ts";

/**
 * apps/web's useNativeFileDrag: Electron replaces the HTML drag of a file link with a drag of the
 * file itself, on macOS and Windows. The drag handler cancels the HTML drag at once.
 */
export const nativeFileDragSupported =
  typeof desktopBridge?.startFileDrag === "function" &&
  typeof navigator !== "undefined" &&
  /^(Mac|Win)/.test(navigator.platform);

let pressed: { released: boolean } | null = null;

/**
 * Called on the HTML `dragstart`: a pointer released before the OS drag starts cancels it. The
 * release lands on the window the drag began in, which is a pop-out's own.
 */
export function watchFileDragRelease(view: Window): void {
  const press = { released: false };
  pressed = press;
  const release = () => {
    press.released = true;
    view.removeEventListener("pointerup", release);
    view.removeEventListener("pointercancel", release);
  };
  view.addEventListener("pointerup", release);
  view.addEventListener("pointercancel", release);
}

const releasedBeforeStart = () => pressed?.released === true;

/**
 * Starts the OS drag of `path`; the error to show, or null once it started or the pointer was
 * released first.
 */
export class StartNativeFileDrag extends Command.Service<StartNativeFileDrag>()(
  "t3/StartNativeFileDrag",
  {
    args: { environmentId: EnvironmentId, path: Schema.String, locale: Schema.String },
    success: Schema.NullOr(Schema.String),
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(({ environmentId, path, locale }) => {
    const m = messagesFor(locale);
    const unavailable = m(msg("The file is unavailable on this computer."));
    const bridge = desktopBridge;
    if (bridge === undefined) return Effect.succeed(unavailable);
    return Effect.gen(function* () {
      // Only this computer's own environment has the file on this disk.
      const host = yield* hostEnvironmentId(bridge);
      if (releasedBeforeStart()) return null;
      if (!Option.contains(host, environmentId)) return unavailable;
      const started = yield* Effect.tryPromise({
        try: () => bridge.startFileDrag({ environmentId, path: splitFilePathPosition(path).path }),
        catch: (cause) => (cause instanceof Error ? cause.message : m(msg("An error occurred."))),
      });
      return started || releasedBeforeStart() ? null : unavailable;
    }).pipe(
      Effect.catch((message: string) => Effect.succeed(releasedBeforeStart() ? null : message)),
    );
  });
}
