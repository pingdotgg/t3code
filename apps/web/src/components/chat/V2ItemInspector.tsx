import { useCodeTheme } from "~/hooks/useCodeTheme";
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
import { useFormattingLocale } from "~/i18n/I18nProvider";
import {
  CheckCircle2Icon,
  CheckIcon,
  CircleDotIcon,
  CircleIcon,
  ClipboardCopyIcon,
  CopyIcon,
  ExternalLinkIcon,
} from "lucide-react";
import { memo, type ReactNode, Suspense, use } from "react";

import { canOpenLinksInApp, resolveLinkTarget } from "../../browser/browserLinkTarget";
import { useOpenLink } from "../../browser/useOpenLink";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { getSyntaxHighlighterPromise } from "../../lib/syntaxHighlighting";
import { useTurnItemDetail } from "../../state/queries";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage } from "./ChatMarkdownMedia";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { FileReadResult } from "./FileReadResult";
import { FileSearchResults } from "./FileSearchResults";
import {
  CommandOutputPanel,
  useCommandOutputQuery,
  useCommandOutputStreaming,
} from "./CommandOutputPanel";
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
}: {
  readonly text: string;
  readonly language: "json" | "typescript" | "html";
}) {
  const codeTheme = useCodeTheme();
  const highlighter = use(getSyntaxHighlighterPromise(language));
  const { tokens } = highlighter.codeToTokens(text, {
    lang: language,
    theme: codeTheme,
  });
  return tokens.flatMap((line, lineIndex) => [
    lineIndex > 0 ? "\n" : "",
    ...line.map((token) => (
      <span key={token.offset} style={{ color: token.color }}>
        {language === "json" ? jsonWithWrapPoints(token.content) : token.content}
      </span>
    )),
  ]);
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
  readonly language?: "typescript" | "html" | "json";
  readonly inline?: boolean;
}) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  if (!text) return null;
  const syntax = language ?? (highlightJson && isJsonToolText(text) ? "json" : undefined);
  const fallback = syntax === "json" ? jsonWithWrapPoints(text) : text;
  const Tag = inline ? "span" : "pre";
  return (
    <Tag
      className={
        inline ? undefined : cn("max-h-80 overflow-auto text-muted-foreground", monoClassName)
      }
    >
      {syntax ? (
        <RenderErrorBoundary fallback={fallback}>
          <Suspense fallback={fallback}>
            <SyntaxTokens text={text} language={syntax} />
          </Suspense>
        </RenderErrorBoundary>
      ) : (
        fallback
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
  const t = useUiTranslation();
  return props.output ? (
    <StructuredValue value={props.output} highlightJson />
  ) : props.pending ? (
    <div className="text-muted-foreground italic">{t("Loading output…")}</div>
  ) : props.error ? (
    <div className="text-destructive">
      {t("Couldn't load output: {error}", { error: props.error })}
    </div>
  ) : props.empty && props.images.length === 0 ? (
    <div className="text-muted-foreground italic">{t("No output.")}</div>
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
  const t = useUiTranslation();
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
        <div className="text-destructive">{t("exit {code}", { code: props.exitCode })}</div>
      ) : null}
    </div>
  );
}

