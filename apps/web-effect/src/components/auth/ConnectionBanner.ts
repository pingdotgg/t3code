import type * as Html from "effect/ui/html/Html";
import { mSource, msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { Button } from "../../ui/index.ts";

/** Environments words failures as marked messages; a raw detail resolves to itself. */
const resolveError = (error: string, resolve: Messages): string => resolve(error);

/**
 * The notice above the composer while the server connection is down, worded as the React
 * app's system banner. Shows nothing while the connection is live or still first connecting.
 */
export const ConnectionBanner = <M>(
  h: Html.H<M>,
  input: {
    readonly status: string;
    readonly environmentLabel: string;
    readonly error?: string | null;
    /** The parent's message for Retry now / Reconnect; omitted, the banner has no action. */
    readonly onRetry?: M;
    /** The caller's resolver, `messagesFor(h.reads.i18n.locale)`; English without one. */
    readonly resolve?: Messages;
  },
) => {
  if (input.status !== "disconnected" && input.status !== "reconnecting") return null;
  const reconnecting = input.status === "reconnecting";
  const resolve = input.resolve ?? mSource;
  const environment = input.environmentLabel;
  return h.div
    .attr("role", "status")
    .class(
      "flex items-center gap-3 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2 text-xs",
    )
    .children(
      h.div
        .class("min-w-0 flex-1")
        .children(
          h.p
            .class("font-medium text-foreground")
            .children(
              reconnecting
                ? resolve(msg`${{ environment }} is reconnecting`)
                : resolve(msg`${{ environment }} is offline`),
            ),
          input.error
            ? h.p
                .class("truncate text-muted-foreground")
                .attr("title", resolveError(input.error, resolve))
                .children(resolveError(input.error, resolve))
            : null,
        ),
      input.onRetry === undefined
        ? null
        : Button(h, { variant: "outline", size: "compact", onPress: input.onRetry }).children(
            reconnecting ? resolve(msg("Retry now")) : resolve(msg("Reconnect")),
          ),
    );
};
