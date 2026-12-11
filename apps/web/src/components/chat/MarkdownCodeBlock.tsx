import {
  tokensToHtml,
  type DiffsHighlighter,
  type DiffsStreamTokenizer,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";
import { useGT } from "gt-react";
import { PlayIcon, WrapTextIcon, CheckIcon, CopyIcon } from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, { startTransition, use, useEffect, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import type { DiffThemeName } from "../../lib/diffRendering";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
} from "../../lib/incrementalHighlighting";
import { LRUCache } from "../../lib/lruCache";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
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
  highlighterLanguageOf,
} from "./MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./markdownActionFailure";
import { PierreEntryIcon } from "./PierreEntryIcon";

const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;
const ASYNC_HIGHLIGHT_CHAR_THRESHOLD = 4_000;
const ASYNC_HIGHLIGHT_LINE_THRESHOLD = 80;
const ASYNC_HIGHLIGHT_CHUNK_LINES = 120;
const ASYNC_HIGHLIGHT_CHUNK_CHARS = 12_000;
const ASYNC_HIGHLIGHT_ROOT_MARGIN = "600px";

const highlightedCodeCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

function isLargeCodeBlock(code: string): boolean {
  if (code.length > ASYNC_HIGHLIGHT_CHAR_THRESHOLD) return true;
  let lines = 1;
  let index = -1;
  while ((index = code.indexOf("\n", index + 1)) !== -1) {
    lines += 1;
    if (lines > ASYNC_HIGHLIGHT_LINE_THRESHOLD) return true;
  }
  return false;
}

function nextHighlightChunkEnd(code: string, start: number): number {
  const maxEnd = Math.min(code.length, start + ASYNC_HIGHLIGHT_CHUNK_CHARS);
  let lines = 0;
  let cursor = start;
  while (cursor < maxEnd) {
    const newline = code.indexOf("\n", cursor);
    if (newline === -1 || newline >= maxEnd) {
      return maxEnd === code.length ? code.length : cursor > start ? cursor : maxEnd;
    }
    cursor = newline + 1;
    lines += 1;
    if (lines >= ASYNC_HIGHLIGHT_CHUNK_LINES) {
      return cursor;
    }
  }
  return cursor;
}

function appendTokensToLines(
  tokens: readonly ThemedToken[],
  lines: ThemedToken[][],
  currentLine: ThemedToken[],
): ThemedToken[] {
  let line = currentLine;
  for (const token of tokens) {
    if (token.content === "\n") {
      lines.push(line);
      line = [];
    } else {
      line.push(token);
    }
  }
  return line;
}

function highlightCodeToHtmlFallback(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  themeName: DiffThemeName,
): string {
  try {
    return highlighter.codeToHtml(code, { lang: language, theme: themeName });
  } catch (error) {
    console.warn(
      `Code highlighting failed for language "${language}", falling back to plain text.`,
      error instanceof Error ? error.message : error,
    );
    return highlighter.codeToHtml(code, { lang: "text", theme: themeName });
  }
}

