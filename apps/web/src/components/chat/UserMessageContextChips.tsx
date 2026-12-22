import { getFiletypeFromFileName } from "@pierre/diffs/utils/getFiletypeFromFileName";
import { msg, T, useGT, useMessages } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";
import { useNativeFileDrag } from "../../useNativeFileDrag";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { documentChipKindForFileName } from "~/pierre-icons";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ReadOnlySourcePreview } from "../files/fileSurfaceChrome";
import { useRightPanelStore } from "~/rightPanelStore";
import { readThreadShell } from "~/state/entities";
import { COMPOSER_CONTEXT_KINDS } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { fileQuotePreview } from "@t3tools/client-runtime/user-message";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { lazy, Suspense, use, useState, type ComponentProps, type ReactNode } from "react";
import {
  type ChatFileAttachment,
  type ChatImageAttachment,
  isImageAttachment,
  isVideoAttachment,
} from "../../types";
import { EnvironmentContextChip } from "../EnvironmentContextChip";
import { ThreadContextChip } from "../ThreadContextChip";
import { RenderErrorBoundary } from "../RenderErrorBoundary";
import { fileToolResultGridClassName, fileToolResultLineNumberClassName } from "./FileToolResult";
import { HighlightedTokens } from "./HighlightedTokens";
import {
  CitationCardTitle,
  citationCardClassName,
  ResponseReplyCard,
} from "./AssistantCitationChip";
import { Popover, PopoverPopup, PopoverTitle, PopoverTrigger } from "../ui/popover";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { isFileQuoteReviewComment } from "@t3tools/shared/reviewCommentFormat";
import { MessageCircleIcon, MousePointerClickIcon, PaintbrushIcon } from "lucide-react";
import type { ComposerContextId, KnownComposerContextRecord } from "@t3tools/contracts";
import { buildExpandedImagePreview } from "./ExpandedImagePreview";
import { WorkspaceEntryIcon, WorkspaceEntryTooltip } from "./WorkspaceEntryIcon";
import { TerminalContextInlineChip } from "./TerminalContextInlineChip";
import {
  ContextChipPopover as UserMessageContextPopover,
  FileChip,
  ImageChipButton,
  PULL_REQUEST_CHIP_KINDS,
  PullRequestChip,
  UnresolvedChip,
} from "../contextChipParts";
import {
  isPullRequestSummaryContext,
  previewAnnotationTargetText,
  pullRequestContextDisplayState,
  pullRequestContextKindLabel,
  reviewCommentContextLabel,
} from "~/lib/composerContextRecords";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { ContextChip, ContextChipLabel, type ContextChipKind } from "../ContextChip";
import { createContextPresentationRegistry } from "../contextPresentationRegistry";
import type { ChatMarkdownContextReference } from "../ChatMarkdown";
import {
  SkillChipPopover,
  skillInstructionsOpener,
  skillPopoverDescription,
} from "./SkillInlineText";
import { chunkLoadState, preloadChunk, trackRequiredChunkLoad } from "../../lib/chunkReloadGuard";
import { TimelineRowCtx } from "./timelineRowContext";
import { userMessageFileLabel } from "./TimelineUserMessageRow.logic";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

const defaultLoadUserMessageReviewCommentCard = () => import("./UserMessageReviewCommentCard");
let loadUserMessageReviewCommentCard = defaultLoadUserMessageReviewCommentCard;

export function __setReviewCommentCardLoaderForTests(
  loader: typeof defaultLoadUserMessageReviewCommentCard = defaultLoadUserMessageReviewCommentCard,
): void {
  loadUserMessageReviewCommentCard = loader;
}

type UserMessageReviewCommentCardComponent =
  typeof import("./UserMessageReviewCommentCard").default;

const LazyUserMessageReviewCommentCard = lazy(() => loadUserMessageReviewCommentCard());

function preloadUserMessageReviewCommentCard(): void {
  preloadChunk(() => loadUserMessageReviewCommentCard());
}

