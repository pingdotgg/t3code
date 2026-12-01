import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { Spinner } from "../../ui/index.ts";
import { DeviceIcons } from "./deviceIcons.ts";

/** Ported from apps/web/src/components/device/DeviceLoadingView.tsx. */
export const DeviceLoading = <M>(
  h: Html.H<M>,
  options: {
    readonly name: string;
    readonly description: string;
    readonly stage: "opening" | "stream";
    readonly message: string;
    readonly error: boolean;
    readonly m: MFunctionType;
    readonly action?: View.Input<M>;
  },
) =>
  h.div
    .attr("role", options.error ? "alert" : "status")
    .class("flex size-full items-center justify-center bg-background px-6 py-10")
    .children(
      h.div.class("flex max-w-sm flex-col items-center gap-3 text-center").children(
        h.div
          .class(
            "grid size-12 place-items-center rounded-xl border bg-muted/30 text-muted-foreground",
          )
          .children(DeviceIcons.smartphone(h, 24)),
        h.div
          .class("space-y-1")
          .children(
            h.p.class("text-sm font-medium").children(options.name),
            options.description
              ? h.p.class("text-xs text-muted-foreground").children(options.description)
              : null,
          ),
        h.div
          .class("flex items-center gap-2 text-xs text-muted-foreground")
          .children(
            options.error ? null : Spinner(h, { size: 12, resolve: options.m }),
            h.span.children(options.message),
          ),
        options.action ?? null,
        options.error
          ? null
          : h.div
              .class("flex w-24 gap-1")
              .attr(
                "aria-label",
                options.stage === "opening"
                  ? options.m(msg("Step 1 of 2: open device"))
                  : options.m(msg("Step 2 of 2: connect video")),
              )
              .children(
                h.span.class("h-1 flex-1 rounded-full bg-foreground/60"),
                h.span.class(
                  "h-1 flex-1 rounded-full",
                  options.stage === "stream" ? "bg-foreground/60" : "bg-muted",
                ),
              ),
      ),
    );
