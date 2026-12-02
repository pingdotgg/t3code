/* oxlint-disable react/no-array-index-key -- preview leaf content never reorders or holds state */
/**
 * Optional Markdown editor for bot MEMORY.md (behind botMemoryMarkdownEditorEnabled).
 * Purely a local editing surface: it never fetches anything, never autosaves, and
 * serializes through the lossless document model so untouched memory stays
 * byte-identical (BOM, CRLF, front matter, tables, multi-byte UTF-8).
 */
import { useState, type ReactNode } from "react";
import { T, useGT } from "gt-react";
import {
  hasExternalMemoryConflict,
  insertMarkdownMemoryBlock,
  moveMarkdownMemoryBlock,
  parseMarkdownMemoryDoc,
  parseMarkdownMemoryInline,
  parseMarkdownMemoryListItems,
  parseMarkdownMemoryTable,
  removeMarkdownMemoryBlock,
  serializeMarkdownMemoryDoc,
  toggleMarkdownChecklistLine,
  updateMarkdownMemoryBlock,
  type MarkdownMemoryBlock,
  type MarkdownMemoryInlineSpan,
} from "@t3tools/client-runtime/markdown-memory-doc";

import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";

type EditorTab = "source" | "blocks" | "preview";

function InlineSpans({ spans }: { readonly spans: ReadonlyArray<MarkdownMemoryInlineSpan> }) {
  const gt = useGT();
  return (
    <>
      {spans.map((span, index) => {
        switch (span.type) {
          case "bold":
            return <strong key={index}>{span.text}</strong>;
          case "italic":
            return <em key={index}>{span.text}</em>;
          case "code":
            return (
              <code key={index} className="rounded bg-muted px-1 text-xs">
                {span.text}
              </code>
            );
          case "strike":
            return <s key={index}>{span.text}</s>;
          case "link":
            return (
              <span key={index} className="text-primary underline">
                {span.text}
              </span>
            );
          case "imagePlaceholder":
            return (
              <span key={index} className="rounded bg-muted px-1 text-xs text-muted-foreground">
                {gt("[Image: {alt}]", { alt: span.alt })}
              </span>
            );
          default:
            return <span key={index}>{span.text}</span>;
        }
      })}
    </>
  );
}

function InlineText({ text }: { readonly text: string }) {
  return <InlineSpans spans={parseMarkdownMemoryInline(text)} />;
}