function UserMessageReviewCommentChip({
  comment,
  ...popover
}: Omit<
  ComponentProps<typeof UserMessageContextPopover>,
  "children" | "beforeOpen" | "onPreload"
> & {
  comment: ComponentProps<UserMessageReviewCommentCardComponent>["comment"];
}) {
  const [Card, setCard] = useState<UserMessageReviewCommentCardComponent | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  return (
    <UserMessageContextPopover
      {...popover}
      onPreload={preloadUserMessageReviewCommentCard}
      beforeOpen={
        Card
          ? undefined
          : async () => {
              setLoadFailed(false);
              try {
                const module = await trackRequiredChunkLoad(() =>
                  loadUserMessageReviewCommentCard(),
                );
                if (chunkLoadState.reloadScheduled) return false;
                setCard(() => module.default);
              } catch {
                if (chunkLoadState.reloadScheduled) return false;
                setLoadFailed(true);
              }
              return true;
            }
      }
    >
      {Card ? (
        <Card comment={comment} />
      ) : loadFailed ? (
        <div className="space-y-2 rounded-lg border border-border/70 bg-background/70 p-3 text-xs">
          <div className="space-y-1">
            <div className="font-medium text-foreground">{comment.filePath}</div>
            <div className="text-2xs text-muted-foreground">{comment.rangeLabel}</div>
          </div>
          {comment.text.length > 0 && (
            <div className="wrap-break-word whitespace-pre-wrap text-sm">{comment.text}</div>
          )}
          {comment.diff.trim().length > 0 && (
            <pre className="overflow-x-auto rounded-md bg-muted/40 p-2 text-xs">{comment.diff}</pre>
          )}
          <Button size="xs" variant="ghost" onClick={() => window.location.reload()}>
            <T>Reload app</T>
          </Button>
        </div>
      ) : null}
    </UserMessageContextPopover>
  );
}

function FileQuoteCard(props: {
  record: Extract<KnownComposerContextRecord, { kind: "review-comment" }>;
  label: string;
  title: string;
  copyMarkdown: string;
  children: ReactNode;
}) {
  const gt = useGT();
  const theme = useRenderedAppearance();
  const language = getFiletypeFromFileName(props.record.filePath);
  const { lines, code } = fileQuotePreview(props.record);
  const plain = lines.map((line) => <span key={line.number}>{line.text}</span>);

  return (
    <Popover>
      <PopoverTrigger
        aria-label={gt`${{ label: props.title }}. Show details`}
        data-markdown-copy={props.copyMarkdown}
        onPointerEnter={preloadUserMessageReviewCommentCard}
        onFocus={preloadUserMessageReviewCommentCard}
        render={
          <button type="button" className={cn(citationCardClassName, "w-full cursor-pointer")} />
        }
      >
        <CitationCardTitle>{props.label}</CitationCardTitle>
        <span
          dir="ltr"
          className={cn(fileToolResultGridClassName, "mt-0.5 text-left font-mono text-xs")}
        >
          <span
            aria-hidden
            className={cn(fileToolResultLineNumberClassName, "whitespace-pre opacity-80")}
          >
            {lines.map((line) => line.number).join("\n")}
          </span>
          <span className="min-w-0 opacity-90 saturate-65 *:block *:min-h-lh *:truncate *:whitespace-pre">
            {code && language !== "text" ? (
              <RenderErrorBoundary fallback={plain} resetKeys={[code, language, theme]}>
                <Suspense fallback={plain}>
                  <HighlightedTokens code={code} language={language} theme={theme} />
                </Suspense>
              </RenderErrorBoundary>
            ) : (
              plain
            )}
          </span>
        </span>
      </PopoverTrigger>
      <PopoverPopup side="top" width="lg" padding="compact">
        <PopoverTitle className="sr-only">{props.title}</PopoverTitle>
        {props.children}
      </PopoverPopup>
    </Popover>
  );
}

function UserMessageMentionChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "mention" }>;
  copyMarkdown: string;
}) {
  const gt = useGT();
  const ctx = use(TimelineRowCtx);
  const nativeDrag = useNativeFileDrag(ctx.activeThreadEnvironmentId, () =>
    resolvePathLinkTarget(props.record.path, ctx.workspaceRoot ?? ""),
  );
  return (
    <SharedTooltipTrigger
      render={
        <ContextChip
          {...nativeDrag}
          kind={documentChipKindForFileName(props.record.path) ?? "mention"}
          render={<button type="button" />}
          aria-label={gt`Preview ${{ name: props.record.path }}`}
          data-markdown-copy={props.copyMarkdown}
          onClick={() => {
            if (ctx.threadRef)
              useRightPanelStore.getState().openFile(ctx.threadRef, props.record.path);
          }}
        >
          <WorkspaceEntryIcon
            path={props.record.path}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.workspaceRoot}
            theme={ctx.resolvedTheme}
          />
          <ContextChipLabel>{props.record.label}</ContextChipLabel>
        </ContextChip>
      }
      label={
        <>
          <WorkspaceEntryTooltip
            path={props.record.path}
            environmentId={ctx.activeThreadEnvironmentId}
            cwd={ctx.workspaceRoot}
          />
        </>
      }
      className="pointer-events-auto"
    />
  );
}

function UserMessageSkillChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "skill" }>;
  copyMarkdown: string;
}) {
  const { skills, threadRef } = use(TimelineRowCtx);
  const skill = skills.find((candidate) => candidate.name === props.record.name);
  return (
    <SkillChipPopover
      label={props.record.label || props.record.name}
      description={skill ? skillPopoverDescription(skill) : null}
      copyMarkdown={props.copyMarkdown}
      onViewInstructions={skillInstructionsOpener(threadRef, skill)}
    />
  );
}

function UserMessagePullRequestContextChip(props: {
  record: Extract<KnownComposerContextRecord, { kind: "review-comment" }>;
  copyMarkdown: string;
  kind: ContextChipKind;
}) {
  const { activeThreadEnvironmentId, openPullRequest, threadRef } = use(TimelineRowCtx);
  const messages = useMessages();
  const metadata = props.record.pullRequest;
  if (metadata === undefined) return null;
  return (
    <PullRequestChip
      metadata={metadata}
      environmentId={activeThreadEnvironmentId}
      projectId={threadRef ? readThreadShell(threadRef)?.projectId : undefined}
      label={reviewCommentContextLabel(props.record, messages)}
      kindLabel={pullRequestContextKindLabel(props.record, messages)}
      kind={props.kind}
      copyMarkdown={props.copyMarkdown}
      onOpen={openPullRequest}
    />
  );
}

