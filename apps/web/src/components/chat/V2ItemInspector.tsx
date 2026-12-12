import type { DiffsStreamTokenizer } from "@pierre/diffs";
import { T, Var, useGT } from "gt-react";
import type { ToolCallDiffTarget } from "../../diffPanelStore";
import type {
  EnvironmentId,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2TurnItem,
  ScopedThreadRef,
} from "@t3tools/contracts";
import {
  fileReadExcerpt,
  fileSearchFailureText,
  isJsonToolText,
  toolArgumentLanguage,
  toolCallLines,
  turnItemDetailRevision,
  turnItemNeedsDetailFetch,
  turnItemOutputImages,
  turnItemOutputText,
} from "@t3tools/client-runtime/work-log/item-detail";
import { formatDiffCount } from "@t3tools/client-runtime/diff-count";
import { ExternalLinkIcon } from "lucide-react";
import {
  Fragment,
  memo,
  type ReactNode,
  startTransition,
  Suspense,
  use,
  useDeferredValue,
  useRef,
  useState,
} from "react";

import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { isElectron } from "../../env";
import { useClientSettings } from "../../hooks/useSettings";
import { useRenderedAppearance } from "../../hooks/useTheme";
import { cn } from "../../lib/utils";
import { useDiffThemeName } from "../../lib/diffRendering";
import { observeIntersection } from "../../lib/observeIntersection";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { useTurnItemDetail } from "../../state/queries";
import { Button } from "../ui/button";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileReadResult } from "./FileReadResult";
import { FileSearchResults } from "./FileSearchResults";
import { CommandOutputPanel, useCommandOutputStreaming } from "./CommandOutputPanel";
import { resolveExternalWebLinkHref } from "./externalLinkContextMenu";
import type { ExpandedImagePreview } from "./ExpandedImagePreview";
import { ShellCommandBlock } from "./ShellCommandBlock";
import type { TurnItemSource } from "./timelineRowContext";
import {
  fileChangeInspectorPaths,
  fileReadNotFoundText,
  fileSearchInspectorShowsPattern,
  labelNamesFile,
} from "./V2ItemInspector.logic";

interface V2ItemInspectorProps {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly cwd?: string | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly onOpenToolDiff?: ((target: ToolCallDiffTarget) => void) | undefined;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
  readonly rowLabel?: string | undefined;
}

type StructuredSyntaxLanguage = "json" | "typescript" | "html";

const MAX_WRAP_POINT_CHARS = 2_000;
const MAX_TOKENIZE_LINE_LENGTH = 1_000;
const MAX_SYNTAX_HIGHLIGHT_CHARS = 24_000;
const MAX_SYNTAX_HIGHLIGHT_LINES = 400;
const CHUNKED_VALUE_LINE_THRESHOLD = 120;
const CHUNKED_VALUE_CHAR_THRESHOLD = 24_000;
const STRUCTURED_CHUNK_MAX_LINES = 60;
const STRUCTURED_CHUNK_MAX_CHARS = 4_000;
const INITIAL_VISIBLE_CHUNKS = 2;
const CHUNKS_PER_REVEAL = 2;
const CHUNK_REVEAL_MARGIN_PX = 240;

function countLinesUpTo(text: string, limit: number): number {
  let lines = 1;
  let index = text.indexOf("\n");
  while (index !== -1 && lines <= limit) {
    lines += 1;
    index = text.indexOf("\n", index + 1);
  }
  return lines;
}

interface StructuredChunk {
  readonly offset: number;
  readonly text: string;
}

