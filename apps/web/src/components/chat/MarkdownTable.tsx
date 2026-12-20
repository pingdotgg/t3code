import { T } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useRef, type ComponentProps } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import {
  serializeTableElementToCsv,
  serializeTableElementToHtml,
  serializeTableElementToMarkdown,
} from "../../markdown-clipboard";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ScrollArea } from "../ui/scroll-area";
import { reportMarkdownActionFailure, type TableCopyFormat } from "./markdownActionFailure";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

type TableTextFormat = Exclude<TableCopyFormat, "png">;

const TABLE_COPY_SERIALIZERS: Record<TableTextFormat, (table: Element) => string> = {
  markdown: serializeTableElementToMarkdown,
  csv: serializeTableElementToCsv,
  html: serializeTableElementToHtml,
};

// Loaded on first use; the clipboard write still starts inside the click.
const renderTablePng = (table: HTMLTableElement) =>
  import("./tablePng").then((module) => module.renderTablePng(table));

export function MarkdownTable({ children, ...props }: ComponentProps<"table">) {
  const t = useUiTranslation();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const {
    copyToClipboard,
    copyPngToClipboard,
    isCopied: copied,
  } = useCopyToClipboard<TableCopyFormat>({
    timeout: 1200,
    onError: (cause, format) =>
      reportMarkdownActionFailure({ operation: "copy-table", format }, cause),
  });
  const copyLabel = copied ? t("Copied") : t("Copy table");
  // Insecure origins (plain http over a LAN or tailnet) have no async clipboard for images.
  const canCopyPng =
    typeof ClipboardItem !== "undefined" && typeof navigator.clipboard?.write === "function";

  const handleCopy = (format: TableTextFormat) => {
    const table = containerRef.current?.querySelector("table");
    if (!table) return;
    const text = TABLE_COPY_SERIALIZERS[format](table);
    // Plain-text targets get the markup; rich targets (mail, docs, wikis) paste a real table.
    copyToClipboard(
      text,
      format,
      format === "html" ? { "text/html": `<meta charset="utf-8">${text}` } : undefined,
      { requireHtml: format === "html" },
    );
  };

  const handleCopyPng = () => {
    const table = containerRef.current?.querySelector("table");
    if (!table) return;
    copyPngToClipboard(() => renderTablePng(table), "png");
  };

  return (
    <div
      ref={containerRef}
      className="chat-markdown-table-container group/markdown-table relative overflow-hidden rounded-lg border border-border/55"
    >
      <ScrollArea radius="none" chainVerticalScroll scrollFade className="w-full max-w-full">
        <table
          {...props}
          className={cn(
            "[&_thead_th]:bg-muted/45 [&_tr>:first-child]:ps-3! [&_tbody_tr>:last-child]:pe-3! [&_thead_tr>:last-child]:pe-9! [&_tbody_tr:last-child>td]:border-b-0!",
            props.className,
          )}
        >
          {children}
        </table>
      </ScrollArea>
      <div className="absolute end-1.5 top-1.5 z-10 select-none">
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
            <MenuItem onClick={() => handleCopy("markdown")}>{t("Copy as Markdown")}</MenuItem>
            <MenuItem onClick={() => handleCopy("csv")}>{t("Copy as CSV")}</MenuItem>
            <MenuItem onClick={() => handleCopy("html")}>
              <T>Copy as HTML</T>
            </MenuItem>
            {canCopyPng ? (
              <MenuItem onClick={handleCopyPng}>
                <T>Copy as PNG</T>
              </MenuItem>
            ) : null}
          </MenuPopup>
        </Menu>
      </div>
    </div>
  );
}
