import type * as Component from "effect/ui/Component";
import type * as Html from "effect/ui/html/Html";
import {
  VirtualList as KitVirtualList,
  VirtualListScrollTarget as KitVirtualListScrollTarget,
} from "effect/ui/kit";

import { mergeClasses } from "./internal.ts";

// Thin styling over ui-kit's `VirtualList`, which renders only the items near the visible part
// of its viewport. In its `view`: `Viewport(h, list).children(List(h, list).children(items))`.

export const Root = KitVirtualList;

/** Where `scrollTo` moves the list: an index, a key or the end. */
export const ScrollTarget = KitVirtualListScrollTarget;

export type VirtualListParts = Component.Headless.Parts<typeof KitVirtualList>;

/** The scroll container. Give it a height (or a flex parent) with a layout class. */
export const Viewport = <M>(h: Html.H<M>, virtualList: Pick<VirtualListParts, "viewport">) =>
  virtualList.viewport(
    h.div
      .attr("data-slot", "virtual-list-viewport")
      .class(mergeClasses("relative min-h-0 overflow-y-auto overscroll-contain outline-none")),
  );

export const List = <M>(h: Html.H<M>, virtualList: Pick<VirtualListParts, "list">) =>
  virtualList.list(
    h.div.attr("data-slot", "virtual-list").class(mergeClasses("relative flex flex-col")),
  );

/** One rendered item, keyed by the caller's stable id. */
export const Item = <M>(
  h: Html.H<M>,
  virtualList: Pick<VirtualListParts, "item">,
  options: { readonly index: number; readonly key: string },
) =>
  virtualList.item({
    element: h.div.key(options.key).attr("data-slot", "virtual-list-item").class("min-w-0"),
    index: options.index,
  });

/**
 * The `<table>` of a virtualized table: it gets `aria-rowcount`. Put a `TableBody` in it; the
 * header row takes row index 1, so start the items at `firstPosition: 2` as the kit says.
 */
export const Table = <M>(h: Html.H<M>, virtualList: Pick<VirtualListParts, "table">) =>
  virtualList.table(
    h.table.attr("data-slot", "table").class(mergeClasses("w-full caption-bottom text-xs")),
  );

/** A `<tbody>` list: the kit pads it with spacer rows, so it can't use `layout: "absolute"`. */
export const TableBody = <M>(h: Html.H<M>, virtualList: Pick<VirtualListParts, "list">) =>
  virtualList.list(
    h.tbody.attr("data-slot", "table-body").class(mergeClasses("[&_tr:last-child]:border-0")),
  );

/** One rendered `<tr>`, keyed by the caller's stable id; style it like `Table.Row`. */
export const TableRow = <M>(
  h: Html.H<M>,
  virtualList: Pick<VirtualListParts, "item">,
  options: { readonly index: number; readonly key: string },
) =>
  virtualList.item({
    element: h.tr
      .key(options.key)
      .attr("data-slot", "table-row")
      .class(
        mergeClasses(
          "border-b transition-colors hover:bg-muted/50 has-aria-expanded:bg-muted/50 data-[state=selected]:bg-muted",
        ),
      ),
    index: options.index,
  });