function splitTextIntoChunks(text: string): ReadonlyArray<StructuredChunk> {
  const chunks: StructuredChunk[] = [];
  let start = 0;
  let cursor = 0;
  let linesInChunk = 0;
  // Reused while cutting one long line so its end is found once, not once per cut.
  let lineEnd = 0;

  while (cursor < text.length) {
    if (lineEnd <= cursor) {
      const newline = text.indexOf("\n", cursor);
      lineEnd = newline === -1 ? text.length : newline + 1;
    }
    const lineLength = lineEnd - cursor;

    if (cursor > start && lineEnd - start > STRUCTURED_CHUNK_MAX_CHARS) {
      chunks.push({ offset: start, text: text.slice(start, cursor) });
      start = cursor;
      linesInChunk = 0;
      continue;
    }

    if (lineLength > STRUCTURED_CHUNK_MAX_CHARS) {
      let cut = start + STRUCTURED_CHUNK_MAX_CHARS;
      const code = text.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff && cut > start + 1) {
        cut -= 1;
      }
      chunks.push({ offset: start, text: text.slice(start, cut) });
      start = cut;
      cursor = cut;
      linesInChunk = 0;
      continue;
    }

    cursor = lineEnd;
    linesInChunk += 1;
    if (linesInChunk >= STRUCTURED_CHUNK_MAX_LINES) {
      chunks.push({ offset: start, text: text.slice(start, cursor) });
      start = cursor;
      linesInChunk = 0;
    }
  }

  if (start < text.length) {
    chunks.push({ offset: start, text: text.slice(start) });
  }
  return chunks;
}

function jsonWithWrapPoints(text: string): ReactNode {
  if (!/[,:]/u.test(text)) return text;
  const parts: ReactNode[] = [];
  let start = 0;
  for (const { index } of text.matchAll(/[,:](?!\s)/gu)) {
    const end = index + 1;
    parts.push(text.slice(start, end), <wbr key={end} />);
    start = end;
  }
  parts.push(text.slice(start));
  return parts;
}

function SyntaxTokens({
  text,
  language,
  wrapJson = false,
}: {
  readonly text: string;
  readonly language: StructuredSyntaxLanguage;
  readonly wrapJson?: boolean;
}) {
  const diffThemeName = useDiffThemeName(useRenderedAppearance());
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { tokens } = highlighter.codeToTokens(text, {
    lang: language,
    theme: diffThemeName,
    tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
  });
  return tokens.flatMap((line, lineIndex) => [
    lineIndex > 0 ? "\n" : "",
    ...line.map((token) => {
      const content = wrapJson ? jsonWithWrapPoints(token.content) : token.content;
      if (token.color) {
        return (
          <span key={token.offset} style={{ color: token.color }}>
            {content}
          </span>
        );
      }
      return wrapJson ? <Fragment key={token.offset}>{content}</Fragment> : token.content;
    }),
  ]);
}

interface StructuredToken {
  readonly offset: number;
  readonly content: string;
  readonly color: string | undefined;
}

interface HighlightedStructuredChunks {
  readonly text: string;
  readonly language: StructuredSyntaxLanguage;
  readonly theme: string;
  readonly chunks: ReadonlyArray<ReadonlyArray<StructuredToken> | undefined>;
}

const StructuredChunkView = memo(function StructuredChunkView({
  text,
  tokens,
}: {
  readonly text: string;
  readonly tokens: ReadonlyArray<StructuredToken> | undefined;
}) {
  if (!tokens) return text;
  return tokens.map((token) =>
    token.color ? (
      <span key={token.offset} style={{ color: token.color }}>
        {token.content}
      </span>
    ) : (
      token.content
    ),
  );
});

