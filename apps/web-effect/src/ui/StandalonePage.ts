import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import { Icons } from "../components/Icons.ts";

import { withBaseClass } from "./internal.ts";

// apps/web/src/components/ui/standalone-page.tsx: a page outside the app shell (pairing, agent
// sign-in, connect links) with one centred card.

export const Root = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly children: C },
) =>
  withBaseClass(
    h.div.attr("data-slot", "standalone-page"),
    "flex h-full w-full items-center-safe justify-center overflow-y-auto bg-background px-4 py-10 text-foreground [scrollbar-gutter:stable_both-edges] sm:px-6",
  ).children(
    h.section
      .class("dialog-glass w-full max-w-xl rounded-2xl border p-6")
      .children(options.children),
  );

/** The wordmark, an optional context on the right, then the title and description. */
export const Header = <M>(
  h: Html.H<M>,
  options: {
    readonly title: string;
    readonly description?: View.Input<M> | undefined;
    readonly context?: string | undefined;
  },
) =>
  h.div.attr("data-slot", "standalone-page-header").children(
    h.div.class("flex items-baseline justify-between gap-3 text-muted-foreground").children(
      h.span
        .attr("role", "img")
        .attr("aria-label", "T3 Code")
        .class("flex items-center gap-1.5")
        .children(
          h.span.class("text-foreground").children(Icons.wordmark(h)),
          // oxlint-disable-next-line t3code/no-untranslated-copy -- the "Code" of the T3 Code wordmark
          h.span.class("text-lg font-medium tracking-tight").children("Code"),
        ),
      options.context === undefined ? null : h.span.class("text-sm").children(options.context),
    ),
    h.h1.class("mt-6 text-xl leading-tight font-semibold").children(options.title),
    options.description === undefined || options.description === null
      ? null
      : h.p.class("mt-2 text-sm text-muted-foreground").children(options.description),
  );

/** The stacked body under the header. */
export const Body = <M>(h: Html.H<M>) =>
  withBaseClass(h.div.attr("data-slot", "standalone-page-body"), "mt-6 flex flex-col gap-4");

/** Right-aligned actions at the bottom of the card. */
export const Actions = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.div.attr("data-slot", "standalone-page-actions"),
    "mt-6 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
  );
