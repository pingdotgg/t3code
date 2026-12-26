import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import { PreviewSessionSnapshot } from "@t3tools/contracts/preview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ServerBrowserCommand } from "../../preview/serverBrowser.ts";
import * as DesktopPreviewHost from "../../../services/desktop/DesktopPreviewHost.ts";

export const HostedBrowserEvent = UiSchema.TaggedEnum({
  FailedCommand: { seq: Schema.Number, message: Schema.String },
  HandledCommand: { seq: Schema.Number },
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
      command: Schema.NullOr(ServerBrowserCommand),
    },
  },
  (node: HTMLDivElement, initial, changes) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const host = yield* DesktopPreviewHost.DesktopPreviewHost;
        const { threadId, tabId } = initial;
        if (initial.snapshot) yield* host.ensure(initial.snapshot);
        yield* host.present(threadId, tabId, node);
        // A command already pending belonged to the webview before this one; drop it.
        let appliedSeq = initial.command?.seq ?? 0;
        const dropped: ReadonlyArray<HostedBrowserEvent> =
          initial.command === null
            ? []
            : [HostedBrowserEvent.HandledCommand({ seq: initial.command.seq })];
        return Stream.concat(
          Stream.fromIterable(dropped),
          changes.pipe(
            Stream.mapEffect((next) =>
              Effect.gen(function* () {
                if (next.snapshot) yield* host.ensure(next.snapshot);
                if (next.command === null || next.command.seq === appliedSeq) return null;
                appliedSeq = next.command.seq;
                const handled = HostedBrowserEvent.HandledCommand({ seq: next.command.seq });
                return yield* host.run(threadId, tabId, next.command.action).pipe(
                  Effect.as(handled),
                  Effect.catch((error) =>
                    Effect.succeed(
                      HostedBrowserEvent.FailedCommand({
                        seq: handled.seq,
                        message: error.message,
                      }),
                    ),
                  ),
                );
              }),
            ),
            Stream.filter((event) => event !== null),
          ),
        );
      }),
    ),
);