function ChunkedStructuredValue({
  text,
  language,
  className,
}: {
  readonly text: string;
  readonly language: StructuredSyntaxLanguage | undefined;
  readonly className: string;
}) {
  const diffThemeName = useDiffThemeName(useRenderedAppearance());
  const [revealed, setRevealed] = useState(() => ({ text, count: INITIAL_VISIBLE_CHUNKS }));
  const [highlight, setHighlight] = useState<HighlightedStructuredChunks>();
  const requestedChunksRef = useRef(INITIAL_VISIBLE_CHUNKS);
  const scheduleHighlightRef = useRef<(() => void) | null>(null);

  const chunks = splitTextIntoChunks(text);
  const visibleCount = Math.min(
    chunks.length,
    revealed.text === text ? revealed.count : INITIAL_VISIBLE_CHUNKS,
  );
  const hasMore = visibleCount < chunks.length;
  const highlightedChunks =
    language &&
    highlight?.text === text &&
    highlight.language === language &&
    highlight.theme === diffThemeName
      ? highlight.chunks
      : undefined;

  function revealMore() {
    const targetCount = Math.min(chunks.length, visibleCount + CHUNKS_PER_REVEAL);
    requestedChunksRef.current = Math.max(requestedChunksRef.current, targetCount);
    scheduleHighlightRef.current?.();
    startTransition(() => {
      setRevealed((current) => {
        const base = current.text === text ? current.count : INITIAL_VISIBLE_CHUNKS;
        const next = Math.max(base, targetCount);
        return current.text === text && next === current.count ? current : { text, count: next };
      });
    });
  }

  function attachViewport(root: HTMLPreElement | null) {
    if (!root || !language) return;
    requestedChunksRef.current = Math.min(chunks.length, INITIAL_VISIBLE_CHUNKS);
    const resolved: Array<ReadonlyArray<StructuredToken> | undefined> = [];
    let tokenizedCount = 0;
    let frame: number | undefined;
    let tokenizer: DiffsStreamTokenizer | undefined;
    let stopped = false;

    function stop() {
      if (stopped) return;
      stopped = true;
      scheduleHighlightRef.current = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      tokenizer?.dispose();
    }

    function schedule() {
      const activeTokenizer = tokenizer;
      if (
        stopped ||
        !activeTokenizer ||
        frame !== undefined ||
        tokenizedCount >= requestedChunksRef.current ||
        tokenizedCount >= chunks.length
      ) {
        return;
      }
      frame = requestAnimationFrame(() => {
        void highlightNextChunk(activeTokenizer);
      });
    }

    async function highlightNextChunk(activeTokenizer: DiffsStreamTokenizer) {
      const chunkIndex = tokenizedCount;
      const chunk = chunks[chunkIndex];
      if (chunk === undefined) {
        stop();
        return;
      }
      try {
        const endsWithNewline = chunk.text.endsWith("\n");
        const update = await activeTokenizer.enqueue(
          endsWithNewline ? chunk.text : `${chunk.text}\n`,
        );
        if (stopped) return;
        const stable =
          !endsWithNewline && update.stable.at(-1)?.content === "\n"
            ? update.stable.slice(0, -1)
            : update.stable;
        let offset = 0;
        let rebuilt = "";
        const chunkTokens: StructuredToken[] = [];
        for (const token of stable) {
          chunkTokens.push({ offset, content: token.content, color: token.color });
          offset += token.content.length;
          rebuilt += token.content;
        }
        resolved.push(rebuilt === chunk.text ? chunkTokens : undefined);
        tokenizedCount = chunkIndex + 1;
        const next: HighlightedStructuredChunks = {
          text,
          language: language!,
          theme: diffThemeName,
          chunks: resolved.slice(),
        };
        startTransition(() => setHighlight(next));
        if (tokenizedCount >= chunks.length) {
          stop();
          return;
        }
      } catch {
        stop();
        return;
      }
      frame = undefined;
      schedule();
    }

    scheduleHighlightRef.current = schedule;
    void getSyntaxHighlighterPromise(language)
      .then((highlighter) => {
        if (stopped) return;
        tokenizer = highlighter.createStreamTokenizer({
          lang: language,
          theme: diffThemeName,
          tokenizeMaxLineLength: MAX_TOKENIZE_LINE_LENGTH,
        });
        schedule();
      })
      .catch(stop);
    return stop;
  }

  function attachSentinel(node: HTMLSpanElement | null) {
    const root = node?.parentElement;
    if (!node || !root) return;
    return observeIntersection(
      node,
      (entry) => {
        if (entry.isIntersecting) revealMore();
      },
      { root, rootMargin: `0px 0px ${CHUNK_REVEAL_MARGIN_PX}px 0px` },
    );
  }

  return (
    <pre
      ref={attachViewport}
      className={className}
      onScroll={
        hasMore
          ? (event) => {
              const element = event.currentTarget;
              if (
                element.scrollHeight - element.scrollTop - element.clientHeight <=
                CHUNK_REVEAL_MARGIN_PX
              ) {
                revealMore();
              }
            }
          : undefined
      }
    >
      {chunks.slice(0, visibleCount).map((chunk, index) => (
        <StructuredChunkView
          key={chunk.offset}
          text={chunk.text}
          tokens={highlightedChunks?.[index]}
        />
      ))}
      {hasMore ? (
        <span key={visibleCount} ref={attachSentinel} aria-hidden className="block h-px" />
      ) : null}
    </pre>
  );
}

