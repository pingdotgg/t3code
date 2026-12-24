import { T, useGT } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import type { Root } from "hast";
import {
  createContext,
  use,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import {
  serializeTableElementForChat,
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "@t3tools/shared/markdownClipboard";
import {
  LARGE_MARKDOWN_CHUNK_MAX_CHARS,
  type MarkdownLongTable,
  type MarkdownTablePart,
} from "@t3tools/shared/markdownChunks";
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
  readonly render: () => ReactNode;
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

type SetCopyHost = (host: HTMLElement | null) => void;

// The other parts of a long table may not be mounted, so copying renders the whole for a moment.
function mountWholeTable(container: HTMLElement, setCopyHost: SetCopyHost) {
  const host = container.ownerDocument.createElement("div");
  host.inert = true;
  host.style.cssText = `position:fixed;left:-99999px;top:0;width:${container.offsetWidth}px`;
  container.ownerDocument.body.append(host);
  flushSync(() => setCopyHost(host));
  return {
    host,
    table: host.querySelector("table"),
    unmount: () => {
      setCopyHost(null);
      host.remove();
    },
  };
}

function withWholeTable<T>(
  container: HTMLElement,
  setCopyHost: SetCopyHost,
  serialize: (table: Element) => T,
): T | null {
  const { table, unmount } = mountWholeTable(container, setCopyHost);
  try {
    return table && serialize(table);
  } finally {
    unmount();
  }
}

const IMAGE_WAIT_MS = 10_000;

/** Lazy images never load off screen, and workspace images first resolve their URL. */
function loadImages(host: HTMLElement) {
  return new Promise<void>((resolve) => {
    const check = () => {
      const images = [...host.querySelectorAll("img")];
      for (const image of images) image.loading = "eager";
      if (images.every((image) => image.complete) && !host.querySelector('[role="status"]')) {
        finish();
      }
    };
    const observer = new MutationObserver(check);
    // An image that never answers is left out rather than holding up the copy.
    const timeout = setTimeout(() => finish(), IMAGE_WAIT_MS);
    const finish = () => {
      clearTimeout(timeout);
      observer.disconnect();
      host.removeEventListener("load", check, true);
      host.removeEventListener("error", check, true);
      resolve();
    };
    observer.observe(host, { childList: true, subtree: true });
    host.addEventListener("load", check, true);
    host.addEventListener("error", check, true);
    check();
  });
}

async function renderLongTablePng(container: HTMLElement, setCopyHost: SetCopyHost) {
  const { renderTablePng } = await import("./tablePng");
  const { host, table, unmount } = mountWholeTable(container, setCopyHost);
  try {
    if (!table) throw new Error("The table did not render.");
    await loadImages(host);
    return await renderTablePng(table);
  } finally {
    unmount();
  }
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
  // Mounting more than a preview would mount at once could freeze the app.
  const isHuge = (longTable?.table.source.length ?? 0) > LARGE_MARKDOWN_CHUNK_MAX_CHARS;
  const table = longTable?.table;
  const [copyHost, setCopyHost] = useState<HTMLElement | null>(null);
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
  // Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
  const canCopyPng =
    typeof ClipboardItem !== "undefined" &&
    typeof navigator.clipboard?.write === "function" &&
    !isHuge;

  const serializeTable = <T,>(serialize: (table: Element) => T): T | null => {
    const container = containerRef.current;
    if (!container) return null;
    if (longTable && !isHuge) {
      return withWholeTable(container, setCopyHost, serialize);
    }
    const element = longTable
      ? new DOMParser()
          .parseFromString(hastToHtml(longTable.parse()), "text/html")
          .querySelector("table")
      : container.querySelector("table");
    return element && serialize(element);
  };

  const handleCopy = (format: TableTextFormat) => {
    const text =
      isHuge && longTable && format === "markdown"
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
    const container = containerRef.current;
    if (longTable && container) {
      copyPngToClipboard(() => renderLongTablePng(container, setCopyHost), "png");
      return;
    }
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
      {copyHost && longTable ? createPortal(longTable.render(), copyHost) : null}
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
