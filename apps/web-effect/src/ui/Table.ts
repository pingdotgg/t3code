import type * as Html from "effect/ui/html/Html";

// Mirrors apps/web/src/components/ui/table.tsx. Root wraps the <table> in a scroll container;
// chain rows on the returned <table>.

export const Root = <M>(h: Html.H<M>) =>
  h.table
    .attr("data-slot", "table")
    .class("w-full caption-bottom text-xs")
    .forward((table) =>
      h.div
        .attr("data-slot", "table-container")
        .class("relative w-full overflow-x-auto")
        .children(table),
    );

export const Header = <M>(h: Html.H<M>) =>
  h.thead.attr("data-slot", "table-header").class("[&_tr]:border-b");

export const Body = <M>(h: Html.H<M>) =>
  h.tbody.attr("data-slot", "table-body").class("[&_tr:last-child]:border-0");

export const Row = <M>(h: Html.H<M>) =>
  h.tr
    .attr("data-slot", "table-row")
    .class(
      "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
    );

export const Head = <M>(h: Html.H<M>) =>
  h.th
    .attr("data-slot", "table-head")
    .class(
      "h-10 whitespace-nowrap px-2 text-left align-middle font-medium text-foreground [&:has([role=checkbox])]:pr-0",
    );

/** `wrap` lets long text break across lines instead of widening the column. */
export const Cell = <M>(h: Html.H<M>, options: { readonly wrap?: boolean | undefined } = {}) =>
  h.td
    .attr("data-slot", "table-cell")
    .class(
      options.wrap ? "whitespace-normal" : "whitespace-nowrap",
      "p-2 align-middle [&:has([role=checkbox])]:pr-0",
    );