const monoClassName =
  "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed whitespace-pre-wrap break-words select-text";

function StructuredValue({
  value,
  highlightJson = false,
  language,
  inline = false,
}: {
  readonly value: unknown;
  readonly highlightJson?: boolean;
  readonly language?: StructuredSyntaxLanguage;
  readonly inline?: boolean;
}) {
  const showSyntax = useDeferredValue(true, false);
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return null;
  const lineCount = countLinesUpTo(text, MAX_SYNTAX_HIGHLIGHT_LINES);
  const isSingleMinifiedLine = lineCount === 1 && text.length > MAX_TOKENIZE_LINE_LENGTH;
  const withinHighlightBudget =
    !isSingleMinifiedLine &&
    text.length <= MAX_SYNTAX_HIGHLIGHT_CHARS &&
    lineCount <= MAX_SYNTAX_HIGHLIGHT_LINES;
  const syntax = withinHighlightBudget
    ? (language ?? (highlightJson && isJsonToolText(text) ? "json" : undefined))
    : undefined;
  const useWrapPoints = syntax === "json" && text.length <= MAX_WRAP_POINT_CHARS;
  const wrapAnywhere = !useWrapPoints && text.length > MAX_WRAP_POINT_CHARS;

  if (
    !inline &&
    (lineCount > CHUNKED_VALUE_LINE_THRESHOLD || text.length > CHUNKED_VALUE_CHAR_THRESHOLD)
  ) {
    return (
      <ChunkedStructuredValue
        text={text}
        language={syntax}
        className={cn(
          "max-h-80 overflow-auto text-muted-foreground",
          wrapAnywhere && "wrap-anywhere",
          monoClassName,
        )}
      />
    );
  }

  const Tag = inline ? "span" : "pre";
  return (
    <Tag
      className={
        inline
          ? wrapAnywhere
            ? "wrap-anywhere"
            : undefined
          : cn(
              "max-h-80 overflow-auto text-muted-foreground",
              wrapAnywhere && "wrap-anywhere",
              monoClassName,
            )
      }
    >
      {syntax && showSyntax ? (
        <RenderErrorBoundary fallback={text}>
          <Suspense fallback={text}>
            <SyntaxTokens text={text} language={syntax} wrapJson={useWrapPoints} />
          </Suspense>
        </RenderErrorBoundary>
      ) : (
        text
      )}
    </Tag>
  );
}

function useFetchedTurnItem(
  projectedItem: OrchestrationV2ProjectedTurnItem,
  environmentId: EnvironmentId,
  source: TurnItemSource | undefined,
  skip = false,
) {
  const gt = useGT();
  const wireItem = projectedItem.item;
  const fetches = !skip && turnItemNeedsDetailFetch(wireItem);
  const detail = useTurnItemDetail(
    fetches
      ? {
          environmentId,
          threadId: projectedItem.sourceThreadId,
          itemId: projectedItem.sourceItemId,
          revision: turnItemDetailRevision(wireItem),
        }
      : null,
    source?.detail,
  );
  const fetchedItem = detail.data?.item;
  const item = fetchedItem?.type === wireItem.type ? fetchedItem : wireItem;
  return {
    item,
    output: {
      output: turnItemOutputText(item),
      images: turnItemOutputImages(item),
      environmentId,
      pending: item === wireItem && detail.isPending,
      error:
        item !== wireItem
          ? null
          : detail.data?.item === null
            ? gt`Output is no longer available.`
            : detail.error,
      empty: fetches && item !== wireItem,
    },
  };
}

interface ToolOutputState {
  readonly output: string | null;
  readonly images: ReturnType<typeof turnItemOutputImages>;
  readonly environmentId: EnvironmentId;
  readonly pending: boolean;
  readonly error: string | null;
  readonly empty: boolean;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
}