function UserMessagePreviewAnnotationDetails(props: {
  record: Extract<KnownComposerContextRecord, { kind: "preview-annotation" }>;
  image: ChatImageAttachment | null;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const messages = useMessages();
  const visibleElements = props.record.elements ?? [];
  const targetText = previewAnnotationTargetText(props.record, messages);
  const pageLabel =
    props.record.pageTitle?.trim() || props.record.pageUrl || gt`Preview annotation`;
  return (
    <div className="max-w-full overflow-hidden rounded-lg border border-border/70 bg-background/70">
      {props.image?.previewUrl ? (
        <button
          type="button"
          className="block max-h-64 w-full cursor-zoom-in overflow-hidden border-b border-border/70 bg-muted"
          aria-label={gt`Preview ${{ name: props.image.name }}`}
          onClick={() => {
            if (!props.image) return;
            const preview = buildExpandedImagePreview([props.image], props.image.id);
            if (preview) ctx.onImageExpand(preview);
          }}
        >
          <img
            src={props.image.previewUrl}
            alt={gt`Annotated preview crop`}
            className="max-h-64 w-full object-contain"
          />
        </button>
      ) : (
        <div className="border-b border-border/70 bg-muted/40 px-3 py-2 text-secondary-label text-xs">
          <T>Screenshot unavailable</T>
        </div>
      )}
      <div className="min-w-0 px-3 py-2.5">
        <div className="text-message-foreground text-xs font-medium" dir={textDirection(pageLabel)}>
          {pageLabel}
        </div>
        {props.record.comment ? (
          <div
            className="mt-1 whitespace-pre-wrap wrap-break-word text-sm"
            dir={textDirection(props.record.comment)}
          >
            {props.record.comment}
          </div>
        ) : null}
        <div className="mt-1 flex items-center gap-2 text-secondary-label text-3xs">
          {targetText ? (
            <span dir="auto" className="truncate">
              {targetText}
            </span>
          ) : null}
          {(props.record.styleChanges?.length ?? 0) > 0 ? (
            <span className="inline-flex shrink-0 items-center gap-1">
              <PaintbrushIcon className="size-3" />
              {props.record.styleChanges?.length ?? 0}
            </span>
          ) : null}
        </div>
        {visibleElements.length > 0 ? (
          <div className="mt-2 space-y-2 border-t border-border/60 pt-2">
            {visibleElements.map((element) => {
              const source = element.source;
              const sourceLabel = source?.fileName
                ? `${source.fileName}${source.lineNumber === null ? "" : `:${source.lineNumber}`}`
                : null;
              return (
                <div
                  key={`${element.selector}\u0000${element.tagName}\u0000${sourceLabel ?? ""}\u0000${element.htmlPreview}`}
                  className="min-w-0"
                >
                  <div className="flex min-w-0 items-center gap-2 text-xs">
                    <code className="truncate text-message-foreground">
                      {element.selector || `<${element.tagName}>`}
                    </code>
                    {sourceLabel ? (
                      <span className="ml-auto shrink-0 text-secondary-label">{sourceLabel}</span>
                    ) : null}
                  </div>
                  {element.htmlPreview?.trim() ? (
                    <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap rounded bg-muted/60 px-2 py-1.5 text-3xs leading-relaxed">
                      {element.htmlPreview.trim()}
                    </pre>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function UserMessageElementDetails({
  record,
}: {
  record: Extract<KnownComposerContextRecord, { kind: "element" }>;
}) {
  const sourceLabel = record.source?.fileName
    ? `${record.source.fileName}${record.source.lineNumber === null ? "" : `:${record.source.lineNumber}`}`
    : null;
  const pageLabel = record.pageTitle?.trim() || record.pageUrl;
  return (
    <div className="max-w-full overflow-hidden rounded-lg border border-border/70 bg-background/70">
      <div className="border-b border-border/70 px-3 py-2.5">
        <div
          className="truncate text-message-foreground text-xs font-medium"
          dir={textDirection(pageLabel)}
        >
          {pageLabel}
        </div>
        <div className="mt-0.5 truncate text-secondary-label text-3xs">{record.pageUrl}</div>
      </div>
      <div className="space-y-2 px-3 py-2.5">
        <div className="flex min-w-0 items-center gap-2 text-xs">
          <code className="truncate text-message-foreground">
            {record.selector || `<${record.tagName}>`}
          </code>
          {sourceLabel ? (
            <span className="ml-auto shrink-0 text-secondary-label">{sourceLabel}</span>
          ) : null}
        </div>
        {record.htmlPreview?.trim() ? (
          <div className="flex h-40 flex-col overflow-hidden rounded border border-border">
            <ReadOnlySourcePreview name="element.html" text={record.htmlPreview} />
          </div>
        ) : null}
        {record.styles?.trim() ? (
          <div className="flex h-32 flex-col overflow-hidden rounded border border-border">
            <ReadOnlySourcePreview name="styles.css" text={record.styles} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

interface UserMessageContextRenderContext {
  reference: ChatMarkdownContextReference;
  annotationImage: ChatImageAttachment | null;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  copyMarkdown: string;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
  m: MessageResolver;
  locale: string | undefined;
}

function UnavailableUserMessageContextChip(props: UserMessageContextRenderContext) {
  return (
    <UnresolvedChip
      label={props.reference.label}
      copyMarkdown={props.copyMarkdown}
      tooltip={props.m(msg("This context is no longer available."))}
    />
  );
}

const userMessageContextPresentationRegistry = createContextPresentationRegistry<
  KnownComposerContextRecord,
  UserMessageContextRenderContext,
  ReactNode
>({
  requiredKinds: COMPOSER_CONTEXT_KINDS,
  handlers: [
    {
      kind: "mention",
      canRender: (record) => record.kind === "mention",
      render: (record, context) =>
        record.kind === "mention" ? (
          <UserMessageMentionChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "skill",
      canRender: (record) => record.kind === "skill",
      render: (record, context) =>
        record.kind === "skill" ? (
          <UserMessageSkillChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "thread",
      canRender: (record) => record.kind === "thread",
      render: (record, context) =>
        record.kind === "thread" ? (
          <ThreadContextChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "response",
      canRender: (record) => record.kind === "response",
      render: (record, context) =>
        record.kind === "response" ? (
          <ResponseReplyCard
            record={record}
            copyMarkdown={context.copyMarkdown}
            leading={context.reference.leading ?? false}
            trailing={context.reference.trailing ?? false}
          />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "environment",
      canRender: (record) => record.kind === "environment",
      render: (record, context) =>
        record.kind === "environment" ? (
          <EnvironmentContextChip record={record} copyMarkdown={context.copyMarkdown} />
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "image",
      canRender: (record, context) =>
        record.kind === "image" &&
        context.attachment !== null &&
        isImageAttachment(context.attachment),
      render: (record, context) => {
        if (
          record.kind !== "image" ||
          context.attachment === null ||
          !isImageAttachment(context.attachment)
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        return (
          <ImageChipButton
            name={record.name}
            size={formatAttachmentSize(record.sizeBytes, context.m, context.locale)}
            data-markdown-copy={context.copyMarkdown}
            onClick={() => context.onExpandImage(attachment)}
          />
        );
      },
    },
    {
      kind: "file",
      canRender: (record, context) =>
        record.kind === "file" && context.attachment !== null && context.attachment.type === "file",
      render: (record, context) => {
        if (
          record.kind !== "file" ||
          context.attachment === null ||
          context.attachment.type !== "file"
        ) {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const attachment = context.attachment;
        const isVideo = isVideoAttachment(attachment);
        const label = userMessageFileLabel(attachment, context.m);
        const disabled =
          attachment.downloadable === false && (!isVideo || attachment.previewUrl === undefined);
        const size =
          attachment.downloadable === false
            ? context.m(msg("Sending…"))
            : formatAttachmentSize(record.sizeBytes, context.m, context.locale);
        return (
          <FileChip
            name={label}
            isVideo={isVideo}
            disabled={disabled}
            accessibleLabel={
              isVideo
                ? context.m(msg`Video attachment, ${{ label }}, ${{ size }}`)
                : context.m(msg`File attachment, ${{ label }}, ${{ size }}`)
            }
            copyMarkdown={context.copyMarkdown}
            onOpen={() =>
              isVideo ? context.onExpandVideo(attachment) : context.onOpenFile(attachment)
            }
            tooltip={`${label}\n${size}`}
          />
        );
      },
    },
    {
      kind: "terminal",
      canRender: (record) => record.kind === "terminal",
      render: (record, context, definition) =>
        record.kind === "terminal" ? (
          <span data-markdown-copy={context.copyMarkdown}>
            <TerminalContextInlineChip
              terminalLabel={record.terminalLabel}
              lineStart={record.lineStart}
              lineEnd={record.lineEnd}
              text={record.text}
              detailsMode={definition.capabilities.details}
            />
          </span>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "element",
      canRender: (record) => record.kind === "element",
      render: (record, context) =>
        record.kind === "element" ? (
          <UserMessageContextPopover
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={context.m(msg`Browser element, ${{ label: record.label }}`)}
            kind="element"
            icon={<MousePointerClickIcon />}
            label={record.label}
          >
            <UserMessageElementDetails record={record} />
          </UserMessageContextPopover>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
    {
      kind: "review-comment",
      canRender: (record) => record.kind === "review-comment",
      render: (record, context) => {
        if (record.kind !== "review-comment") {
          return <UnavailableUserMessageContextChip {...context} />;
        }
        const isPullRequest = isPullRequestSummaryContext(record);
        const isFileQuote = !isPullRequest && isFileQuoteReviewComment(record);
        const label = reviewCommentContextLabel(record, context.m);
        const kindLabel = isPullRequest
          ? pullRequestContextKindLabel(record, context.m)
          : isFileQuote
            ? context.m(msg("File excerpt"))
            : context.m(msg("Review comment"));
        const pullRequestState = pullRequestContextDisplayState(record) ?? "unknown";
        if (isPullRequest && record.pullRequest !== undefined) {
          return (
            <UserMessagePullRequestContextChip
              record={record}
              copyMarkdown={context.copyMarkdown}
              kind={PULL_REQUEST_CHIP_KINDS[pullRequestState]}
            />
          );
        }
        const details = (
          <Suspense fallback={null}>
            <LazyUserMessageReviewCommentCard comment={{ ...record, id: record.contextId }} />
          </Suspense>
        );
        const accessibleLabel = record.pullRequest
          ? context.m(
              msg`${{ kind: kindLabel }}, ${{ label }}, ${{ title: record.pullRequest.title }}`,
            )
          : context.m(msg`${{ kind: kindLabel }}, ${{ label }}`);
        if (isFileQuote) {
          return (
            <FileQuoteCard
              record={record}
              label={label}
              title={accessibleLabel}
              copyMarkdown={context.copyMarkdown}
            >
              {details}
            </FileQuoteCard>
          );
        }
        return (
          <UserMessageReviewCommentChip
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={accessibleLabel}
            kind={isPullRequest ? PULL_REQUEST_CHIP_KINDS[pullRequestState] : "review-comment"}
            icon={isPullRequest ? <PullRequestGlyph.pullRequest /> : <MessageCircleIcon />}
            label={label}
            comment={{
              id: record.contextId,
              sectionId: record.sectionId,
              sectionTitle: record.sectionTitle,
              filePath: record.filePath,
              startIndex: record.startIndex,
              endIndex: record.endIndex,
              rangeLabel: record.rangeLabel,
              text: record.text,
              diff: record.diff,
              ...(record.fenceLanguage !== undefined
                ? { fenceLanguage: record.fenceLanguage }
                : {}),
              ...(record.pullRequest !== undefined ? { pullRequest: record.pullRequest } : {}),
            }}
          />
        );
      },
    },
    {
      kind: "preview-annotation",
      canRender: (record) => record.kind === "preview-annotation",
      render: (record, context) =>
        record.kind === "preview-annotation" ? (
          <UserMessageContextPopover
            copyMarkdown={context.copyMarkdown}
            accessibleLabel={context.m(msg`Preview annotation, ${{ label: record.label }}`)}
            kind="preview-annotation"
            icon={<MousePointerClickIcon />}
            label={record.label}
          >
            <UserMessagePreviewAnnotationDetails record={record} image={context.annotationImage} />
          </UserMessageContextPopover>
        ) : (
          <UnavailableUserMessageContextChip {...context} />
        ),
    },
  ],
  fallback: (_kind, _record, context) => <UnavailableUserMessageContextChip {...context} />,
});

export function UserMessageContextReferenceChip(props: {
  reference: ChatMarkdownContextReference;
  record: KnownComposerContextRecord | undefined;
  annotationImage: ChatImageAttachment | null;
  attachment: ChatImageAttachment | ChatFileAttachment | null;
  onExpandImage: (image: ChatImageAttachment) => void;
  onExpandVideo: (file: ChatFileAttachment) => void;
  onOpenFile: (file: ChatFileAttachment) => void;
}) {
  const m = useMessages();
  const locale = useFormattingLocale();
  const copyMarkdown = formatComposerContextReference({
    kind: props.reference.kind,
    contextId: props.reference.contextId as ComposerContextId,
    label: props.reference.label,
  });
  return userMessageContextPresentationRegistry.render(props.reference.kind, props.record, {
    reference: props.reference,
    annotationImage: props.annotationImage,
    attachment: props.attachment,
    copyMarkdown,
    onExpandImage: props.onExpandImage,
    onExpandVideo: props.onExpandVideo,
    onOpenFile: props.onOpenFile,
    m,
    locale,
  });
}
