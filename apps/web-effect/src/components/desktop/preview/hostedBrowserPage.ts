import { Mount, UiSchema } from "@effect/ui";
import { PreviewSessionSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerBrowserCommand } from "../../preview/serverBrowser.ts";
import * as DesktopPreviewHost from "./DesktopPreviewHost.ts";

export const HostedBrowserEvent = UiSchema.TaggedEnum({
  FailedCommand: { message: Schema.String },
});
export type HostedBrowserEvent = typeof HostedBrowserEvent.Type;

/**
 * Draws the desktop's webview for a server tab over this element, as apps/web's
 * BrowserSurfaceSlot does: the webview stays in the app-wide host layer and only moves here.
 */
export const HostedBrowserPage = Mount.makeStream(
  "HostedBrowserPage",
  {
    args: {
      threadId: Schema.String,
      tabId: Schema.String,
      /** The server's snapshot, whose zoom, scheme and viewport the webview follows; null to only show it. */
      snapshot: Schema.NullOr(PreviewSessionSnapshot),
      command: ServerBrowserCommand,
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const host = yield* DesktopPreviewHost.DesktopPreviewHost;
        const { threadId, tabId } = initial;
        if (initial.snapshot) yield* host.ensure(initial.snapshot);
        yield* host.present(threadId, tabId, node);
        let commandId = initial.command.id;
        return changes.pipe(
          Stream.mapEffect((next) =>
            Effect.gen(function* () {
              if (next.snapshot) yield* host.ensure(next.snapshot);
              if (next.command.id === commandId || next.command.action === null) return null;
              commandId = next.command.id;
              return yield* host.run(threadId, tabId, next.command.action).pipe(
                Effect.as(null),
                Effect.catch((error) =>
                  Effect.succeed(HostedBrowserEvent.FailedCommand({ message: error.message })),
                ),
              );
            }),
          ),
          Stream.filter((event) => event !== null),
        );
      }),
    ),
);