function ToolOutputImages(props: ToolOutputState) {
  const gt = useGT();
  return props.images.map((resource) => (
    <ChatMarkdownAssetImage
      key={resource.index}
      environmentId={props.environmentId}
      resource={resource}
      alt={gt`Tool output image`}
      maxHeightRem={16}
      onImageExpand={props.onImageExpand}
    />
  ));
}

export function TurnItemDetailStatus(props: {
  readonly pending: boolean;
  readonly error: string | null;
  readonly unavailable?: boolean;
}) {
  const gt = useGT();
  if (props.pending) {
    return (
      <div className="text-muted-foreground text-xs italic">
        <T>Loading output…</T>
      </div>
    );
  }
  if (props.unavailable) {
    return (
      <div className="text-muted-foreground text-xs italic">
        {gt`Output is no longer available.`}
      </div>
    );
  }
  if (props.error) {
    return (
      <div className="text-destructive text-xs">
        <T>
          Couldn&apos;t load output: <Var>{props.error}</Var>
        </T>
      </div>
    );
  }
  return null;
}

function ToolOutput(props: ToolOutputState) {
  return props.output ? (
    <StructuredValue value={props.output} highlightJson />
  ) : props.pending ? (
    <div className="text-muted-foreground italic">
      <T>Loading output…</T>
    </div>
  ) : props.error ? (
    <div className="text-destructive">
      <T>
        Couldn&apos;t load output: <Var>{props.error}</Var>
      </T>
    </div>
  ) : props.empty && props.images.length === 0 ? (
    <div className="text-muted-foreground italic">
      <T>No output.</T>
    </div>
  ) : null;
}

export function FetchedToolOutput(props: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly environmentId: EnvironmentId;
  readonly fileRead: boolean;
  readonly cwd: string | undefined;
  readonly workspaceRoot: string | undefined;
  readonly fallbackBody: ReactNode;
  readonly onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  readonly source?: TurnItemSource | undefined;
  readonly showsViewedImage?: boolean;
}) {
  const { item, output } = useFetchedTurnItem(
    props.projectedItem,
    props.environmentId,
    props.source,
  );
  const excerpt =
    props.fileRead && !props.showsViewedImage && output.images.length === 0
      ? fileReadExcerpt(item)
      : null;
  if (excerpt) return <FileReadResult excerpt={excerpt} workspaceRoot={props.workspaceRoot} />;

  const missingFile = props.fileRead ? fileReadNotFoundText(item, output.output, props.cwd) : null;
  if (missingFile && output.images.length === 0) {
    return <p className={cn(monoClassName, "wrap-anywhere text-destructive")}>{missingFile}</p>;
  }

  const showFallback = !(props.fileRead && item.status === "failed" && output.pending);
  return (
    <>
      {showFallback ? props.fallbackBody : null}
      <div className={cn("mt-1.5 space-y-1.5", monoClassName)}>
        <ToolOutputImages {...output} onImageExpand={props.onImageExpand} />
        <ToolOutput
          {...output}
          empty={output.empty && !props.showsViewedImage}
          onImageExpand={props.onImageExpand}
        />
      </div>
    </>
  );
}

function WebSearchResultLink(props: {
  readonly href: string;
  readonly threadRef: ScopedThreadRef;
  readonly children: ReactNode;
}) {
  const openLink = useOpenLink(props.threadRef);
  // Subscribe so the synchronous _blank decision sees hydrated settings, as ChatMarkdown does.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  return (
    <a
      href={props.href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-1 font-medium text-foreground hover:underline"
      onClick={(event) => {
        if (
          resolveLinkTarget({
            url: props.href,
            event,
            preference: linkTargetPreference,
            canOpenInApp: canOpenLinksInApp(props.threadRef),
          }) !== "app" &&
          // Chromium downloads Alt-clicked links, so desktop sends them to the system browser itself.
          !(isElectron && event.altKey)
        ) {
          return;
        }
        event.preventDefault();
        void openLink(props.href, { event }).catch(console.error);
      }}
    >
      {props.children}
      <ExternalLinkIcon className="size-3" />
    </a>
  );
}

