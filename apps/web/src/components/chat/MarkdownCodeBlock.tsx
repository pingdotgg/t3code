import { useGT } from "gt-react";
import { PlayIcon, WrapTextIcon, CheckIcon, CopyIcon } from "lucide-react";
import { toHtml } from "hast-util-to-html";
import React, {
  Suspense,
  use,
  useEffect,
  useId,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { resolveWorkerSyntaxTheme, type DiffThemeName } from "../../lib/diffRendering";
import {
  createIncrementalHighlightedDocument,
  highlightCodeToHast,
  type HighlightedRoot,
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
import {
  disposeHighlightInWorker,
  highlightCodeInWorker,
  isMarkdownWorkerAvailable,
  type WorkerHighlightResult,
  type WorkerOutcome,
} from "./markdownWorkerClient";
import { PierreEntryIcon } from "./PierreEntryIcon";

const MAX_HIGHLIGHT_CACHE_ENTRIES = 500;
const MAX_HIGHLIGHT_CACHE_MEMORY_BYTES = 50 * 1024 * 1024;

const highlightedCodeCache = new LRUCache<string>(
  MAX_HIGHLIGHT_CACHE_ENTRIES,
  MAX_HIGHLIGHT_CACHE_MEMORY_BYTES,
);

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
  // Pin worker mode per mount so a late worker failure never swaps committed DOM
  // for a bare suspending child under the outer Suspense boundary.
  const [useWorker] = useState(isMarkdownWorkerAvailable);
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

  if (useWorker) {
    return (
      <WorkerShikiCodeBlock
        code={code}
        language={language}
        themeName={themeName}
        cacheKey={cacheKey}
        isStreaming={isStreaming}
        preserveLines={isStreaming || hasStreamed}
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

interface UncachedShikiCodeBlockProps {
  code: string;
  language: string;
  themeName: DiffThemeName;
  cacheKey: string;
  isStreaming: boolean;
  preserveLines: boolean;
}

type WorkerCodeHighlightSnapshot =
  | { readonly phase: "pending" }
  | {
      readonly phase: "ready";
      readonly configKey: string;
      readonly code: string;
      readonly result: WorkerHighlightResult;
    }
  | { readonly phase: "fallback" };

const PENDING_HIGHLIGHT_SNAPSHOT: WorkerCodeHighlightSnapshot = { phase: "pending" };
const FALLBACK_HIGHLIGHT_SNAPSHOT: WorkerCodeHighlightSnapshot = { phase: "fallback" };

type WorkerCodeHighlightMachineState =
  | {
      readonly phase: "idle";
      readonly nextAttemptId: number;
      readonly snapshot: WorkerCodeHighlightSnapshot;
    }
  | {
      readonly phase: "active";
      readonly nextAttemptId: number;
      readonly configKey: string;
      readonly activeAttemptId: number;
      readonly appliedAttemptId: number;
      readonly isStreaming: boolean;
      readonly snapshot: WorkerCodeHighlightSnapshot;
    }
  | {
      readonly phase: "fallback";
      readonly snapshot: WorkerCodeHighlightSnapshot;
    };

type WorkerCodeHighlightEvent =
  | {
      readonly type: "sync";
      readonly configKey: string;
      readonly code: string;
      readonly cacheKey: string;
      readonly isStreaming: boolean;
    }
  | {
      readonly type: "outcome";
      readonly attemptId: number;
      readonly configKey: string;
      readonly code: string;
      readonly cacheKey: string;
      readonly outcome: WorkerOutcome<WorkerHighlightResult>;
    }
  | { readonly type: "dispose" };

type WorkerCodeHighlightEffect =
  | { readonly type: "request"; readonly attemptId: number }
  | {
      readonly type: "cache_html";
      readonly cacheKey: string;
      readonly result: WorkerHighlightResult;
    }
  | { readonly type: "dispose_worker" };

function transitionWorkerCodeHighlight(
  state: WorkerCodeHighlightMachineState,
  event: WorkerCodeHighlightEvent,
): {
  readonly state: WorkerCodeHighlightMachineState;
  readonly effects: ReadonlyArray<WorkerCodeHighlightEffect>;
} {
  if (state.phase === "fallback") {
    return { state, effects: [] };
  }
  switch (event.type) {
    case "sync": {
      if (
        !event.isStreaming &&
        state.snapshot.phase === "ready" &&
        state.snapshot.configKey === event.configKey &&
        state.snapshot.code === event.code &&
        (state.phase === "idle" || state.activeAttemptId === state.appliedAttemptId)
      ) {
        return state.phase === "active"
          ? {
              state: {
                phase: "idle",
                nextAttemptId: state.nextAttemptId,
                snapshot: state.snapshot,
              },
              effects: [
                { type: "cache_html", cacheKey: event.cacheKey, result: state.snapshot.result },
                { type: "dispose_worker" },
              ],
            }
          : { state, effects: [] };
      }
      const attemptId = state.nextAttemptId + 1;
      const sameConfig = state.phase === "active" && state.configKey === event.configKey;
      return {
        state: {
          phase: "active",
          nextAttemptId: attemptId,
          configKey: event.configKey,
          activeAttemptId: attemptId,
          appliedAttemptId: sameConfig ? state.appliedAttemptId : 0,
          isStreaming: event.isStreaming,
          snapshot: state.snapshot,
        },
        effects: [{ type: "request", attemptId }],
      };
    }
    case "outcome": {
      if (state.phase !== "active" || state.configKey !== event.configKey) {
        return { state, effects: [] };
      }
      if (event.outcome.status === "unavailable") {
        if (event.attemptId !== state.activeAttemptId) {
          return { state, effects: [] };
        }
        return {
          state: { phase: "fallback", snapshot: FALLBACK_HIGHLIGHT_SNAPSHOT },
          effects: [{ type: "dispose_worker" }],
        };
      }
      if (event.outcome.status !== "ok") return { state, effects: [] };
      if (event.attemptId <= state.appliedAttemptId) return { state, effects: [] };
      if (!state.isStreaming && event.attemptId !== state.activeAttemptId) {
        return { state, effects: [] };
      }
      const snapshot: WorkerCodeHighlightSnapshot = {
        phase: "ready",
        configKey: event.configKey,
        code: event.code,
        result: event.outcome.value,
      };
      if (!state.isStreaming) {
        return {
          state: {
            phase: "idle",
            nextAttemptId: state.nextAttemptId,
            snapshot,
          },
          effects: [
            { type: "cache_html", cacheKey: event.cacheKey, result: event.outcome.value },
            { type: "dispose_worker" },
          ],
        };
      }
      return {
        state: {
          ...state,
          appliedAttemptId: event.attemptId,
          snapshot,
        },
        effects: [],
      };
    }
    case "dispose":
      if (state.phase !== "active") {
        return { state, effects: [] };
      }
      return {
        state: {
          phase: "idle",
          nextAttemptId: state.nextAttemptId,
          snapshot: state.snapshot,
        },
        effects: [{ type: "dispose_worker" }],
      };
  }
}

type ActiveWorkerHighlight =
  | { readonly kind: "html"; readonly html: string }
  | {
      readonly kind: "root";
      readonly root: HighlightedRoot;
      readonly trailingCode: string;
    };

function selectActiveWorkerHighlight(
  snapshot: WorkerCodeHighlightSnapshot,
  input: {
    readonly code: string;
    readonly configKey: string;
    readonly preserveLines: boolean;
  },
): ActiveWorkerHighlight | null {
  if (snapshot.phase !== "ready" || snapshot.configKey !== input.configKey) return null;
  if (snapshot.code === input.code) {
    return snapshot.result.kind === "html"
      ? snapshot.result
      : { kind: "root", root: snapshot.result.root, trailingCode: "" };
  }
  if (
    input.preserveLines &&
    snapshot.result.kind === "root" &&
    input.code.startsWith(snapshot.code)
  ) {
    return {
      kind: "root",
      root: snapshot.result.root,
      trailingCode: input.code.slice(snapshot.code.length),
    };
  }
  return null;
}

function createWorkerHighlightController(streamKey: string) {
  let state: WorkerCodeHighlightMachineState = {
    phase: "idle",
    nextAttemptId: 0,
    snapshot: PENDING_HIGHLIGHT_SNAPSHOT,
  };
  const listeners = new Set<() => void>();

  const apply = (
    event: WorkerCodeHighlightEvent,
    requestInput?: {
      readonly code: string;
      readonly language: string;
      readonly themeName: DiffThemeName;
      readonly cacheKey: string;
      readonly configKey: string;
      readonly preserveLines: boolean;
    },
  ) => {
    const previousSnapshot = state.snapshot;
    const next = transitionWorkerCodeHighlight(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect.type === "dispose_worker") {
        disposeHighlightInWorker(streamKey);
      } else if (effect.type === "cache_html") {
        const html =
          effect.result.kind === "html" ? effect.result.html : toHtml(effect.result.root);
        highlightedCodeCache.set(
          effect.cacheKey,
          html,
          estimateHighlightedSize(html, effect.cacheKey),
        );
      } else if (effect.type === "request" && requestInput !== undefined) {
        const { code, language, themeName, cacheKey, configKey, preserveLines } = requestInput;
        const attemptId = effect.attemptId;
        void highlightCodeInWorker({
          key: streamKey,
          code,
          language,
          themeName,
          customTheme: resolveWorkerSyntaxTheme(themeName),
          incremental: preserveLines,
        }).then((outcome) => {
          apply({ type: "outcome", attemptId, configKey, code, cacheKey, outcome });
        });
      }
    }
    if (state.snapshot !== previousSnapshot) {
      for (const listener of listeners) listener();
    }
  };

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => state.snapshot,
    sync: (input: {
      readonly code: string;
      readonly language: string;
      readonly themeName: DiffThemeName;
      readonly cacheKey: string;
      readonly configKey: string;
      readonly isStreaming: boolean;
      readonly preserveLines: boolean;
    }) => {
      apply(
        {
          type: "sync",
          configKey: input.configKey,
          code: input.code,
          cacheKey: input.cacheKey,
          isStreaming: input.isStreaming,
        },
        input,
      );
    },
    dispose: () => apply({ type: "dispose" }),
  };
}

function WorkerShikiCodeBlock({
  code,
  language,
  themeName,
  cacheKey,
  isStreaming,
  preserveLines,
}: UncachedShikiCodeBlockProps) {
  const streamKey = useId();
  const configKey = `${language}\u0000${themeName}\u0000${preserveLines ? "1" : "0"}`;
  const [controller] = useState(() => createWorkerHighlightController(streamKey));
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the code block's incremental tokenizer in the Web Worker on unmount or Activity hide
  useEffect(() => () => controller.dispose(), [controller]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offloads code syntax highlighting to the markdown Web Worker with latest-wins deduplication
  useEffect(() => {
    controller.sync({
      code,
      language,
      themeName,
      cacheKey,
      configKey,
      isStreaming,
      preserveLines,
    });
  }, [cacheKey, code, configKey, controller, isStreaming, language, preserveLines, themeName]);

  if (snapshot.phase === "fallback") {
    // Isolate fallback suspension so React unmounts the worker placeholder
    // instead of hiding it beside the outer Suspense boundary's fallback.
    return (
      <Suspense
        fallback={
          <pre className="diffs" tabIndex={0}>
            <code>{code}</code>
          </pre>
        }
      >
        <UncachedShikiCodeBlock
          code={code}
          language={language}
          themeName={themeName}
          cacheKey={cacheKey}
          isStreaming={isStreaming}
          preserveLines={preserveLines}
        />
      </Suspense>
    );
  }

  const activeResult = selectActiveWorkerHighlight(snapshot, {
    code,
    configKey,
    preserveLines,
  });

  if (activeResult === null) {
    return (
      <pre className="diffs" tabIndex={0}>
        <code>{code}</code>
      </pre>
    );
  }

  return activeResult.kind === "html" ? (
    <div className="chat-markdown-shiki" dangerouslySetInnerHTML={{ __html: activeResult.html }} />
  ) : (
    <div className="chat-markdown-shiki">
      <HighlightedCodeLines root={activeResult.root} trailingCode={activeResult.trailingCode} />
    </div>
  );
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
