import { useGT } from "gt-react";
import { PlayIcon, WrapTextIcon, CheckIcon, CopyIcon } from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, { use, useEffect, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import type { DiffThemeName } from "../../lib/diffThemeName";
import { registerRendererPreCompactCleanupListener } from "../../lib/rendererIdleHeapCompaction";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "../../lib/incrementalHighlighting";
import {
  getSyntaxHighlighterPromise,
  readSyntaxHighlighterGeneration,
} from "../../lib/syntaxHighlighting";
import { cn } from "../../lib/utils";
import {
  hasSpecificPierreIconForFileName,
  syntheticFileNameForLanguageId,
} from "../../pierre-icons";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { HighlightedCodeLines } from "./HighlightedCodeLines";
import {
  createHighlightCacheKey,
  estimateHighlightedSize,
  extractFenceLanguage,
} from "./MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { PierreEntryIcon } from "./PierreEntryIcon";

const MAX_HIGHLIGHT_CACHE_ENTRIES = 120;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 8 * 1024 * 1024;
const IDLE_HIGHLIGHT_CACHE_ENTRIES = 16;
const IDLE_HIGHLIGHT_CACHE_MEMORY_BYTES = 1024 * 1024;

interface HighlightedCodeCacheEntry {
  readonly value: string;
  readonly approximateSize: number;
}

const highlightedCodeCacheEntries = new Map<string, HighlightedCodeCacheEntry>();
let highlightedCodeCacheBytes = 0;

function trimHighlightedCodeCache(maxEntries: number, maxMemoryBytes: number): void {
  while (
    (highlightedCodeCacheEntries.size > maxEntries || highlightedCodeCacheBytes > maxMemoryBytes) &&
    highlightedCodeCacheEntries.size > 0
  ) {
    const oldestKey = highlightedCodeCacheEntries.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestEntry = highlightedCodeCacheEntries.get(oldestKey);
    if (oldestEntry !== undefined) {
      highlightedCodeCacheBytes -= oldestEntry.approximateSize;
    }
    highlightedCodeCacheEntries.delete(oldestKey);
  }
}

const highlightedCodeCache = {
  get(key: string): string | null {
    const entry = highlightedCodeCacheEntries.get(key);
    if (entry === undefined) return null;
    highlightedCodeCacheEntries.delete(key);
    highlightedCodeCacheEntries.set(key, entry);
    return entry.value;
  },
  set(key: string, value: string, approximateSize: number): void {
    if (approximateSize > MAX_HIGHLIGHT_CACHE_MEMORY_BYTES) return;
    const existing = highlightedCodeCacheEntries.get(key);
    if (existing !== undefined) {
      highlightedCodeCacheBytes -= existing.approximateSize;
      highlightedCodeCacheEntries.delete(key);
    }
    trimHighlightedCodeCache(
      MAX_HIGHLIGHT_CACHE_ENTRIES - 1,
      Math.max(0, MAX_HIGHLIGHT_CACHE_MEMORY_BYTES - approximateSize),
    );
    highlightedCodeCacheEntries.set(key, { value, approximateSize });
    highlightedCodeCacheBytes += approximateSize;
  },
};

type IncrementalHighlighter = ReturnType<typeof createIncrementalHighlightedDocument>;

interface IncrementalHighlightSlot {
  readonly highlighter: unknown;
  readonly key: string;
  readonly highlight: IncrementalHighlighter;
}

const incrementalHighlightSlots = new WeakMap<object, IncrementalHighlightSlot>();

function disposeIncrementalSlot(slot: object): void {
  const existing = incrementalHighlightSlots.get(slot);
  if (existing === undefined) return;
  existing.highlight.dispose();
  incrementalHighlightSlots.delete(slot);
}

function getOrCreateIncrementalHighlight(
  slot: object,
  highlighter: Parameters<typeof createIncrementalHighlightedDocument>[0],
  language: string,
  themeName: DiffThemeName,
): IncrementalHighlighter {
  const key = `${language}\0${themeName}`;
  const existing = incrementalHighlightSlots.get(slot);
  if (existing !== undefined && existing.highlighter === highlighter && existing.key === key) {
    return existing.highlight;
  }
  if (existing !== undefined) {
    existing.highlight.dispose();
  }
  const highlight = createIncrementalHighlightedDocument(highlighter, language, themeName);
  const nextSlot: IncrementalHighlightSlot = { highlighter, key, highlight };
  incrementalHighlightSlots.set(slot, nextSlot);
  return highlight;
}

function hasActiveTextSelection(): boolean {
  if (typeof window === "undefined" || typeof window.getSelection !== "function") return false;
  const selection = window.getSelection();
  return selection !== null && !selection.isCollapsed;
}

registerRendererPreCompactCleanupListener(() => {
  // Trim oldest cached blocks while preserving recently viewed blocks and active mounted slots.
  trimHighlightedCodeCache(IDLE_HIGHLIGHT_CACHE_ENTRIES, IDLE_HIGHLIGHT_CACHE_MEMORY_BYTES);
});

const THREAD_FIND_IGNORE_PROPS = {
  "data-thread-find-ignore": "",
} as React.HTMLAttributes<HTMLDivElement>;

export function MarkdownCodeBlockFrame({
  as: Wrapper = "div",
  language,
  fenceTitle,
  theme,
  wrapped = true,
  title,
  actions,
  headerProps,
  children,
}: {
  as?: React.ElementType;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  wrapped?: boolean;
  title?: React.ReactNode;
  actions?: React.ReactNode;
  headerProps?: React.HTMLAttributes<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return (
    <Wrapper
      dir="ltr"
      className="chat-markdown-codeblock my-[0.65rem] text-start overflow-hidden rounded-lg border border-border/70 bg-secondary leading-snug dark:border-transparent dark:bg-input/32"
      data-language={language}
      data-wrap={wrapped ? "true" : "false"}
    >
      <div
        {...headerProps}
        className={cn(
          "chat-markdown-codeblock-header flex items-center justify-between gap-2 pt-1.5 pr-1.5 pb-0 pl-3 select-none",
          headerProps?.className,
        )}
      >
        {title ?? (
          <span className="inline-flex min-w-0 items-center gap-1.5 font-mono text-2xs">
            <MarkdownCodeBlockTitleContent
              fenceTitle={fenceTitle}
              language={language}
              theme={theme}
            />
          </span>
        )}
        {actions}
      </div>
      {children}
    </Wrapper>
  );
}

function MarkdownCodeBlockTitleContent({
  fenceTitle,
  language,
  theme,
}: {
  fenceTitle: string | null;
  language: string;
  theme: "light" | "dark";
}) {
  const gt = useGT();
  if (fenceTitle) {
    return (
      <>
        <PierreEntryIcon pathValue={fenceTitle} kind="file" theme={theme} className="size-3.5" />
        <span className="truncate">{fenceTitle}</span>
      </>
    );
  }

  const fileName = syntheticFileNameForLanguageId(language);
  if (!hasSpecificPierreIconForFileName(fileName)) {
    return <span className="truncate">{language}</span>;
  }
  return (
    <SharedTooltipTrigger
      label={language}
      render={
        <span
          className="inline-flex shrink-0 rounded-sm"
          aria-label={gt`Language: ${{ language }}`}
        />
      }
    >
      <PierreEntryIcon pathValue={fileName} kind="file" theme={theme} className="size-3.5" />
    </SharedTooltipTrigger>
  );
}

export function MarkdownCodeBlock({
  code,
  language,
  fenceTitle,
  theme,
  onRunShellCommand,
  isStreaming,
  viewToggle,
  canWrap = true,
  diagram = false,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  theme: "light" | "dark";
  onRunShellCommand?: ((command: string) => void) | undefined;
  isStreaming: boolean;
  viewToggle?: ReactNode;
  canWrap?: boolean;
  diagram?: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied: copied } = useCopyToClipboard({
    timeout: 1200,
    onError: (cause) =>
      reportMarkdownActionFailure(
        {
          operation: "copy-code-block",
          language,
          ...(fenceTitle ? { fenceTitle } : {}),
        },
        cause,
      ),
  });
  const defaultWrapped = useClientSettings((settings) => settings.wordWrap);
  const [wrapOverride, setWrapOverride] = useState<boolean | null>(null);
  const wrapped = wrapOverride ?? defaultWrapped;
  const wrapLabel = wrapped ? gt`Disable line wrap` : gt`Wrap lines`;
  const copyLabel = copied ? gt`Copied` : gt`Copy code`;
  const command = code.trim();
  const canRun =
    onRunShellCommand !== undefined &&
    !isStreaming &&
    /^(?:sh|bash|zsh|fish|shell|powershell|pwsh)$/.test(language) &&
    code.endsWith("\n") &&
    command.length > 0 &&
    !command.endsWith("\\") &&
    // Control and invisible format characters (bidi overrides, zero-width) can
    // make the rendered command differ from what the terminal would receive.
    !/[\p{Cc}\p{Cf}]/u.test(code.slice(0, -1));

  const handleCopy = () => copyToClipboard(code.endsWith("\n") ? code.slice(0, -1) : code);

  const copyButton = (
    <SharedTooltipTrigger
      label={copyLabel}
      render={
        <Button
          type="button"
          variant="ghost-muted"
          size="icon-xs"
          onClick={handleCopy}
          aria-label={copyLabel}
        />
      }
    >
      {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </SharedTooltipTrigger>
  );

  if (diagram) {
    return (
      <div className="my-[0.65rem] border border-transparent" data-language={language}>
        <div className="flex items-center justify-end gap-0.5 pt-1.5 pr-1.5 select-none">
          {viewToggle}
          {copyButton}
        </div>
        {children}
      </div>
    );
  }

  return (
    <MarkdownCodeBlockFrame
      language={language}
      fenceTitle={fenceTitle}
      theme={theme}
      wrapped={canWrap && wrapped}
      headerProps={THREAD_FIND_IGNORE_PROPS}
      actions={
        <span
          className="flex items-center gap-0.5"
          role="toolbar"
          aria-label={gt`Code block actions`}
        >
          {canWrap ? (
            <SharedTooltipTrigger
              label={wrapLabel}
              render={
                <Button
                  type="button"
                  variant={wrapped ? "secondary" : "ghost-muted"}
                  size="icon-xs"
                  aria-pressed={wrapped}
                  onClick={() => setWrapOverride(!wrapped)}
                  aria-label={wrapLabel}
                />
              }
            >
              <WrapTextIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {canRun ? (
            <SharedTooltipTrigger
              label={gt`Run in terminal`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  onClick={() => onRunShellCommand(command)}
                  aria-label={gt`Run in terminal`}
                />
              }
            >
              <PlayIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {viewToggle}
          {copyButton}
        </span>
      }
    >
      {children}
    </MarkdownCodeBlockFrame>
  );
}

interface SuspenseShikiCodeBlockProps {
  className: string | undefined;
  code: string;
  themeName: DiffThemeName;
  isStreaming: boolean;
}

export function SuspenseShikiCodeBlock({
  className,
  code,
  themeName,
  isStreaming,
}: SuspenseShikiCodeBlockProps) {
  const [hasStreamed, setHasStreamed] = useState(isStreaming);
  if (isStreaming && !hasStreamed) setHasStreamed(true);
  const language = extractFenceLanguage(className);
  const cacheKey = createHighlightCacheKey(code, language, themeName);
  // Keep line-by-line nodes across completion only if the reader actively has a text selection
  // that switching to cached HTML could clear; otherwise freeze into static HTML immediately.
  const preserveLines = isStreaming || (hasStreamed && hasActiveTextSelection());
  const cachedHighlightedHtml = !preserveLines ? highlightedCodeCache.get(cacheKey) : null;

  if (cachedHighlightedHtml != null) {
    return (
      <div
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: cachedHighlightedHtml }}
      />
    );
  }

  return (
    <UncachedShikiCodeBlock
      code={code}
      language={language}
      themeName={themeName}
      cacheKey={cacheKey}
      isStreaming={isStreaming}
      preserveLines={preserveLines}
    />
  );
}

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
  preserveLines: boolean;
}

function UncachedShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
  preserveLines,
}: UncachedShikiCodeBlockProps) {
  const highlighterGeneration = readSyntaxHighlighterGeneration();
  const highlighter = use(getSyntaxHighlighterPromise(language, highlighterGeneration));
  const [slot] = useState(() => ({}));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental Shiki tokenizer once the fence closes
  useEffect(() => {
    if (!preserveLines) {
      disposeIncrementalSlot(slot);
    }
  }, [preserveLines, slot]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental Shiki tokenizer on unmount
  useEffect(() => () => disposeIncrementalSlot(slot), [slot]);
  const incrementalHighlight = preserveLines
    ? getOrCreateIncrementalHighlight(slot, highlighter, language, themeName)
    : null;
  const highlighted = (() => {
    const result = (() => {
      try {
        if (incrementalHighlight) return incrementalHighlight(code);
        return preserveLines
          ? highlightCodeToHast(highlighter, code, language, themeName)
          : highlighter.codeToHtml(code, { lang: language, theme: themeName });
      } catch (error) {
        console.warn(
          `Code highlighting failed for language "${language}", falling back to plain text.`,
          error instanceof Error ? error.message : error,
        );
        return preserveLines
          ? highlightCodeToHast(highlighter, code, "text", themeName)
          : highlighter.codeToHtml(code, { lang: "text", theme: themeName });
      }
    })();
    // A finished block is cached for the next mount; a streaming one is still changing.
    if (!isStreaming) {
      const highlightedHtml = typeof result === "string" ? result : toHtml(result);
      highlightedCodeCache.set(
        cacheKey,
        highlightedHtml,
        estimateHighlightedSize(highlightedHtml, cacheKey),
      );
    }
    return result;
  })();

  return typeof highlighted === "string" ? (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: highlighted }} />
  ) : (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={highlighted} />
    </div>
  );
}