function ToolCallBody(
  props: ToolOutputState & {
    readonly command?: string;
    readonly args?: unknown;
    readonly tool?: Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    readonly exitCode?: number | undefined;
    /** Replaces fetched output. */
    readonly outputSlot?: ReactNode;
  },
) {
  const call = toolCallLines({ command: props.command, args: props.args });
  return (
    <div className={cn("space-y-1.5", monoClassName)}>
      <ToolOutputImages {...props} />
      {call.command ? <ShellCommandBlock command={call.command} /> : null}
      {call.args ? (
        <div className="text-foreground/85">
          {call.args.map((argument) => {
            const { key, text, inlineJson } = argument;
            const language = toolArgumentLanguage(argument, props.tool);
            return (
              <div key={key}>
                <span className="text-muted-foreground">{key} </span>
                {language ? (
                  <StructuredValue value={text} language={language} inline={inlineJson} />
                ) : (
                  text
                )}
              </div>
            );
          })}
        </div>
      ) : null}
      {call.argsText ? <StructuredValue value={call.argsText} highlightJson /> : null}
      {props.outputSlot ?? <ToolOutput {...props} />}
      {props.exitCode !== undefined && props.exitCode !== 0 ? (
        <div className="text-destructive">
          <T>
            exit <Var>{props.exitCode}</Var>
          </T>
        </div>
      ) : null}
    </div>
  );
}

