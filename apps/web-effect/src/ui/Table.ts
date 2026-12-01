import type { Html } from "@effect/ui/html";

import { withBaseClass } from "./internal.ts";

// Mirrors apps/web/src/components/ui/table.tsx. Root wraps the <table> in a scroll container;
// chain rows on the returned <table>.

export const Root = <M>(h: Html.H<M>) =>
  withBaseClass(h.table.attr("data-slot", "table"), "w-full caption-bottom text-xs").forward(
    (table) =>
      withBaseClass(
        h.div.attr("data-slot", "table-container"),
        "relative w-full overflow-x-auto",
      ).children(table),
  );

export const Header = <M>(h: Html.H<M>) =>
  withBaseClass(h.thead.attr("data-slot", "table-header"), "[&_tr]:border-b");

export const Body = <M>(h: Html.H<M>) =>
  withBaseClass(h.tbody.attr("data-slot", "table-body"), "[&_tr:last-child]:border-0");

export const Row = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.tr.attr("data-slot", "table-row"),
    "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
  );

export const Head = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.th.attr("data-slot", "table-head"),
    "h-10 whitespace-nowrap px-2 text-left align-middle font-medium text-foreground [&:has([role=checkbox])]:pr-0",
  );

export const Cell = <M>(h: Html.H<M>) =>
  withBaseClass(
    h.td.attr("data-slot", "table-cell"),
    "whitespace-nowrap p-2 align-middle [&:has([role=checkbox])]:pr-0",
  );
