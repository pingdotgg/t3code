import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/ui/Command";
import * as Mount from "effect/ui/Mount";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { resolveShortcutCommand, type KeyPressLike } from "../../../lib/keybindings.ts";
import * as Environments from "../../../services/Environments.ts";
import { Toast } from "../../../ui/index.ts";

export class EnvironmentPinError extends Schema.TaggedError<EnvironmentPinError>()(
  "EnvironmentPinError",
  { message: Schema.String },
) {}

/** apps/web's useSetEnvironmentPinned: pins an environment on this device, or unpins it. */
export class SetEnvironmentPinned extends Command.Service<SetEnvironmentPinned>()(
  "environments/SetEnvironmentPinned",
  {
    args: { environmentId: EnvironmentId, pinned: Schema.Boolean },
    success: Schema.Void,
    error: EnvironmentPinError,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      return ({ environmentId, pinned }) =>
        environments
          .setPinned(environmentId, pinned)
          .pipe(Effect.mapError((error) => new EnvironmentPinError({ message: error.message })));
    }),
  );
}

/** Runs `SetEnvironmentPinned`, reporting the outcome as `toMessage(error)`; null on success. */
export const setEnvironmentPinned = <A>(
  environmentId: EnvironmentId,
  pinned: boolean,
  toMessage: (error: string | null) => A,
) =>
  SetEnvironmentPinned.make({ environmentId, pinned }).pipe(
    Command.match({
      onSuccess: () => toMessage(null),
      onFailure: (error: EnvironmentPinError) => toMessage(error.message),
    }),
  );

/** apps/web's failure toast for a pin or unpin that did not save. */
export const environmentPinFailedToast = (pinned: boolean, error: string, m: M) =>
  Toast.add({
    id: "environment-pin",
    variant: "error",
    title: pinned ? m(msg("Could not pin environment")) : m(msg("Could not unpin environment")),
    description:
      error.trim() !== ""
        ? error
        : pinned
          ? m(msg("Failed to pin the environment."))
          : m(msg("Failed to unpin the environment.")),
  });

/** apps/web's isPinnedSectionBoundary: whether `index` is the first unpinned item after pins. */
export const isPinnedSectionBoundary = <T>(
  items: ReadonlyArray<T>,
  index: number,
  isPinned: (item: T) => boolean,
): boolean => {
  const item = items[index];
  if (index <= 0 || item === undefined || isPinned(item)) return false;
  return items.slice(0, index).every(isPinned);
};

/** apps/web's isProjectPinShortcut: the thread pin shortcut pins the highlighted row of a list. */
export const isPinShortcut = (press: KeyPressLike, keybindings: ResolvedKeybindingsConfig) =>
  resolveShortcutCommand(press, {
    keybindings,
    context: { modelPickerOpen: false, editableFocus: true },
  }) === "thread.pin";

/**
 * The thread pin shortcut pressed inside a picker, cancelled as apps/web's. The kit's items and
 * search field handle their own keydown, and Effect UI hands an event to the innermost handler
 * only, so a handler drawn around them never hears it; this listens on the element itself.
 */
export const PinShortcutPressed = Mount.makeStream(
  "PinShortcutPressed",
  { args: { keybindings: ResolvedKeybindingsConfig } },
  (node: HTMLElement, args, changes) =>
    Stream.callback<void>((queue) =>
      Effect.gen(function* () {
        let keybindings = args.keybindings;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const onKeyDown = (event: KeyboardEvent) => {
              if (event.isComposing) return;
              const press = {
                key: event.key,
                meta: event.metaKey,
                ctrl: event.ctrlKey,
                shift: event.shiftKey,
                alt: event.altKey,
                altGraph: event.getModifierState("AltGraph"),
              };
              if (!isPinShortcut(press, keybindings)) return;
              event.preventDefault();
              // apps/web: holding the shortcut pins once; its repeats would undo the pin.
              if (!event.repeat) Queue.offerUnsafe(queue, undefined);
            };
            node.addEventListener("keydown", onKeyDown);
            return onKeyDown;
          }),
          (onKeyDown) => Effect.sync(() => node.removeEventListener("keydown", onKeyDown)),
        );
        yield* Stream.runForEach(changes, (next) =>
          Effect.sync(() => {
            keybindings = next.keybindings;
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);
