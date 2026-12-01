import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

// apps/web/src/components/WorkspaceBreadcrumb.tsx: the page-title trail in a workspace header.
// Chain classes on any part for layout; the caller's classes merge in.

export const Root = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly label: string; readonly children: C },
) =>
  withBaseClass(h.nav.attr("aria-label", options.label), "min-w-0").children(
    h.ol
      .class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3")
      .children(options.children),
  );

export const Item = <M>(h: Html.H<M>, options: { readonly current?: boolean | undefined } = {}) =>
  withBaseClass(
    h.li.attr("aria-current", options.current ? "page" : undefined),
    "flex min-w-0 items-center font-medium",
    options.current ? "text-foreground" : "shrink-0 text-muted-foreground",
  );

export const Separator = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.li.attr("aria-hidden", "true"),
    "flex shrink-0 items-center text-icon-muted",
  ).children("/");

export const Text = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.span.attr("data-slot", "workspace-breadcrumb-text"),
    "block min-w-0 truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1.5",
  );
