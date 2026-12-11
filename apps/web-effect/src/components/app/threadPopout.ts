import { Command, Component, Mount, UiSchema } from "effect/ui";
import type { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";

import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import { Button, Empty } from "../../ui/index.ts";
import { ThreadViewEvents, ThreadViewProps } from "../ThreadView.ts";

// apps/web's threadPopoutStore and ThreadPopoutHost: a thread in its own desktop window. The window
// is an empty document this page draws into, so the thread shares this page's connections, drafts
// and services instead of starting a client. The window code loads with the first pop-out.

export const ThreadPopoutArgs = Schema.Struct({
  view: ThreadViewProps,
  /** The thread is on the primary environment, whose services App already holds. */
  primary: Schema.Boolean,
  locale: Schema.String,
});
export type ThreadPopoutArgs = typeof ThreadPopoutArgs.Type;

export const ThreadPopoutResult = UiSchema.TaggedEnum({
  Opened: { name: Schema.String },
  Emitted: { event: ThreadViewEvents },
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

/** What the main window shows for a thread that is open in its own window. */
export const PoppedOutThreadState = <Msg>(
  h: Html.H<Msg>,
  m: M,
  actions: { readonly bringBack: Msg; readonly show: Msg },
) =>
  Empty(h, {
    title: m(msg("This thread is in its own window")),
    children: [
      h.div
        .class("flex flex-row justify-center gap-4")
        .children(
          Button(h, { size: "sm", onPress: actions.bringBack }).children(m(msg("Bring back here"))),
          Button(h, { size: "sm", variant: "outline", onPress: actions.show }).children(
            m(msg("Show window")),
          ),
        ),
    ],
  });
