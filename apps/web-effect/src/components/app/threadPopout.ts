import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { CommandPaletteEvents, CommandPaletteProps } from "../palette/commandPaletteSchema.ts";
import { ThreadHandoffDialogEvents, ThreadHandoffDialogProps } from "../thread/ThreadHandoff.ts";
import { ThreadViewEvents, ThreadViewProps } from "../ThreadView.ts";

// apps/web's threadPopoutStore and ThreadPopoutHost: a thread in its own desktop window. The window
// is an empty document this page draws into, so the thread shares this page's connections, drafts
// and services instead of starting a client. The window code loads with the first pop-out.

export const ThreadPopoutArgs = Schema.Struct({
  view: ThreadViewProps,
  /** The thread is on the primary environment, whose services App already holds. */
  primary: Schema.Boolean,
  locale: Schema.String,
  /** Labs Broadcast mode, which masks this window too. */
  broadcasting: Schema.Boolean,
  /**
   * App's command palette, drawn in this window since it opened for this thread here, as apps/web's
   * DialogWindow. It stays while closed, so focus goes back to where it was in this window.
   */
  palette: Schema.optional(CommandPaletteProps),
  /** "Continue without project", asked in this window for its thread, as apps/web's DialogWindow. */
  workspaceDialog: Schema.optional(Schema.Boolean),
  /** "Continue elsewhere", asked in this window for its thread, as apps/web's DialogWindow. */
  handoffDialog: Schema.optional(ThreadHandoffDialogProps),
  /** The app's keymap, for the app-wide shortcuts this window hands to the main one. */
  keybindings: ResolvedKeybindingsConfig,
});
export type ThreadPopoutArgs = typeof ThreadPopoutArgs.Type;

export const ThreadPopoutResult = UiSchema.TaggedEnum({
  Opened: { name: Schema.String },
  Emitted: { event: ThreadViewEvents },
  EmittedFromPalette: { event: CommandPaletteEvents },
  /** This window's "Continue without project" closed, or moved the thread. */
  ClosedWorkspaceDialog: {},
  /** What this window's "Continue elsewhere" answered. */
  EmittedFromHandoffDialog: { event: ThreadHandoffDialogEvents },
  /** An app-wide shortcut pressed in this window, which runs in the main window. */
  PressedMainWindowShortcut: { command: Schema.String },
  /** The user closed the window, or it never opened. */
  Closed: {},
});
export type ThreadPopoutResult = typeof ThreadPopoutResult.Type;

/** Opens the window, draws the thread in it while the element lives, and closes it after. */
export const ThreadPopoutWindow = Mount.makeStream(
  "ThreadPopoutWindow",
  { args: ThreadPopoutArgs },
  (_node: HTMLElement, args, changes) =>
    Stream.unwrap(
      Effect.map(
        Effect.promise(() => import("./threadPopoutWindow.ts")),
        ({ runThreadPopout }) => runThreadPopout(args, changes),
      ),
    ),
);

/** Raises the pop-out named `name`, or the main window when `name` is null. */
export class RevealDesktopWindow extends Command.Service<RevealDesktopWindow>()(
  "t3/RevealDesktopWindow",
  { args: { name: Schema.NullOr(Schema.String) }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      DesktopShell.DesktopShell,
      (shell) =>
        ({ name }) =>
          (name === null ? shell.revealWindow : shell.revealThreadPopout(name)).pipe(
            Effect.as(Component.noop),
          ),
    ),
  );
}
