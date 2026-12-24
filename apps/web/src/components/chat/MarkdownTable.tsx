import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import type { Root } from "hast";
import { createContext, use, useEffect, useRef, type ComponentProps } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "@t3tools/shared/markdownClipboard";
import type { MarkdownLongTable, MarkdownTablePart } from "@t3tools/shared/markdownChunks";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { reportMarkdownActionFailure, type TableCopyFormat } from "./markdownActionFailure";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { hastToHtml } from "./markdownIslands";

type TableTextFormat = Exclude<TableCopyFormat, "png" | "chat">;

const TABLE_COPY_SERIALIZERS: Record<TableTextFormat, (table: Element) => string> = {
  markdown: serializeTableElementToMarkdown,
  csv: serializeTableElementToCsv,
  html: serializeTableElementToHtml,
};

// Loaded on first use; the clipboard write still starts inside the click.
const renderTablePng = (table: HTMLTableElement) =>
  import("./tablePng").then((module) => module.renderTablePng(table));

/** The long table that a file preview's piece shows a part of. */
export const LongTableContext = createContext<{
  readonly table: MarkdownLongTable;
  readonly markdown: () => string;
  readonly parse: () => Root;
} | null>(null);

const tableScrolls = new WeakMap<
  MarkdownLongTable,
  { left: number; readonly viewports: Set<HTMLElement> }
>();

/** Parts of one table scroll sideways together, as the one table they look like. */
function joinTableScroll(table: MarkdownLongTable, viewport: HTMLElement) {
  let scroll = tableScrolls.get(table);
  if (!scroll) tableScrolls.set(table, (scroll = { left: 0, viewports: new Set() }));
  const { viewports } = scroll;
  const shared = scroll;
  if (shared.left !== 0) viewport.scrollLeft = shared.left;
  viewports.add(viewport);
  const onScroll = () => {
    // Browsers snap scroll offsets to device pixels, so a followed part can differ by a fraction.
    if (Math.abs(viewport.scrollLeft - shared.left) < 1) return;
    shared.left = viewport.scrollLeft;
    for (const other of viewports) if (other !== viewport) other.scrollLeft = shared.left;
  };
  viewport.addEventListener("scroll", onScroll, { passive: true });
  return () => {
    viewports.delete(viewport);
    viewport.removeEventListener("scroll", onScroll);
  };
}

export function MarkdownTable({
  children,
  "data-table-part": part,
  ...props
}: ComponentProps<"table"> & { readonly "data-table-part"?: MarkdownTablePart }) {
  const gt = useGT();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const context = use(LongTableContext);
  const longTable = part ? context : null;
  // The last part carries the table's scrollbar and copy menu.
  const continues = part === "first" || part === "middle";
  const table = longTable?.table;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to native scrolling of the viewport, which the parts share
  useEffect(() => {
    if (!table) return;
    const viewport = containerRef.current?.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    return viewport ? joinTableScroll(table, viewport) : undefined;
  }, [table]);
  const {
    copyToClipboard,
    copyPngToClipboard,
    isCopied: copied,
  } = useCopyToClipboard<TableCopyFormat>({
    timeout: 1200,
    onError: (cause, format) =>
      reportMarkdownActionFailure({ operation: "copy-table", format }, cause),
  });
  const copyLabel = copied ? gt`Copied` : gt`Copy table`;
  // An image needs the whole table laid out, which could freeze the app for a long one.
  // Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
  const canCopyPng =
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    !longTable;

  const serializeTable = <T,>(serialize: (table: Element) => T): T | null => {
    const element = longTable
      ? new DOMParser()
          .parseFromString(hastToHtml(longTable.parse()), "text/html")
          .querySelector("table")
      : containerRef.current?.querySelector("table");
    return element ? serialize(element) : null;
  };

  const handleCopy = (format: TableTextFormat) => {
    const text =
      longTable && format === "markdown"
        ? longTable.markdown()
        : serializeTable(TABLE_COPY_SERIALIZERS[format]);
    if (text === null) return;
    // Plain-text targets get the markup; rich targets (mail, docs, wikis) paste a real table.
    copyToClipboard(
      text,
      format,
      format === "html" ? { "text/html": `<meta charset="utf-8">${text}` } : undefined,
      { requireHtml: format === "html" },
    );
  };

  const handleCopyForChat = () => {
    const payload = serializeTable(serializeTableElementForChat);
    if (!payload) return;
    const { text, html } = payload;
    copyToClipboard(text, "chat", { "text/html": html });
  };

  const handleCopyPng = () => {
    const table = containerRef.current?.querySelector("table");
    if (!table) return;
    copyPngToClipboard(() => renderTablePng(table), "png");
  };

  return (
    <div
      ref={containerRef}
      className="chat-markdown-table-container"
      data-long-table-part={table && part}
    >
      <ScrollArea
        radius="none"
        chainVerticalScroll
        scrollFade
        hideScrollbars={continues}
        className="w-full max-w-full"
      >
        <table {...props} data-table-part={part}>
          {children}
        </table>
      </ScrollArea>
      {/* Stays within the row's px-1: the chat lane clips sideways overflow. */}
      {continues ? null : (
        <div className="mt-0.5 -mx-1 flex items-center justify-end select-none">
          <Menu>
            <SharedTooltipTrigger
              render={
                <MenuTrigger
                  render={
                    <Button
                      type="button"
                      variant="ghost-muted"
                      size="icon-xs"
                      aria-label={copyLabel}
                    />
                  }
                />
              }
              label={copyLabel}
            >
              {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
            </SharedTooltipTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => handleCopy("markdown")}>
                <T>Copy as Markdown</T>
              </MenuItem>
              <MenuItem onClick={() => handleCopy("csv")}>
                <T>Copy as CSV</T>
              </MenuItem>
              <MenuItem onClick={() => handleCopy("html")}>
                <T>Copy as HTML</T>
              </MenuItem>
              <MenuItem onClick={handleCopyForChat}>
                <T>Copy for chat apps</T>
              </MenuItem>
              {canCopyPng ? (
                <MenuItem onClick={handleCopyPng}>
                  <T>Copy as PNG</T>
                </MenuItem>
              ) : null}
            </MenuPopup>
          </Menu>
        </div>
      )}
    </div>
  );
}