function BlockPreview({
  block,
  onToggleChecklist,
}: {
  readonly block: MarkdownMemoryBlock;
  readonly onToggleChecklist?: (blockId: string, lineIndex: number) => void;
}) {
  const gt = useGT();
  switch (block.kind) {
    case "frontmatter":
      return (
        <div className="rounded border border-border bg-muted/40 px-2 py-1">
          <span className="text-2xs text-muted-foreground">{gt("Front matter")}</span>
          <pre className="whitespace-pre-wrap text-xs text-muted-foreground">
            {block.raw.trim()}
          </pre>
        </div>
      );
    case "heading": {
      const text = block.raw.trim().replace(/^#{1,6}\s+/, "");
      const level = block.level ?? 1;
      const cls =
        level === 1
          ? "text-lg font-semibold"
          : level === 2
            ? "text-base font-semibold"
            : "text-sm font-semibold";
      return (
        <p className={cls}>
          <InlineText text={text} />
        </p>
      );
    }
    case "code":
      return (
        <pre className="overflow-x-auto rounded bg-muted px-2 py-1 text-xs">{block.raw.trim()}</pre>
      );
    case "table": {
      const table = parseMarkdownMemoryTable(block.raw);
      if (table === null) {
        return <pre className="text-xs">{block.raw}</pre>;
      }
      return (
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr>
              {table.headers.map((header, index) => (
                <th key={index} className="border border-border px-2 py-0.5 text-left font-medium">
                  <InlineText text={header} />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.map((row, rowIndex) => (
              <tr key={rowIndex}>
                {row.map((cell, cellIndex) => (
                  <td key={cellIndex} className="border border-border px-2 py-0.5">
                    <InlineText text={cell} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
    }
    case "list": {
      const items = parseMarkdownMemoryListItems(block.raw);
      return (
        <ul className="space-y-0.5 text-sm">
          {items.map((item) => (
            <li key={item.lineIndex} style={{ paddingLeft: `${item.indent * 4}px` }}>
              {item.checked !== undefined ? (
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={item.checked}
                    onChange={() => onToggleChecklist?.(block.id, item.lineIndex)}
                  />
                  <InlineText text={item.text} />
                </label>
              ) : (
                <span>
                  {/\d/.test(item.marker) ? `${item.marker} ` : "\u2022 "}
                  <InlineText text={item.text} />
                </span>
              )}
            </li>
          ))}
        </ul>
      );
    }
    case "blockquote":
      return (
        <blockquote className="border-l-2 border-border pl-2 text-sm text-muted-foreground">
          {block.raw
            .trim()
            .split(/\r?\n/)
            .map((line, index) => (
              <p key={index}>
                <InlineText text={line.replace(/^\s*>\s?/, "")} />
              </p>
            ))}
        </blockquote>
      );
    case "hr":
      return <hr className="border-border" />;
    case "html":
      return (
        <pre className="overflow-x-auto rounded bg-muted px-2 py-1 text-xs text-muted-foreground">
          {block.raw.trim()}
        </pre>
      );
    default:
      return (
        <p className="text-sm">
          <InlineText text={block.raw.trim()} />
        </p>
      );
  }
}

export function BotMemoryMarkdownEditor(props: {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly baselineMemory: string;
  readonly latestServerMemory: string | undefined;
  readonly onReloadLatest: (latest: string) => void;
  readonly disabled: boolean;
  readonly maxBytes: number;
}) {
  const { value, onChange, baselineMemory, latestServerMemory, onReloadLatest, disabled } = props;
  const gt = useGT();
  const [tab, setTab] = useState<EditorTab>("source");
  const [selectedBlockId, setSelectedBlockId] = useState<string | null>(null);
  // The document model is derived purely from the current value; parsing never
  // writes back, so switching tabs can never mutate the memory text.
  const doc = parseMarkdownMemoryDoc(value);
  const conflict = hasExternalMemoryConflict({
    baselineMemory,
    draftMemory: value,
    latestServerMemory,
  });

  const commitDoc = (next: typeof doc) => {
    onChange(serializeMarkdownMemoryDoc(next));
  };

  const appendSnippet = (snippet: string) => {
    const separator = value.length === 0 || value.endsWith("\n") ? "" : doc.lineEnding;
    onChange(value + separator + snippet.replace(/\n/g, doc.lineEnding));
  };

  const tabButton = (id: EditorTab, label: ReactNode) => (
    <Button
      type="button"
      size="sm"
      variant={tab === id ? "secondary" : "ghost"}
      onClick={() => setTab(id)}
    >
      {label}
    </Button>
  );

  return (
    <div className="space-y-2">
      <div className="flex items-center gap-1" role="tablist">
        {tabButton("source", <T>Source</T>)}
        {tabButton("blocks", <T>Blocks</T>)}
        {tabButton("preview", <T>Preview</T>)}
      </div>

      {conflict ? (
        <div
          role="alert"
          className="flex items-center justify-between gap-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5"
        >
          <p className="text-2xs text-destructive">
            <T>MEMORY.md changed outside this form.</T>
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              if (latestServerMemory !== undefined) onReloadLatest(latestServerMemory);
            }}
          >
            <T>Reload latest</T>
          </Button>
        </div>
      ) : null}

      {tab === "source" ? (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => appendSnippet("## Heading\n")}
            >
              <T>Heading</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => appendSnippet("- item\n")}
            >
              <T>Bullet</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => appendSnippet("- [ ] task\n")}
            >
              <T>Checklist</T>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => appendSnippet("```\n\n```\n")}
            >
              <T>Code</T>
            </Button>
          </div>
          <Textarea
            id="bot-memory"
            className="max-h-48 overflow-y-auto"
            placeholder={gt("Facts and lessons this bot keeps between runs.")}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
      ) : null}

      {tab === "blocks" ? (
        <div className="space-y-1.5">
          {doc.blocks.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>No content yet.</T>
            </p>
          ) : null}
          {doc.blocks.map((block, index) => (
            <div
              key={block.id}
              className={cn(
                "rounded border px-2 py-1",
                block.id === selectedBlockId ? "border-primary" : "border-border",
              )}
            >
              <div className="flex items-center justify-between gap-1">
                <button
                  type="button"
                  className="text-left text-2xs text-muted-foreground"
                  onClick={() => setSelectedBlockId(block.id === selectedBlockId ? null : block.id)}
                >
                  {block.kind}
                  {block.kind === "heading" ? ` h${block.level ?? 1}` : ""}
                </button>
                <div className="flex items-center gap-0.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled || index === 0}
                    aria-label={gt("Move up")}
                    onClick={() => commitDoc(moveMarkdownMemoryBlock(doc, block.id, "up"))}
                  >
                    ↑
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled || index === doc.blocks.length - 1}
                    aria-label={gt("Move down")}
                    onClick={() => commitDoc(moveMarkdownMemoryBlock(doc, block.id, "down"))}
                  >
                    ↓
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={disabled}
                    aria-label={gt("Remove block")}
                    onClick={() => commitDoc(removeMarkdownMemoryBlock(doc, block.id))}
                  >
                    ×
                  </Button>
                </div>
              </div>
              {block.kind === "list" ? (
                <div className="py-0.5">
                  <BlockPreview
                    block={block}
                    onToggleChecklist={(blockId, lineIndex) => {
                      if (blockId !== block.id) return;
                      commitDoc(
                        updateMarkdownMemoryBlock(
                          doc,
                          block.id,
                          toggleMarkdownChecklistLine(block.raw, lineIndex),
                        ),
                      );
                    }}
                  />
                </div>
              ) : (
                <p className="truncate text-2xs text-muted-foreground">{block.raw.trim()}</p>
              )}
              {block.id === selectedBlockId ? (
                <Textarea
                  className="mt-1 max-h-32 overflow-y-auto"
                  value={block.raw}
                  disabled={disabled}
                  onChange={(event) =>
                    commitDoc(updateMarkdownMemoryBlock(doc, block.id, event.target.value))
                  }
                />
              ) : null}
            </div>
          ))}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              const last = doc.blocks[doc.blocks.length - 1];
              commitDoc(
                insertMarkdownMemoryBlock(
                  doc,
                  `## ${gt("New section")}${doc.lineEnding}`,
                  last?.id,
                ),
              );
            }}
          >
            <T>+ Add section</T>
          </Button>
        </div>
      ) : null}

      {tab === "preview" ? (
        <div className="max-h-64 space-y-2 overflow-y-auto rounded border border-border px-3 py-2">
          {doc.blocks.length === 0 ? (
            <p className="text-2xs text-muted-foreground">
              <T>Nothing to preview.</T>
            </p>
          ) : null}
          {doc.blocks.map((block) => (
            <BlockPreview
              key={block.id}
              block={block}
              onToggleChecklist={(blockId, lineIndex) => {
                const target = doc.blocks.find((candidate) => candidate.id === blockId);
                if (target === undefined) return;
                commitDoc(
                  updateMarkdownMemoryBlock(
                    doc,
                    blockId,
                    toggleMarkdownChecklistLine(target.raw, lineIndex),
                  ),
                );
              }}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