function scheduleDeferredCodeHighlight({
  container,
  code,
  language,
  themeName,
  cacheKey,
  onComplete,
}: {
  container: HTMLDivElement | null;
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  onComplete: (html: string) => void;
}): () => void {
  let cancelled = false;
  let started = false;
  let frame: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let observer: IntersectionObserver | undefined;
  let tokenizer: DiffsStreamTokenizer | undefined;
  let tokenizerDisposed = false;

  const disposeTokenizer = () => {
    if (tokenizer === undefined || tokenizerDisposed) return;
    tokenizerDisposed = true;
    tokenizer.dispose();
    tokenizer = undefined;
  };

  const scheduleAfterPaint = (callback: () => void) => {
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (cancelled) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (!cancelled) callback();
      }, 0);
    });
  };

  const scheduleNextMacrotask = (callback: () => void) => {
    timer = setTimeout(() => {
      timer = undefined;
      if (!cancelled) callback();
    }, 0);
  };

  const finish = (html: string) => {
    if (cancelled) return;
    highlightedCodeCache.set(cacheKey, html, estimateHighlightedSize(html, cacheKey));
    startTransition(() => {
      onComplete(html);
    });
  };

  const startHighlighting = () => {
    if (cancelled || started) return;
    started = true;
    observer?.disconnect();
    observer = undefined;

    const cached = highlightedCodeCache.get(cacheKey);
    if (cached != null) {
      scheduleNextMacrotask(() => {
        startTransition(() => {
          onComplete(cached);
        });
      });
      return;
    }

    void getSyntaxHighlighterPromise(language).then(
      (highlighter) => {
        if (cancelled) return;
        // ANSI and CRLF inputs need the full-source normalization path.
        if (language === "ansi" || code.includes("\r")) {
          scheduleAfterPaint(() => {
            finish(highlightCodeToHtmlFallback(highlighter, code, language, themeName));
          });
          return;
        }

        const options = { lang: language, theme: themeName };
        let shell: TokensResult;
        try {
          shell = highlighter.codeToTokens("", options);
          tokenizer = highlighter.createStreamTokenizer(options);
          tokenizerDisposed = false;
        } catch (error) {
          console.warn(
            `Code highlighting failed for language "${language}", falling back to plain text.`,
            error instanceof Error ? error.message : error,
          );
          scheduleAfterPaint(() => {
            finish(highlighter.codeToHtml(code, { lang: "text", theme: themeName }));
          });
          return;
        }

        const activeTokenizer = tokenizer;
        const lines: ThemedToken[][] = [];
        let currentLine: ThemedToken[] = [];
        let offset = 0;

        const runChunk = async () => {
          if (cancelled) return;
          const nextOffset = nextHighlightChunkEnd(code, offset);
          try {
            const update = await activeTokenizer.enqueue(code.slice(offset, nextOffset));
            if (cancelled) return;
            currentLine = appendTokensToLines(update.stable, lines, currentLine);
            offset = nextOffset;
            if (offset < code.length) {
              scheduleNextMacrotask(() => {
                void runChunk();
              });
              return;
            }
            const closed = activeTokenizer.close();
            currentLine = appendTokensToLines(closed.stable, lines, currentLine);
            lines.push(currentLine);
            disposeTokenizer();
            const html = tokensToHtml(
              code,
              { ...shell, tokens: lines },
              options,
              highlighter.name === "highlights",
            );
            finish(html);
          } catch (error) {
            disposeTokenizer();
            if (cancelled) return;
            console.warn(
              `Code highlighting failed for language "${language}", falling back to plain text.`,
              error instanceof Error ? error.message : error,
            );
            finish(highlighter.codeToHtml(code, { lang: "text", theme: themeName }));
          }
        };

        scheduleAfterPaint(() => {
          void runChunk();
        });
      },
      () => {},
    );
  };

  const Observer =
    container?.ownerDocument.defaultView?.IntersectionObserver ??
    (typeof IntersectionObserver === "function" ? IntersectionObserver : undefined);

  if (container && Observer) {
    observer = new Observer(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          startHighlighting();
        }
      },
      { rootMargin: ASYNC_HIGHLIGHT_ROOT_MARGIN },
    );
    observer.observe(container);
  } else {
    startHighlighting();
  }

  return () => {
    cancelled = true;
    observer?.disconnect();
    observer = undefined;
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
    disposeTokenizer();
  };
}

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
  const language = highlighterLanguageOf(extractFenceLanguage(className));
  const cacheKey = createHighlightCacheKey(code, language, themeName);
  // Once lines are mounted individually, keep that renderer when streaming
  // finishes so switching to cached HTML cannot clear an existing selection.
  const cachedHighlightedHtml =
    !isStreaming && !hasStreamed ? highlightedCodeCache.get(cacheKey) : null;

  if (cachedHighlightedHtml != null) {
    return (
      <div
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: cachedHighlightedHtml }}
      />
    );
  }

  if (!isStreaming && !hasStreamed && isLargeCodeBlock(code)) {
    return (
      <DeferredShikiCodeBlock
        code={code}
        language={language}
        themeName={themeName}
        cacheKey={cacheKey}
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
      preserveLines={isStreaming || hasStreamed}
    />
  );
}

function DeferredShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
}: {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [highlighted, setHighlighted] = useState<{
    code: string;
    cacheKey: string;
    html: string;
  } | null>(null);
  // Keep previous tokens for the same code while a theme change highlights in the background.
  const highlightedHtml = highlighted?.code === code ? highlighted.html : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- highlights large uncached code blocks incrementally after paint once near the viewport
  useEffect(
    () =>
      scheduleDeferredCodeHighlight({
        container: containerRef.current,
        code,
        language,
        themeName,
        cacheKey,
        onComplete: (html) => setHighlighted({ code, cacheKey, html }),
      }),
    [cacheKey, code, language, themeName],
  );

  if (highlightedHtml != null) {
    return (
      <div
        ref={containerRef}
        className="chat-markdown-shiki"
        dangerouslySetInnerHTML={{ __html: highlightedHtml }}
      />
    );
  }

  return (
    <div ref={containerRef} className="chat-markdown-shiki">
      <pre className="diffs" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </div>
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
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const incrementalHighlight = preserveLines
    ? createIncrementalHighlightedDocument(highlighter, language, themeName)
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the incremental Shiki highlighter when it is replaced or the block unmounts
  useEffect(() => () => incrementalHighlight?.dispose(), [incrementalHighlight]);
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