export const V2ItemInspector = memo(function V2ItemInspector(props: V2ItemInspectorProps) {
  const gt = useGT();
  // Command rows stream their output, including the final output, from the server.
  const environmentStreamsOutput = useCommandOutputStreaming(props.environmentId);
  const streamsOutput =
    (props.source === undefined
      ? environmentStreamsOutput
      : props.source.commandOutput !== undefined) &&
    props.projectedItem.item.type === "command_execution";
  const fetched = useFetchedTurnItem(
    props.projectedItem,
    props.environmentId,
    props.source,
    streamsOutput,
  );
  const item = fetched.item;
  const filePaths =
    item.type === "file_change" ? fileChangeInspectorPaths(item, props.workspaceRoot) : null;
  const showFileChangeCounts =
    item.type === "file_change" && (item.additions !== undefined || item.deletions !== undefined);
  const rowNamesFile =
    filePaths?.filePath != null && labelNamesFile(props.rowLabel ?? "", filePaths.filePath);
  const fileSearchFailure = item.type === "file_search" ? fileSearchFailureText(item) : null;
  const outputState = fetched.output;
  return (
    <div className="space-y-2 text-xs" data-v2-item-inspector={item.type}>
      {item.type === "reasoning" && (item.text || outputState.pending || outputState.error) ? (
        <div className="space-y-1.5">
          {item.text ? (
            <div className="rounded-md border border-border/45 bg-muted/15 p-2 italic text-muted-foreground">
              <ChatMarkdown
                text={item.text}
                cwd={props.cwd}
                threadRef={{
                  environmentId: props.environmentId,
                  threadId: props.projectedItem.sourceThreadId,
                }}
                lineBreaks
              />
            </div>
          ) : null}
          {outputState.pending || outputState.error ? (
            <ToolOutput {...outputState} output={null} empty={false} />
          ) : null}
        </div>
      ) : null}

      {item.type === "command_execution" ? (
        <ToolCallBody
          command={item.input}
          exitCode={item.exitCode}
          {...outputState}
          onImageExpand={props.onImageExpand}
          outputSlot={
            streamsOutput ? (
              <CommandOutputPanel
                environmentId={props.environmentId}
                threadId={props.projectedItem.sourceThreadId}
                itemId={props.projectedItem.sourceItemId}
                source={props.source?.commandOutput}
              />
            ) : undefined
          }
        />
      ) : null}

      {item.type === "file_change" && filePaths ? (
        <div className="space-y-1">
          {filePaths.lines.length > 0 ? (
            <ul className={cn("space-y-1 text-foreground", monoClassName)}>
              {filePaths.lines.map(({ key, text }) => (
                <li key={key}>{text}</li>
              ))}
            </ul>
          ) : null}
          {/* Skipped only when the row's label names the file and the panel shows something else. */}
          {filePaths.filePath &&
          !(rowNamesFile && (showFileChangeCounts || props.onOpenToolDiff)) ? (
            <div className={cn("wrap-anywhere text-foreground", monoClassName)}>
              {filePaths.filePath}
            </div>
          ) : null}
          {showFileChangeCounts || props.onOpenToolDiff ? (
            <div className="flex items-center gap-2">
              {showFileChangeCounts ? (
                <span
                  role="group"
                  aria-label={gt`${{ additions: item.additions ?? 0 }} additions, ${{ deletions: item.deletions ?? 0 }} deletions`}
                >
                  <span aria-hidden="true" className="text-diff-addition">
                    +{formatDiffCount(item.additions ?? 0)}
                  </span>{" "}
                  <span aria-hidden="true" className="text-diff-deletion">
                    -{formatDiffCount(item.deletions ?? 0)}
                  </span>
                </span>
              ) : null}
              {props.onOpenToolDiff ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    props.onOpenToolDiff?.({
                      threadId: props.projectedItem.sourceThreadId,
                      itemId: props.projectedItem.sourceItemId,
                      revision: turnItemDetailRevision(item),
                    })
                  }
                >
                  <T>Open diff</T>
                </Button>
              ) : null}
            </div>
          ) : null}
          {item.status === "failed" && item.diffStr?.trim() ? (
            <StructuredValue value={item.diffStr} />
          ) : null}
        </div>
      ) : null}

      {item.type === "file_search" && fileSearchInspectorShowsPattern(item) ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.pattern}</div>
      ) : null}

      {item.type === "web_search" && item.patterns?.length ? (
        <div className={cn("text-foreground/85", monoClassName)}>{item.patterns.join("\n")}</div>
      ) : null}

      {fileSearchFailure ? (
        <pre className={cn("max-h-80 overflow-auto text-destructive", monoClassName)}>
          {fileSearchFailure}
        </pre>
      ) : item.type === "file_search" && item.results?.length ? (
        <FileSearchResults
          pattern={item.pattern}
          results={item.results}
          workspaceRoot={props.workspaceRoot}
        />
      ) : null}

      {item.type === "web_search" && item.results?.length ? (
        <ul className="space-y-1.5">
          {item.results.map((result) => {
            const safeHref = resolveExternalWebLinkHref(result.url);
            return (
              <li key={JSON.stringify(result)}>
                {safeHref ? (
                  <WebSearchResultLink
                    href={safeHref}
                    threadRef={{
                      environmentId: props.environmentId,
                      threadId: props.projectedItem.sourceThreadId,
                    }}
                  >
                    {result.title ?? result.url}
                  </WebSearchResultLink>
                ) : (
                  <p className="font-medium text-foreground">
                    {result.title ?? result.url ?? gt`Search result`}
                  </p>
                )}
                {result.snippet ? <p className="text-muted-foreground">{result.snippet}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {item.type === "dynamic_tool" ? (
        <ToolCallBody
          tool={item}
          args={item.input}
          {...outputState}
          onImageExpand={props.onImageExpand}
        />
      ) : null}

      {item.type === "approval_request" ? <StructuredValue value={item.prompt} /> : null}
      {item.type === "user_input_request" ? (
        <StructuredValue
          value={item.questions
            .map((question) =>
              [question.question, ...question.options.map((option) => `• ${option.label}`)].join(
                "\n",
              ),
            )
            .join("\n\n")}
        />
      ) : null}
      {item.type === "notification" ? (
        <ToolOutput
          {...outputState}
          output={outputState.output ?? (outputState.empty ? item.summary : null)}
        />
      ) : null}
      {item.type === "system_notice" ? <StructuredValue value={item.message} /> : null}
      {item.type === "error" ? <StructuredValue value={item.failure.message} /> : null}
      {item.type === "todo_list" ? (
        <StructuredValue
          value={item.steps
            .map(
              (step) =>
                `${step.status === "completed" ? "✓" : step.status === "running" ? "◉" : "○"} ${step.text}`,
            )
            .join("\n")}
        />
      ) : null}
    </div>
  );
});