function CommandExecutionCard(
  props: ToolOutputState & {
    readonly command: string;
    readonly exitCode?: number | undefined;
    readonly streamsOutput: boolean;
    readonly threadId: OrchestrationV2ProjectedTurnItem["sourceThreadId"];
    readonly itemId: OrchestrationV2ProjectedTurnItem["sourceItemId"];
    readonly commandOutputSource?: TurnItemSource["commandOutput"] | undefined;
  },
) {
  const t = useUiTranslation();
  const gt = useGT();
  const call = toolCallLines({ command: props.command });
  const commandText = call.command ?? props.command.trim();
  const streamedQuery = useCommandOutputQuery({
    environmentId: props.environmentId,
    threadId: props.threadId,
    itemId: props.itemId,
    enabled: props.streamsOutput,
    source: props.commandOutputSource,
  });
  const copyableOutput = props.streamsOutput
    ? (streamedQuery.data?.output.text ?? "")
    : (props.output ?? "");
  const { copyToClipboard: copyCommand, isCopied: commandCopied } = useCopyToClipboard({
    timeout: 1200,
  });
  const { copyToClipboard: copyOutput, isCopied: outputCopied } = useCopyToClipboard({
    timeout: 1200,
  });
  const copyCommandLabel = commandCopied ? gt`Copied` : gt`Copy command`;
  const copyOutputLabel = outputCopied ? gt`Copied` : gt`Copy output`;
  const hasOutputBody =
    props.streamsOutput ||
    props.images.length > 0 ||
    Boolean(props.output) ||
    props.pending ||
    Boolean(props.error) ||
    props.empty;

  return (
    <div className="overflow-hidden rounded-lg border border-border/60 bg-muted/20">
      <div
        className={cn(
          "flex items-center gap-2 bg-muted/35 px-2.5 py-1.5",
          hasOutputBody && "border-b border-border/50",
        )}
      >
        <div
          className={cn(
            "flex min-w-0 flex-1 items-center gap-1.5",
            "font-mono text-(length:--font-size-code,var(--text-2xs)) leading-relaxed select-text",
          )}
        >
          <span aria-hidden="true" className="shrink-0 select-none text-muted-foreground">
            $
          </span>
          {commandText ? <ShellCommandBlock command={commandText} singleLine /> : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {props.exitCode !== undefined ? (
            <Badge variant={props.exitCode === 0 ? "success" : "error"} size="sm">
              {t("exit {code}", { code: props.exitCode })}
            </Badge>
          ) : null}
          {commandText ? (
            <SharedTooltipTrigger
              label={copyCommandLabel}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-micro"
                  aria-label={copyCommandLabel}
                  onClick={() => copyCommand(commandText)}
                />
              }
            >
              {commandCopied ? <CheckIcon /> : <CopyIcon />}
            </SharedTooltipTrigger>
          ) : null}
          {copyableOutput.length > 0 ? (
            <SharedTooltipTrigger
              label={copyOutputLabel}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-micro"
                  aria-label={copyOutputLabel}
                  onClick={() => copyOutput(copyableOutput)}
                />
              }
            >
              {outputCopied ? <CheckIcon /> : <ClipboardCopyIcon />}
            </SharedTooltipTrigger>
          ) : null}
        </div>
      </div>
      {hasOutputBody ? (
        <div className={cn("space-y-1.5 px-2.5 py-2", monoClassName)}>
          <ToolOutputImages {...props} />
          {props.streamsOutput ? (
            <CommandOutputPanel
              environmentId={props.environmentId}
              threadId={props.threadId}
              itemId={props.itemId}
              source={props.commandOutputSource}
              queryResult={streamedQuery}
            />
          ) : (
            <ToolOutput {...props} />
          )}
        </div>
      ) : null}
    </div>
  );
}

function TodoListInspector({
  steps,
}: {
  readonly steps: Extract<OrchestrationV2TurnItem, { type: "todo_list" }>["steps"];
}) {
  const gt = useGT();
  const total = steps.length;
  const completed = steps.filter((step) => step.status === "completed").length;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  return (
    <div className="space-y-2 rounded-lg border border-border/55 bg-muted/15 p-2.5 font-sans select-text">
      {total > 0 ? (
        <div className="flex items-center gap-2">
          <div
            role="progressbar"
            aria-label={gt`Task progress`}
            aria-valuemin={0}
            aria-valuemax={total}
            aria-valuenow={completed}
            className="h-1 flex-1 overflow-hidden rounded-full bg-border/60"
          >
            <div
              className="h-full rounded-full bg-success transition-[width] duration-200"
              style={{ width: `${percent}%` }}
            />
          </div>
          <span className="shrink-0 font-medium text-2xs text-muted-foreground tabular-nums">
            {completed}/{total}
          </span>
        </div>
      ) : null}
      <ul className="space-y-1.5">
        {steps.map((step) => (
          <li key={step.id} className="flex items-start gap-2 text-xs leading-relaxed">
            <span
              className="mt-0.5 flex size-4 shrink-0 items-center justify-center"
              aria-hidden="true"
            >
              {step.status === "completed" ? (
                <CheckCircle2Icon className="size-3.5 text-success-foreground" />
              ) : step.status === "running" ? (
                <CircleDotIcon className="size-3.5 text-primary" />
              ) : (
                <CircleIcon className="size-3.5 text-muted-foreground/60" />
              )}
            </span>
            <span
              className={cn(
                "min-w-0 flex-1 wrap-anywhere",
                step.status === "completed"
                  ? "text-muted-foreground line-through decoration-muted-foreground/45"
                  : step.status === "running"
                    ? "font-medium text-foreground"
                    : "text-foreground/80",
              )}
            >
              {step.text}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export const V2ItemInspector = memo(function V2ItemInspector(props: V2ItemInspectorProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const formatDiffCount = new Intl.NumberFormat(useFormattingLocale()).format;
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
        <CommandExecutionCard
          command={item.input}
          exitCode={item.exitCode}
          streamsOutput={streamsOutput}
          threadId={props.projectedItem.sourceThreadId}
          itemId={props.projectedItem.sourceItemId}
          commandOutputSource={props.source?.commandOutput}
          {...outputState}
          onImageExpand={props.onImageExpand}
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
                  {t("Open diff")}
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
      {item.type === "todo_list" ? <TodoListInspector steps={item.steps} /> : null}
    </div>
  );
});
