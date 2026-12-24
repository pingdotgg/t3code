import type * as View from "effect/ui/View";
import type * as Html from "effect/ui/html/Html";

// apps/web/src/components/WorkspaceBreadcrumb.tsx: the page-title trail in a workspace header.
// Chain layout classes (margins, flex placement) on any part.

export const Root = <M, C extends View.Children<M>>(
  h: Html.H<M>,
  options: { readonly label: string; readonly children: C },
) =>
  h.nav
    .attr("aria-label", options.label)
    .class("min-w-0")
    .children(
      h.ol
        .class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3")
        .children(options.children),
    );

/** `fill` lets the current item take the rest of the row, never narrower than its first letters. */
export const Item = <M>(
  h: Html.H<M>,
  options: { readonly current?: boolean | undefined; readonly fill?: boolean | undefined } = {},
) =>
  h.li
    .attr("aria-current", options.current ? "page" : undefined)
    .class(
      "flex items-center font-medium",
      options.fill ? "min-w-10 flex-1" : "min-w-0",
      options.current
        ? "text-foreground"
        : options.fill
          ? "text-muted-foreground"
          : "shrink-0 text-muted-foreground",
    );

export const Separator = <M>(h: Html.H<M>) =>
  h.li
    .attr("aria-hidden", "true")
    .class("flex shrink-0 items-center text-icon-muted")
    .children("/");

export const Text = <M>(h: Html.H<M>) =>
  h.span
    .attr("data-slot", "workspace-breadcrumb-text")
    .class(
      "block min-w-0 truncate [text-box:trim-both_cap_alphabetic] supports-[text-box:trim-both_cap_alphabetic]:py-1.5",
    );
