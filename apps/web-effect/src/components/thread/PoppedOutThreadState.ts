import type * as Html from "effect/ui/html/Html";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import { Button, Empty } from "../../ui/index.ts";

/** What a pane showing a popped-out thread asks of App: bring it back here, or raise its window. */
export const PoppedOutThreadAction = Schema.Literals(["bringBack", "show"]);
export type PoppedOutThreadAction = typeof PoppedOutThreadAction.Type;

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
