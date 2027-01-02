import { appLinkIcon } from "@t3tools/client-runtime/app-links";
import { projectPanelPath } from "@t3tools/client-runtime/project-entry-path";
import type { ProviderMentionSkill } from "@t3tools/client-runtime/providerSkills";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { resolveLiteralFilePath } from "@t3tools/shared/fileLinks";
import { clientHostEnvironmentAtom } from "../state/clientHostEnvironment";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  isMarkdownFileLinkLabel,
  shouldRenderMarkdownImageAsFileLink,
  extractInlineCodeSpans,
  encodeMarkdownLinkBoundaryWhitespace,
  extractMarkdownLinkHrefs,
  inlineCodeFilePathCandidate,
  parseMarkdownFileLink,
  parseMarkdownSandboxFileLink,
  markdownImageSizeKey,
  safeDecodeURIComponent,
} from "@t3tools/shared/markdownLinks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { isHostPath, isWindowsDrivePath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import { AssetWorkspaceAssetNotFoundError } from "@t3tools/contracts/assets";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthPreviewOperateScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { EditorId } from "@t3tools/contracts/editor";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2MessageMediaSizes } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ThreadPullRequestKey } from "@t3tools/contracts/threadPullRequest";
import { chatMarkdownImageSource } from "@t3tools/shared/markdownHast";
import { useAtomValue } from "@effect/atom-react";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import {
  Code2Icon,
  EyeIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  InfoIcon,
  LightbulbIcon,
  MailIcon,
  MessageSquareIcon,
  MessageSquareWarningIcon,
  OctagonAlertIcon,
  PresentationIcon,
  StarIcon,
  TriangleAlertIcon,
  type LucideIcon,
} from "lucide-react";
import { pullRequestMediaResource } from "@t3tools/client-runtime/pull-request-markdown";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  CodexArtifactTemplate,
  CodexArtifactTemplateKind,
} from "@t3tools/shared/codexArtifactTemplates";
import { codexArtifactTemplatePresentationLabel } from "@t3tools/shared/codexArtifactTemplatesCopy";
import {
  classifyMarkdownImageSource,
  markdownImageSourceFragment,
} from "@t3tools/client-runtime/markdown-images";
import { mediaUrlReference } from "@t3tools/client-runtime/media-reference";
import { mediaKindFromPath, mediaMimeTypeFromExtension } from "@t3tools/shared/mediaPreview";
import { InlineAudioPreview } from "./files/InlineAudioPreview";
import { AttachedImagesContext, HostImageUrlContext } from "./chat/hostImageUrl";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import React, {
  Suspense,
  type ComponentProps,
  type ClipboardEvent as ReactClipboardEvent,
  type MouseEvent as ReactMouseEvent,
  use,
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { DEFAULT_HOSTED_APP_URL } from "@t3tools/shared/connectAuth";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { parseWorkflowRunHref } from "@t3tools/shared/workflowRunLinks";
import { Link } from "@tanstack/react-router";
import { AssistantCitationEmbed } from "./chat/AssistantCitationChip";
import { MarkdownThreadLink, threadLinkOrigins } from "./chat/MarkdownThreadLink";
import { artifactTemplateFromHastProperties } from "@t3tools/shared/codexArtifactTemplates";
import {
  decodeMarkdownLinkEscapes,
  renderCodexInlineDirectivesAsMarkdown,
} from "../markdown/markdownText";
import { renderSkillInlineMarkdownChildren } from "./chat/SkillInlineText";
import {
  resolveMarkdownMediaPreview,
  type ExpandedImagePreview,
} from "./chat/ExpandedImagePreview";
import { ExpandedImageDialog } from "./chat/ExpandedImageDialog";
import { markdownImageGallery, resolveMarkdownImageGallery } from "./chat/markdownImageGallery";
import { type MediaActionSource } from "./media/MediaActions";
import { useFileCopy } from "./files/useFileCopy";
import { useFileDownload } from "./files/useFileDownload";
import { resolveProtocolRelativeMediaUrl } from "./media/mediaContent";
import {
  revealInFileExplorerLabelForKind,
  revealInFileExplorerLabelForOs,
} from "./preview/fileExplorerLabel";
import {
  resolveExternalWebLinkHost,
  showExternalLinkContextMenu,
} from "./chat/externalLinkContextMenu";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { Button } from "./ui/button";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { recordVisitForThread } from "../browserHistoryStore";
import { contextMenuSourceOf, openContextMenuFromKeyboard } from "../contextMenuSource";
import {
  PreferredEditorEnvironmentRequiredError,
  useOpenInPreferredEditor,
  usePreferredEditor,
} from "../editorPreferences";
import { openInEditorMenuLabel } from "../editorLabels";
import { useDiffThemeName } from "../lib/diffRendering";
import { RenderErrorBoundary } from "./RenderErrorBoundary";
import { useRenderedAppearance } from "../hooks/useTheme";
import { useClientSettings } from "../hooks/useSettings";
import { chatMarkdownClipboardPayload } from "@t3tools/shared/markdownClipboard";
import {
  isLocalEditorFileHref,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  type MarkdownFileLinkMeta,
} from "../markdown-links";
import {
  markdownFileCopyPaths,
  markdownFileEditorTarget,
  resolveMarkdownFileHostPath,
} from "../markdownFileHostPath";
import { isElectron } from "../env";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { hostEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { cn } from "../lib/utils";
import { resolveRemoteOpenState, useRemoteOpenResolution } from "../remoteOpen";
import { rightPanelHostRef, startPanelOpen, useRightPanelStore } from "../rightPanelStore";
import { FileLinkOpenerContext } from "./files/fileLinkOpener";
import { useDiffPanelStore } from "../diffPanelStore";
import { findLatestTurnChangingFile } from "@t3tools/client-runtime/state/thread-checkpoints";
import { useOpenIssueLink } from "../lib/openIssueLink";
import {
  preloadIssueDetailPanel,
  preloadPullRequestDetailPanel,
} from "./chat/rightPanelSurfacePreload";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { useEnvironmentQuery } from "../state/query";
import { readThreadCheckpointSummaries, readThreadShell, useProjects } from "../state/entities";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { shellEnvironment } from "../state/shell";
import { assetEnvironment } from "../state/assets";
import {
  readEnvironmentScope,
  readPreparedConnection,
  useEnvironmentScope,
} from "../state/session";
import { previewEnvironment } from "../state/preview";
import { useAtomCommand } from "../state/use-atom-command";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";
import { projectEnvironment } from "../state/projects";
import { filesystemEnvironment } from "../state/filesystem";
import {
  findAgentReplyFile,
  type AgentDirectoryGroup,
  needsWorkspaceBasenameLookup,
  pickCaseInsensitiveLinkMatch,
  pickProjectLinkMatch,
  pickWorkspaceLinkMatch,
  WORKSPACE_BASENAME_LOOKUP_LIMIT,
  workspaceLinkLookupQuery,
} from "@t3tools/client-runtime/workspace-basename-lookup";
import { resolvePullRequestPreviewTarget } from "@t3tools/client-runtime/change-request-links";
import {
  mayContainStandaloneIssueLink,
  resolveIssueLinkTarget,
} from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  pullRequestLinkPanelTarget,
  startDeferredChangeRequestLinkOpen,
  useOpenChangeRequestLink,
} from "~/lib/openPullRequestLink";
import { textDirection } from "~/textDirection";
import { useOpenLink } from "../browser/useOpenLink";
import { loopbackWebPort, useOpenInSystemBrowser } from "../browser/useOpenInSystemBrowser";
import { writeTextToClipboard } from "../hooks/useCopyToClipboard";
import { isPreviewAvailableFor } from "../browser/previewRuntime";
import { isPreviewSupportedInRuntime } from "../previewStateStore";
import {
  isBrowserPreviewFile,
  openFileInPreview,
  openUrlInPreview,
  BrowserPreviewUnavailableError,
  isBrowserSettingsReadError,
} from "../browser/openFileInPreview";
import { resolveLinkTarget } from "../browser/browserLinkTarget";
import { PullRequestLinkPreview } from "./pullRequest/PullRequestLinkPreview";
import { IssueLinkPreview, IssueLinkPreviewFallback } from "./issue/IssueLinkPreview";
import { MarkdownCodeBlock, SuspenseShikiCodeBlock } from "./chat/MarkdownCodeBlock";
import { MarkdownFindContext } from "./chat/markdownFindContext";
import {
  authoredMarkdownLinkSource,
  createMarkdownRenderer,
  recordMarkdownLinkSources,
  type MarkdownParseOptions,
} from "./chat/markdownRenderer";
import type { MarkdownExtensions } from "../markdown/wordsHast";
import {
  type MarkdownIslandOptions,
  renderHastWithIslands,
  withProperties,
} from "./chat/markdownIslands";
import type { Element as HastElement, Root as HastRoot } from "hast";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import {
  splitMarkdownStreamBlocks,
  type MarkdownStreamBlocks,
} from "@t3tools/shared/markdownStreamBlocks";
import { MarkdownMermaidCodeBlock } from "./chat/MarkdownMermaidCodeBlock";
import { MarkdownTable } from "./chat/MarkdownTable";
import { MarkdownDetails } from "./chat/MarkdownDetails";
import {
  authoredImageSizeStyle,
  ChatMarkdownAssetImage,
  ChatMarkdownImage,
  ChatMarkdownImageFallback,
  ChatMarkdownVideo,
  MarkdownLinkContext,
  markdownDestination,
  markdownImageCopy,
  resolvePanelFilePath,
  threadPanelRoot,
} from "./chat/ChatMarkdownMedia";
import { MarkdownExternalLinkContent } from "./chat/MarkdownExternalLink";
import { MarkdownFileLink } from "./chat/MarkdownFileLink";
import { canUseMarkdownFileShellActions } from "./chat/MarkdownFileLink.logic";
import { markdownFileChips, type MarkdownLinkBase } from "./chat/markdownFileChips";
import { handleMarkdownFragmentClick } from "./chat/markdownFragments";
import { markdownUrlTransform } from "./chat/markdownUrlTransform";
import { hastHasText, hastPlainTextDeep, hastUrls, plainHastText } from "./chat/markdownHast.logic";
import {
  extractCodeBlock,
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  isClosedCodeFence,
  isPlainTextFence,
  nodeToPlainText,
} from "./chat/MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./chat/markdownActionFailure";

const isAssetNotFoundError = Schema.is(AssetWorkspaceAssetNotFoundError);

interface ChatMarkdownProps {
  renderInsights?: boolean;
  speechOffsets?: boolean;
  previewMarkdownFences?: boolean;
  /** Compact markdown transforms remove blocks before rendering inside a label. */
  inline?: boolean;
  text: string;
  /**
   * A tree that is already parsed and sanitized, with its URLs transformed; positions in it are
   * offsets into `text`. The options that change how `text` parses do nothing then.
   */
  tree?: HastRoot | undefined;
  cwd: string | undefined;
  /**
   * Groups of folders the agent's files can be in, searched in order, each the latest first: where
   * it worked before writing `text`, then its delegates' worktrees. `git` holds the folders
   * `git -C` named, tried only once the workspace has no file for the link. Read when a link opens.
   */
  agentDirectories?:
    | (() => {
        readonly worked: ReadonlyArray<AgentDirectoryGroup>;
        readonly git?: AgentDirectoryGroup;
      })
    | undefined;
  threadRef?: ScopedThreadRef | undefined;
  pullRequestPanelRef?: ScopedThreadRef | undefined;
  projectId?: ProjectId | undefined;
  environmentId?: EnvironmentId | undefined;
  onTaskListChange?: ((input: { markerOffset: number; checked: boolean }) => void) | undefined;
  isStreaming?: boolean;
  /** Identifies a reply to keep its blocks on completion and avoid replaying the fade on remount. */
  streamingId?: string | undefined;
  skills?: ReadonlyArray<ProviderMentionSkill>;
  className?: string;
  lineBreaks?: boolean;
  parseRawHtml?: boolean;
  onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  onRunShellCommand?: ((command: string) => void) | undefined;
  imageBaseDir?: string | undefined;
  /** Sizes the server read for this message's local images; placeholders take them before loading. */
  mediaSizes?: OrchestrationV2MessageMediaSizes | undefined;
  workspaceMutationId?: string | null | undefined;
  onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  /** Keep one object per configuration (a module constant): it keys the shared parse cache. */
  extensions?: MarkdownExtensions | undefined;
  renderContextReference?: ((reference: ChatMarkdownContextReference) => ReactNode) | undefined;
  /** Issue and PR paths belong to the author. Only the forge's media uses the checkout credentials. */
  sourceControlContent?: boolean | undefined;
  /** The change request's repository, when it can differ from the checkout at `cwd`. */
  sourceControlMediaRepository?: string | undefined;
  sourceControlMediaHost?: string | undefined;
  headingLevelOffset?: number | undefined;
}

export interface ChatMarkdownContextReference {
  kind: string;
  contextId: string;
  label: string;
  /** Whether it starts or ends its block, for a reference that renders as a block. */
  leading?: boolean;
  trailing?: boolean;
}

const EMPTY_MARKDOWN_SKILLS: ReadonlyArray<ProviderMentionSkill> = [];
const NO_EXTENSIONS: MarkdownExtensions = {};
const shownStreamingIds = new Set<string>();

const ARTIFACT_TEMPLATE_ICON_BY_KIND = {
  document: FileTextIcon,
  presentation: PresentationIcon,
  spreadsheet: FileSpreadsheetIcon,
  site: GlobeIcon,
  "google-docs": FileTextIcon,
  "google-slides": PresentationIcon,
  "google-sheets": FileSpreadsheetIcon,
  image: ImageIcon,
  email: MailIcon,
  slack: MessageSquareIcon,
} satisfies Record<CodexArtifactTemplateKind, LucideIcon>;

function CodexArtifactTemplateCard(props: {
  readonly template: CodexArtifactTemplate;
  readonly onUse?: ((template: CodexArtifactTemplate) => void) | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const Icon = ARTIFACT_TEMPLATE_ICON_BY_KIND[props.template.artifactKind];
  const presentationLabel = codexArtifactTemplatePresentationLabel(
    props.template.artifactKind,
    messages,
  );

  return (
    <div
      role="group"
      aria-label={gt`${{ name: props.template.displayName }} template`}
      dir={textDirection(props.template.displayName)}
      data-chat-markdown-artifact-template
      className="my-[0.65rem] flex w-full min-w-0 items-center gap-3 rounded-xl border border-border/70 bg-card/60 px-3 py-2.5 text-foreground shadow-xs"
      data-artifact-kind={props.template.artifactKind}
      data-markdown-copy={`${props.template.displayName} (${presentationLabel})\n\n`}
      data-skill-name={props.template.skillName}
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-background text-muted-foreground shadow-xs">
          <Icon aria-hidden className="size-5" />
        </span>
        <div className="min-w-0">
          <div dir="auto" className="truncate text-sm font-medium text-foreground">
            {props.template.displayName}
          </div>
          <div className="text-xs text-muted-foreground">{presentationLabel}</div>
        </div>
      </div>
      {props.onUse ? (
        <Button
          data-thread-find-ignore
          type="button"
          size="sm"
          variant="outline"
          className="shrink-0"
          onClick={() => props.onUse?.(props.template)}
        >
          <T>Use template</T>
        </Button>
      ) : null}
    </div>
  );
}

function orderedListGutterStyle(
  itemValues: ReadonlyArray<unknown>,
  start: unknown,
): { "--list-gutter": string } | undefined {
  const parsedStart = Number.parseInt(String(start ?? 1), 10);
  let number = Number.isNaN(parsedStart) ? 1 : parsedStart;
  let markerWidth = String(number).length;
  for (const value of itemValues) {
    const written = Number.parseInt(String(value ?? ""), 10);
    if (!Number.isNaN(written)) number = written;
    markerWidth = Math.max(markerWidth, String(number).length);
    number += 1;
  }
  if (markerWidth <= 1) return undefined;
  return { "--list-gutter": `${markerWidth + 2}ch` };
}

const GITHUB_ALERT_PRESENTATIONS: Record<
  string,
  { label: string; Icon: typeof InfoIcon; borderClassName: string; titleClassName: string }
> = {
  insight: {
    label: msg("Insight"),
    Icon: StarIcon,
    borderClassName: "border-info",
    titleClassName: "text-info",
  },
  note: {
    label: msg("Note"),
    Icon: InfoIcon,
    borderClassName: "border-blue-500/70",
    titleClassName: "text-blue-600 dark:text-blue-400",
  },
  tip: {
    label: msg("Tip"),
    Icon: LightbulbIcon,
    borderClassName: "border-emerald-500/70",
    titleClassName: "text-emerald-600 dark:text-emerald-400",
  },
  important: {
    label: msg("Important"),
    Icon: MessageSquareWarningIcon,
    borderClassName: "border-purple-500/70",
    titleClassName: "text-purple-600 dark:text-purple-400",
  },
  warning: {
    label: msg("Warning"),
    Icon: TriangleAlertIcon,
    borderClassName: "border-amber-500/70",
    titleClassName: "text-amber-600 dark:text-amber-500",
  },
  caution: {
    label: msg("Caution"),
    Icon: OctagonAlertIcon,
    borderClassName: "border-red-500/70",
    titleClassName: "text-red-600 dark:text-red-400",
  },
};

/** A component per element, with the hast node it renders, as react-markdown typed them. */
type MarkdownComponents = {
  [Tag in keyof React.JSX.IntrinsicElements]?: React.ComponentType<
    React.JSX.IntrinsicElements[Tag] & { node?: HastElement | undefined }
  >;
};

const HOSTED_THREAD_PREFIX = `${DEFAULT_HOSTED_APP_URL.toLowerCase()}/threads/`;

const parseChatThreadLinkHref = (
  href: string,
  environmentId: EnvironmentId | null,
  origins?: ReadonlyArray<string>,
) => {
  // Most markdown links are external https:// URLs or relative paths; skip origin/URL parsing
  // when the href cannot match t3-thread:// or any configured app origin.
  const lowerHref = href.toLowerCase();
  if (lowerHref.startsWith("http://") || lowerHref.startsWith("https://")) {
    const resolvedOrigins = origins ?? threadLinkOrigins(environmentId);
    let matchesOrigin = lowerHref.startsWith(HOSTED_THREAD_PREFIX);
    if (!matchesOrigin) {
      for (let i = 0; i < resolvedOrigins.length; i += 1) {
        const origin = resolvedOrigins[i];
        if (origin && lowerHref.startsWith(origin.toLowerCase())) {
          matchesOrigin = true;
          break;
        }
      }
    }
    if (!matchesOrigin) return null;
    return parseThreadLinkHref(href, resolvedOrigins);
  }
  if (!lowerHref.startsWith("t3-thread://")) return null;
  return parseThreadLinkHref(href, origins ?? threadLinkOrigins(environmentId));
};

const NO_MARKDOWN_EDITORS: ReadonlyArray<EditorId> = [];

type MarkdownServerConfigFields = ReturnType<typeof markdownServerConfigFields>;

function markdownServerConfigFields(config: ServerConfig | null, serverBrowser: boolean) {
  return {
    pullRequestsEnabled: config !== null,
    issuesEnabled: config?.environment.capabilities.issues === true,
    serverBrowser,
    hostOS: config?.environment.platform.os,
    windowsDrivePaths: config?.environment.capabilities.windowsDrivePaths,
    homeDirectory: config?.homeDirectory,
    availableEditors: config?.availableEditors ?? NO_MARKDOWN_EDITORS,
    revealInFileManager:
      config?.shellRevealInFileManager === true && config.availableEditors.includes("file-manager")
        ? (config.shellRevealInFileManagerKind ?? config.environment.platform.os)
        : undefined,
  };
}

function markdownServerConfigFieldsEqual(
  previous: MarkdownServerConfigFields,
  next: MarkdownServerConfigFields,
): boolean {
  return (
    previous.pullRequestsEnabled === next.pullRequestsEnabled &&
    previous.issuesEnabled === next.issuesEnabled &&
    previous.serverBrowser === next.serverBrowser &&
    previous.hostOS === next.hostOS &&
    previous.windowsDrivePaths === next.windowsDrivePaths &&
    previous.homeDirectory === next.homeDirectory &&
    previous.revealInFileManager === next.revealInFileManager &&
    previous.availableEditors.length === next.availableEditors.length &&
    previous.availableEditors.every((editor, index) => editor === next.availableEditors[index])
  );
}

// Compare only markdown config fields to avoid rerendering replies on every provider status push.
const markdownServerConfigFieldsAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const next = markdownServerConfigFields(
      get(serverEnvironment.configValueAtom(environmentId)),
      environmentId !== null &&
        get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
          .serverBrowser === true,
    );
    const previous = Option.getOrNull(get.self<MarkdownServerConfigFields>());
    return previous !== null && markdownServerConfigFieldsEqual(previous, next) ? previous : next;
  }).pipe(Atom.withLabel("markdown-server-config-fields")),
);

interface BlockFileLinkSources {
  readonly hrefs: ReadonlyArray<string>;
  readonly spans: ReadonlyArray<string>;
}

interface PrefixFileLinkSources {
  readonly hrefs: ReadonlySet<string>;
  readonly spans: ReadonlySet<string>;
  readonly key: string;
}

interface PrefixTextFlags {
  readonly hasInsight: boolean;
  readonly mayHaveIssueLink: boolean;
}

const EMPTY_STRINGS: ReadonlyArray<string> = [];
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_PREFIX_FILE_LINK_SOURCES: PrefixFileLinkSources = {
  hrefs: EMPTY_STRING_SET,
  spans: EMPTY_STRING_SET,
  key: "[[],[]]",
};
const EMPTY_PREFIX_TEXT_FLAGS: PrefixTextFlags = {
  hasInsight: false,
  mayHaveIssueLink: false,
};

function blockFileLinkSources(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
): BlockFileLinkSources {
  const rawHrefs = extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(text));
  const hrefs =
    rawHrefs.length === 0
      ? EMPTY_STRINGS
      : rawHrefs
          .filter((href) => !parseComposerContextHref(href))
          .map((href) =>
            encodeMarkdownLinkBoundaryWhitespace(decodeMarkdownLinkEscapes(href), false),
          )
          .map(normalizeMarkdownLinkHrefKey)
          .filter((href) =>
            resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd, homeDirectory),
          );
  const rawSpans = extractInlineCodeSpans(text);
  const spans =
    rawSpans.length === 0
      ? EMPTY_STRINGS
      : rawSpans.filter((span) =>
          resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd, homeDirectory),
        );
  return { hrefs, spans };
}

// Links and code spans never cross blocks: a streamed reply rescans only its open last block.
const MAX_CACHED_BLOCK_CHARS = 2_000_000;
const finishedBlockFileLinkSourcesByConfig = new Map<string, Map<string, BlockFileLinkSources>>();
let cachedBlockChars = 0;

// Finished prefix arrays keep identity across ticks until a block closes, so prefix aggregates
// are looked up in O(1) and GC'd automatically once a checkpoint is superseded.
const prefixFileLinkSourcesByBlocks = new WeakMap<
  ReadonlyArray<string>,
  Map<string, PrefixFileLinkSources>
>();
const prefixTextFlagsByBlocks = new WeakMap<ReadonlyArray<string>, PrefixTextFlags>();

function getPrefixTextFlags(finishedBlocks: ReadonlyArray<string>): PrefixTextFlags {
  if (finishedBlocks.length === 0) return EMPTY_PREFIX_TEXT_FLAGS;
  const cached = prefixTextFlagsByBlocks.get(finishedBlocks);
  if (cached !== undefined) return cached;
  let hasInsight = false;
  let mayHaveIssueLink = false;
  for (let index = 0; index < finishedBlocks.length; index += 1) {
    const block = finishedBlocks[index]!;
    if (!hasInsight && block.includes("★ Insight")) hasInsight = true;
    if (!mayHaveIssueLink && mayContainStandaloneIssueLink(block)) mayHaveIssueLink = true;
    if (hasInsight && mayHaveIssueLink) break;
  }
  const flags: PrefixTextFlags = { hasInsight, mayHaveIssueLink };
  prefixTextFlagsByBlocks.set(finishedBlocks, flags);
  return flags;
}

function getPrefixFileLinkSources(
  finishedBlocks: ReadonlyArray<string>,
  config: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
): PrefixFileLinkSources {
  if (finishedBlocks.length === 0) return EMPTY_PREFIX_FILE_LINK_SOURCES;
  let byConfig = prefixFileLinkSourcesByBlocks.get(finishedBlocks);
  const cached = byConfig?.get(config);
  if (cached !== undefined) return cached;

  let configCache = finishedBlockFileLinkSourcesByConfig.get(config);
  const hrefs = new Set<string>();
  const spans = new Set<string>();
  for (let index = 0; index < finishedBlocks.length; index += 1) {
    const block = finishedBlocks[index]!;
    let sources = configCache?.get(block);
    if (!sources) {
      sources = blockFileLinkSources(block, cwd, imageBaseDir, homeDirectory);
      if (cachedBlockChars + block.length > MAX_CACHED_BLOCK_CHARS) {
        finishedBlockFileLinkSourcesByConfig.clear();
        configCache = undefined;
        cachedBlockChars = 0;
      }
      if (configCache === undefined) {
        configCache = new Map();
        finishedBlockFileLinkSourcesByConfig.set(config, configCache);
      }
      configCache.set(block, sources);
      cachedBlockChars += block.length;
    }
    for (const href of sources.hrefs) hrefs.add(href);
    for (const span of sources.spans) spans.add(span);
  }
  const entry: PrefixFileLinkSources = {
    hrefs,
    spans,
    key: JSON.stringify([[...hrefs], [...spans]]),
  };
  if (byConfig === undefined) {
    byConfig = new Map();
    prefixFileLinkSourcesByBlocks.set(finishedBlocks, byConfig);
  }
  byConfig.set(config, entry);
  return entry;
}

function fileLinkSourcesKey(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
  streamingBlocks: MarkdownStreamBlocks | null,
): string {
  if (!streamingBlocks) {
    const { hrefs, spans } = blockFileLinkSources(text, cwd, imageBaseDir, homeDirectory);
    return JSON.stringify([[...new Set(hrefs)], [...new Set(spans)]]);
  }
  const config = `${cwd ?? ""}\u0000${imageBaseDir ?? ""}\u0000${homeDirectory ?? ""}`;
  const prefix = getPrefixFileLinkSources(
    streamingBlocks.finished,
    config,
    cwd,
    imageBaseDir,
    homeDirectory,
  );
  // The tail block still grows; caching each of its prefixes would only fill the cache.
  const tailSources = blockFileLinkSources(streamingBlocks.tail, cwd, imageBaseDir, homeDirectory);
  let hasNewHref = false;
  for (let index = 0; index < tailSources.hrefs.length; index += 1) {
    if (!prefix.hrefs.has(tailSources.hrefs[index]!)) {
      hasNewHref = true;
      break;
    }
  }
  let hasNewSpan = false;
  for (let index = 0; index < tailSources.spans.length; index += 1) {
    if (!prefix.spans.has(tailSources.spans[index]!)) {
      hasNewSpan = true;
      break;
    }
  }
  if (!hasNewHref && !hasNewSpan) return prefix.key;
  let hrefList: ReadonlyArray<string>;
  if (hasNewHref) {
    const merged = new Set(prefix.hrefs);
    for (const href of tailSources.hrefs) merged.add(href);
    hrefList = [...merged];
  } else {
    hrefList = [...prefix.hrefs];
  }
  let spanList: ReadonlyArray<string>;
  if (hasNewSpan) {
    const merged = new Set(prefix.spans);
    for (const span of tailSources.spans) merged.add(span);
    spanList = [...merged];
  } else {
    spanList = [...prefix.spans];
  }
  return JSON.stringify([hrefList, spanList]);
}

/** As fileLinkSourcesKey, for text that is already parsed. */
function treeFileLinkSourcesKey(tree: HastRoot, base: MarkdownLinkBase): string {
  const hrefs = new Set<string>();
  const spans = new Set<string>();
  for (const node of markdownFileChips(tree, base).keys()) {
    if (node.tagName === "code") spans.add(hastPlainTextDeep(node).trim());
    else {
      const href = node.properties.href ?? chatMarkdownImageSource(node.properties)?.authoredSrc;
      hrefs.add(normalizeMarkdownLinkHrefKey(String(href)));
    }
  }
  return JSON.stringify([[...hrefs], [...spans]]);
}

/** The folder suffixes that tell files with one name apart, as a string that compares by value. */
function fileLinkParentSuffixesKey(
  sourcesKey: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
  windowsDrivePaths: boolean | undefined,
): string {
  const [hrefs, spans] = JSON.parse(sourcesKey) as [string[], string[]];
  const suffixes = buildFileLinkParentSuffixByPath([
    ...hrefs.flatMap(
      (href) =>
        resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd, homeDirectory)?.filePath ?? [],
    ),
    // Inline `C:\x` that MarkdownCode keeps as code is not a chip, so it takes no part in naming.
    ...spans.flatMap((span) => {
      const meta = resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd, homeDirectory);
      return !meta || (windowsDrivePaths === false && isWindowsDrivePath(meta.filePath))
        ? []
        : [meta.filePath];
    }),
  ]);
  return JSON.stringify([...suffixes]);
}

const EMPTY_FILE_LINK_PARENT_SUFFIXES: ReadonlyMap<string, string> = new Map();
const MAX_CACHED_FILE_LINK_SUFFIX_ENTRIES = 500;
const settledFileLinkSuffixCache = new Map<
  string,
  { readonly key: string; readonly map: ReadonlyMap<string, string> }
>();

function parseFileLinkParentSuffixes(key: string): ReadonlyMap<string, string> {
  if (key === "[]") return EMPTY_FILE_LINK_PARENT_SUFFIXES;
  return new Map(JSON.parse(key) as Array<[string, string]>);
}

function settledFileLinkParentSuffixes(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  homeDirectory: string | undefined,
  windowsDrivePaths: boolean | undefined,
): { readonly key: string; readonly map: ReadonlyMap<string, string> } {
  const cacheKey = `${cwd ?? ""}\u0000${imageBaseDir ?? ""}\u0000${homeDirectory ?? ""}\u0000${windowsDrivePaths ?? ""}\u0000${text}`;
  const cached = settledFileLinkSuffixCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const sourcesKey = fileLinkSourcesKey(text, cwd, imageBaseDir, homeDirectory, null);
  const key = fileLinkParentSuffixesKey(
    sourcesKey,
    cwd,
    imageBaseDir,
    homeDirectory,
    windowsDrivePaths,
  );
  const entry = { key, map: parseFileLinkParentSuffixes(key) };
  if (text.length <= 64_000) {
    if (settledFileLinkSuffixCache.size >= MAX_CACHED_FILE_LINK_SUFFIX_ENTRIES) {
      const oldest = settledFileLinkSuffixCache.keys().next().value;
      if (oldest !== undefined) settledFileLinkSuffixCache.delete(oldest);
    }
    settledFileLinkSuffixCache.set(cacheKey, entry);
  }
  return entry;
}

function useChatMarkdownState(
  {
    text,
    tree,
    inline = false,
    cwd,
    agentDirectories,
    threadRef,
    pullRequestPanelRef,
    projectId,
    environmentId: explicitEnvironmentId,
    onTaskListChange,
    isStreaming = false,
    previewMarkdownFences = false,
    skills = EMPTY_MARKDOWN_SKILLS,
    onUseArtifactTemplate,
    onRunShellCommand,
    imageBaseDir,
    mediaSizes,
    workspaceMutationId,
    onImageExpand,
    renderContextReference,
    headingLevelOffset = 0,
    sourceControlContent = false,
    sourceControlMediaRepository,
    sourceControlMediaHost,
  }: ChatMarkdownProps,
  streamingBlocks: MarkdownStreamBlocks | null | undefined,
) {
  const gt = useGT();
  const messages = useMessages();
  const resolvedTheme = useRenderedAppearance();
  const diffThemeName = useDiffThemeName(resolvedTheme);
  const markdownRef = useRef<HTMLElement>(null);
  const mediaRequestId = useRef(0);
  const mediaScopeKey = [
    threadRef?.environmentId,
    threadRef?.threadId,
    explicitEnvironmentId,
    cwd,
    imageBaseDir,
  ].join("\u0000");
  // Hide requests from an old scope even if they resolve before effect cleanup.
  const [localMedia, setLocalMedia] = useState<{
    scope: string;
    preview: ExpandedImagePreview;
  } | null>(null);
  const localMediaPreview = localMedia?.scope === mediaScopeKey ? localMedia.preview : null;
  const closeLocalMediaPreview = () => setLocalMedia(null);
  const showExpandedMedia =
    onImageExpand ??
    ((preview: ExpandedImagePreview) => setLocalMedia({ scope: mediaScopeKey, preview }));
  const [mediaScope, setMediaScope] = useState(mediaScopeKey);
  if (mediaScope !== mediaScopeKey) {
    setMediaScope(mediaScopeKey);
    setLocalMedia(null);
  }
  // Layout cleanup blocks stale requests from reaching onImageExpand before paint.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- layout cleanup invalidates media requests still loading for the old scope before paint
  useLayoutEffect(
    () => () => {
      mediaRequestId.current += 1;
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Leaving the scope invalidates media requests still loading for it.
    [mediaScopeKey],
  );
  const createAssetUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const searchProjectEntries = useAtomQueryRunner(projectEnvironment.searchEntries, {
    reportFailure: false,
  });
  const getFilesystemMetadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    reportFailure: false,
    refresh: true,
  });
  const openPreview = useAtomCommand(previewEnvironment.open, {
    reportFailure: false,
  });
  const openFileLink = use(FileLinkOpenerContext);
  const pullRequestLinking = usePullRequestLinking(threadRef?.environmentId);
  const environmentId = threadRef?.environmentId ?? explicitEnvironmentId ?? null;
  const expandMedia = (preview: ExpandedImagePreview) => {
    if (!sourceControlContent) {
      showExpandedMedia(preview);
      return;
    }
    const requestId = ++mediaRequestId.current;
    void resolveMarkdownImageGallery(preview, {
      cwd,
      threadRef,
      environmentId: environmentId ?? undefined,
      sourceControlMedia: sourceControlContent,
      sourceControlMediaRepository,
      sourceControlMediaHost,
      httpBaseUrl:
        environmentId === null ? undefined : readPreparedConnection(environmentId)?.httpBaseUrl,
      createAssetUrl,
    }).then(
      (resolved) => {
        if (mediaRequestId.current === requestId) showExpandedMedia(resolved);
      },
      () => {
        if (mediaRequestId.current === requestId)
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Media unavailable`,
              description: gt`Reconnect to this environment and open the media again.`,
            }),
          );
      },
    );
  };
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const isClientHost = useAtomValue(clientHostEnvironmentAtom(environmentId));
  const remoteOpen = useRemoteOpenResolution(environmentId);
  const downloadFile = useFileDownload(environmentId);
  const copyFile = useFileCopy(environmentId);
  const canUseShellActions =
    canOperateHost &&
    canUseMarkdownFileShellActions(environmentId, remoteOpen.state.mode, remoteOpen.isResolved);
  const openMarkdownMedia = (
    source: string,
    resolveFilePath?: () => Promise<string>,
    clickedImage?: HTMLImageElement | null,
  ) => {
    const requestId = ++mediaRequestId.current;
    const resolvePreview = async () =>
      resolveMarkdownMediaPreview({
        source,
        resolvedFilePath: await resolveFilePath?.(),
        cwd,
        threadRef,
        environmentId: environmentId ?? undefined,
        sourceControlMedia: sourceControlContent,
        sourceControlMediaRepository,
        sourceControlMediaHost,
        // Read the connection on click; reconnect replaces it, and subscriptions would refresh every markdown
        // context.
        httpBaseUrl:
          environmentId === null ? undefined : readPreparedConnection(environmentId)?.httpBaseUrl,
        createAssetUrl,
        onOpenFile: threadRef
          ? (path) =>
              useRightPanelStore
                .getState()
                .openFile(threadRef, resolvePanelFilePath(threadRef, projectPanelPath(path), cwd))
          : undefined,
      });
    void resolvePreview().then(
      (preview) => {
        if (preview && mediaRequestId.current === requestId) {
          const selected = preview.images[preview.index];
          expandMedia(
            selected && selected.type !== "video" && markdownRef.current
              ? markdownImageGallery(clickedImage ?? markdownRef.current, selected)
              : preview,
          );
        }
      },
      (error: unknown) => {
        if (mediaRequestId.current !== requestId) return;
        let description =
          thrownErrorMessage(error, messages) ??
          gt`The file could not be loaded. It may have been moved or deleted.`;
        if (
          isAssetNotFoundError(error) &&
          error.resource._tag === "media-file" &&
          environmentId !== null
        ) {
          // The connection may resolve while the media lookup is pending.
          const target = readPreparedConnection(environmentId)?.target ?? null;
          if (
            target !== null &&
            resolveRemoteOpenState({
              target,
              routes: [],
              remoteOpenTargets: undefined,
              isDesktopRenderer: window.desktopBridge !== undefined,
              hostEnvironmentId: appAtomRegistry.get(hostEnvironmentIdAtom),
            }).mode !== "local-exec"
          ) {
            description = gt`The file was not found on ${{ machine: target.label }} at ${{ path: error.checkedPath ?? error.resource.path }}.`;
          }
        }
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Media unavailable`,
            description,
          }),
        );
      },
    );
  };
  const {
    pullRequestsEnabled,
    issuesEnabled,
    availableEditors,
    revealInFileManager,
    hostOS,
    serverBrowser,
    windowsDrivePaths,
    homeDirectory,
  } = useAtomValue(markdownServerConfigFieldsAtom(environmentId));
  const canPreviewFiles =
    threadRef !== undefined &&
    canOperatePreview &&
    (isPreviewSupportedInRuntime() || serverBrowser);
  const revealInFileManagerLabel =
    revealInFileManager === undefined
      ? undefined
      : revealInFileManager === "finder" ||
          revealInFileManager === "file-explorer" ||
          revealInFileManager === "files"
        ? revealInFileExplorerLabelForKind(revealInFileManager, messages)
        : revealInFileExplorerLabelForOs(revealInFileManager, messages);
  const projects = useProjects();
  const issueProjects = projects.filter((project) => project.environmentId === environmentId);
  const resolvedStreamingBlocks =
    streamingBlocks !== undefined
      ? streamingBlocks
      : isStreaming
        ? splitMarkdownStreamBlocks(text)
        : null;
  // Only text naming a standalone tracker asks for its bindings, whose read probes the tracker.
  const hasStandaloneIssueLink =
    issuesEnabled &&
    environmentId !== null &&
    (resolvedStreamingBlocks !== null
      ? getPrefixTextFlags(resolvedStreamingBlocks.finished).mayHaveIssueLink ||
        mayContainStandaloneIssueLink(resolvedStreamingBlocks.tail)
      : mayContainStandaloneIssueLink(tree ? hastUrls(tree).join("\n") : text));
  const issueTrackers =
    useEnvironmentQuery(
      hasStandaloneIssueLink && environmentId !== null
        ? issueTrackerEnvironment.connections({ environmentId, input: {} })
        : null,
    ).data ?? undefined;
  const [preferredEditor] = usePreferredEditor(availableEditors);
  const preferredEditorMenuLabel = openInEditorMenuLabel(preferredEditor, messages);
  const openInPreferredEditor = useOpenInPreferredEditor(environmentId, availableEditors, cwd);
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });
  const revealFileInFileManager = (filePath: string) => {
    if (environmentId === null) {
      return Promise.resolve(
        AsyncResult.failure<void, PreferredEditorEnvironmentRequiredError>(
          Cause.fail(new PreferredEditorEnvironmentRequiredError({ targetPath: filePath })),
        ),
      );
    }
    if (!readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return Promise.resolve(
        AsyncResult.failure<void, Error>(
          Cause.fail(new Error(gt`This connection cannot reveal files on this environment.`)),
        ),
      );
    }
    return openInEditor({
      environmentId,
      input: { cwd: filePath, editor: "file-manager", reveal: true },
    });
  };
  const handleCopy = (event: ReactClipboardEvent<HTMLElement>) => {
    const selection = event.currentTarget.ownerDocument.getSelection();
    if (!selection || selection.isCollapsed || !event.clipboardData) return;
    const payload = chatMarkdownClipboardPayload(selection);
    if (!payload) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", payload.text);
    const fragment = event.clipboardData.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME);
    event.clipboardData.setData(
      "text/html",
      fragment
        ? encodeComposerContextClipboardHtml(payload.text, fragment, payload.html)
        : payload.html,
    );
  };
  const openChangeRequestLink = useOpenChangeRequestLink(threadRef, pullRequestPanelRef, projectId);
  const startDeferredLinkOpen = () =>
    startDeferredChangeRequestLinkOpen(pullRequestPanelRef ?? threadRef);
  const openIssueLink = useOpenIssueLink(threadRef, pullRequestPanelRef);
  const openDeferredMarkdownLink = useOpenLink(threadRef);
  const openInSystemBrowser = useOpenInSystemBrowser(environmentId);
  const openExternalLink = (href: string) =>
    openInSystemBrowser(href).catch((cause: unknown) => {
      reportMarkdownActionFailure({ operation: "open-link-external", target: href }, cause);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Unable to open in browser`,
          description: thrownErrorMessage(cause, messages) ?? gt`An error occurred.`,
        }),
      );
    });
  // Subscribe so hydrated settings apply before the anchor synchronously decides whether to intercept _blank.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  const mathEnabled = useClientSettings((settings) => settings.mathRenderingEnabled);
  // Keyed by the suffixes, not the text or its links, so streamed text keeps the renderer context,
  // and every block reading it, unchanged until a second file with the same name appears.
  // A template literal marks a key as a string, so the compiler memoizes on its value.
  const settledSuffixes =
    !sourceControlContent && !tree && !resolvedStreamingBlocks
      ? settledFileLinkParentSuffixes(text, cwd, imageBaseDir, homeDirectory, windowsDrivePaths)
      : null;
  const fileLinksKey =
    settledSuffixes !== null
      ? ""
      : sourceControlContent
        ? EMPTY_PREFIX_FILE_LINK_SOURCES.key
        : // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- Keep the key a primitive for React Compiler.
          `${tree ? treeFileLinkSourcesKey(tree, { cwd, dir: imageBaseDir ?? cwd, homeDirectory, windowsDrivePaths }) : fileLinkSourcesKey(text, cwd, imageBaseDir, homeDirectory, resolvedStreamingBlocks)}`;
  const parentSuffixesKey =
    settledSuffixes !== null
      ? settledSuffixes.key
      : // oxlint-disable-next-line typescript/no-unnecessary-template-expression -- Keep the key a primitive for React Compiler.
        `${fileLinkParentSuffixesKey(fileLinksKey, cwd, imageBaseDir, homeDirectory, windowsDrivePaths)}`;
  const fileLinkParentSuffixByPath =
    settledSuffixes !== null ? settledSuffixes.map : parseFileLinkParentSuffixes(parentSuffixesKey);
  const resolveThreadPullRequest = (
    href: string,
  ): (ThreadPullRequestKey & { readonly url: string }) | null => {
    if (
      threadRef === undefined ||
      readThreadShell(threadRef) === null ||
      !pullRequestLinking.canLink(href)
    )
      return null;
    const parsed = sourceControlClients.parseChangeRequestUrl(href)?.link;
    return parsed === undefined ? null : { ...parsed, url: href };
  };
  const linkedThreadPullRequestFor = (href: string) => {
    if (threadRef === undefined || !pullRequestLinking.isLinked(readThreadShell(threadRef), href))
      return null;
    const parsed = sourceControlClients.parseChangeRequestUrl(href)?.link;
    return parsed === undefined ? null : { ...parsed, url: href };
  };
  const updateThreadPullRequestLink = async (href: string, linked: boolean) => {
    if (threadRef === undefined || (!linked && linkedThreadPullRequestFor(href) === null)) return;
    if (!readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope)) return;
    await pullRequestLinking.changeLink(threadRef, href, linked);
  };
  const openExternalLinkInPreview = (url: string) => {
    if (!threadRef || !canOperatePreview) {
      return Promise.resolve(
        AsyncResult.failure<void, BrowserPreviewUnavailableError>(
          Cause.fail(
            new BrowserPreviewUnavailableError({
              message: gt`Preview access is unavailable for this client.`,
            }),
          ),
        ),
      );
    }
    return openUrlInPreview({ threadRef, url, openPreview }).then((result) => {
      if (result._tag === "Success") recordVisitForThread(threadRef, url);
      else if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        if (isBrowserSettingsReadError(error)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Unable to open link in browser`,
              description: error.message,
            }),
          );
        }
      }
      return result;
    });
  };
  const openMarkdownFileInPreview = (path: string) => {
    const preparedConnection = threadRef ? readPreparedConnection(threadRef.environmentId) : null;
    if (!threadRef || !canOperatePreview || preparedConnection === null) {
      return Promise.resolve(
        AsyncResult.failure<void, BrowserPreviewUnavailableError>(
          Cause.fail(
            new BrowserPreviewUnavailableError({
              message: gt`Environment is not connected.`,
            }),
          ),
        ),
      );
    }
    return openFileInPreview({
      threadRef,
      filePath: path,
      workspaceRoot: cwd,
      httpBaseUrl: preparedConnection.httpBaseUrl,
      createAssetUrl,
      openPreview,
    });
  };
  const findWorkspaceFileMatch = async (fileLinkMeta: MarkdownFileLinkMeta) => {
    const workspaceRelativePath = fileLinkMeta.workspaceLookupPath;
    if (
      !workspaceRelativePath ||
      !cwd ||
      environmentId === null ||
      !readEnvironmentScope(environmentId, AuthFilesystemReadScope)
    ) {
      return null;
    }
    // A `./` path names its file exactly: never searched for, but an agent's folder can have it.
    const exactPath = workspaceRelativePath.replace(/^(?:\.[\\/]+)+/, "");
    if (workspaceLinkLookupQuery(exactPath, cwd) === null) return null;
    const basenameLookup = needsWorkspaceBasenameLookup(workspaceRelativePath);
    // Search can be truncated or still scanning, so it cannot rule out the literal
    // path. A path with a folder opens as written whenever it exists.
    if (!basenameLookup) {
      const metadata = await getFilesystemMetadata({
        environmentId,
        input: { paths: [resolveWorkspaceFilePath(exactPath, cwd)] },
      });
      if (metadata._tag !== "Success" || metadata.value.entries[0] !== null) return null;
    }
    const searchRoot = async (root: string) => {
      const rootQuery = workspaceLinkLookupQuery(workspaceRelativePath, root);
      if (rootQuery === null) return { root, entries: [] };
      const result = await searchProjectEntries({
        environmentId,
        input: {
          cwd: root,
          query: rootQuery,
          limit: WORKSPACE_BASENAME_LOOKUP_LIMIT,
          kind: "file",
        },
      });
      return { root, entries: result._tag === "Success" ? result.value.entries : [] };
    };
    const own = await searchRoot(cwd);
    const ownMatch = pickWorkspaceLinkMatch(workspaceRelativePath, cwd, own.entries);
    if (ownMatch !== null) return ownMatch;
    const threadProjectId = threadRef ? readThreadShell(threadRef)?.projectId : undefined;
    const otherRoots = projects.flatMap((project) =>
      project.environmentId === environmentId &&
      project.id !== threadProjectId &&
      project.workspaceRoot !== cwd
        ? [project.workspaceRoot]
        : [],
    );
    let projectSearches: ReadonlyArray<typeof own> = [];
    const caseInsensitiveMatch = () =>
      pickCaseInsensitiveLinkMatch(workspaceRelativePath, own, projectSearches);
    if (otherRoots.length === 0 && !agentDirectories) return caseInsensitiveMatch();
    // Another project's file never replaces a thread-local file the search missed.
    if (basenameLookup) {
      const metadata = await getFilesystemMetadata({
        environmentId,
        input: { paths: [resolveWorkspaceFilePath(workspaceRelativePath, cwd)] },
      });
      if (metadata._tag !== "Success" || metadata.value.entries[0] !== null) return null;
    }
    if (otherRoots.length > 0) {
      projectSearches = await Promise.all(otherRoots.map(searchRoot));
      const projectMatch = pickProjectLinkMatch(workspaceRelativePath, [own, ...projectSearches]);
      if (projectMatch !== null) return projectMatch;
    }
    if (!agentDirectories) return caseInsensitiveMatch();
    // An unresolved project lookup falls back to the agent's working directories.
    const directories = agentDirectories();
    const beyondWorkspace = (group: AgentDirectoryGroup) => () =>
      Promise.resolve()
        .then(group)
        .then(
          (roots) => roots.filter((root) => root !== cwd),
          () => [],
        );
    const literalFile = async (roots: ReadonlyArray<string>) => {
      const paths = roots.map((root) => resolveWorkspaceFilePath(exactPath, root));
      const metadata = await getFilesystemMetadata({ environmentId, input: { paths } });
      if (metadata._tag !== "Success") return null;
      return paths.find((_, index) => metadata.value.entries[index]?.kind === "file") ?? null;
    };
    const findIn = (groups: ReadonlyArray<AgentDirectoryGroup>) =>
      findAgentReplyFile(
        workspaceRelativePath,
        groups.map(beyondWorkspace),
        literalFile,
        searchRoot,
      );
    return (
      (await findIn(directories.worked)) ??
      caseInsensitiveMatch() ??
      (directories.git ? findIn([directories.git]) : null)
    );
  };
  const openFileInPanel = (
    fileLinkMeta: MarkdownFileLinkMeta,
    panelPath: string,
    isDirectory: boolean,
  ) => {
    if (!threadRef) return;
    if (isDirectory) {
      useRightPanelStore
        .getState()
        .openFile(threadRef, resolvePanelFilePath(threadRef, panelPath, cwd));
      return;
    }
    const openAt = (path: string) =>
      openFileLink(threadRef, resolvePanelFilePath(threadRef, path, cwd), fileLinkMeta.line);
    if (
      fileLinkMeta.workspaceLookupPath === null ||
      !cwd ||
      workspaceLinkLookupQuery(panelPath, cwd) === null
    ) {
      openAt(panelPath);
      return;
    }
    // Anything the user opens in this panel meanwhile, such as a file from the picker, wins.
    const panelRef = rightPanelHostRef(threadRef);
    const panelKey = scopedThreadKey(panelRef);
    const userActionRevision = useRightPanelStore.getState().markUserAction(panelRef);
    const openPanel = startPanelOpen();
    void (async () => {
      const match = await findWorkspaceFileMatch(fileLinkMeta);
      if (
        scopedThreadKey(rightPanelHostRef(threadRef)) !== panelKey ||
        useRightPanelStore.getState().getUserActionRevision(panelRef) !== userActionRevision
      )
        return;
      openPanel(() => openAt(match === null ? panelPath : projectPanelPath(match)));
    })();
  };
  // The diff panel shows the route thread, so a guest thread (side chat) or another folder's link
  // offers no diff.
  const resolveOpenInDiff = (fileLinkMeta: MarkdownFileLinkMeta) => {
    const linkPath = fileLinkMeta.workspaceRelativePath;
    if (!threadRef || linkPath === null || !cwd || cwd !== threadPanelRoot(threadRef)) return null;
    if (scopedThreadKey(rightPanelHostRef(threadRef)) !== scopedThreadKey(threadRef)) return null;
    const found = findLatestTurnChangingFile(readThreadCheckpointSummaries(threadRef), linkPath);
    if (found === null) return null;
    return () => {
      useDiffPanelStore.getState().selectTurn(threadRef, found.summary.runId, found.path);
      useRightPanelStore.getState().open(threadRef, "diff");
    };
  };
  const fileLinkChip = (
    fileLinkMeta: MarkdownFileLinkMeta,
    copyMarkdown: string,
    // Read aloud says a path in code and a link labelled with its file, not an image.
    spoken: boolean,
    mediaSource?: string,
    // A link's own descriptive label, which then renders as the link instead of a chip.
    linkLabel?: ReactNode,
  ) => {
    const resolveHostPath = () =>
      resolveMarkdownFileHostPath({
        meta: fileLinkMeta,
        cwd,
        findWorkspaceMatch: () => findWorkspaceFileMatch(fileLinkMeta),
      });
    const appIcon = appLinkIcon(fileLinkMeta.filePath, hostOS);
    const isAppBundle = hostOS === "darwin" && fileLinkMeta.filePath.endsWith(".app");
    const canOpenApp =
      environmentId !== null &&
      isAppBundle &&
      isClientHost &&
      canOperateHost &&
      availableEditors.includes("file-manager");
    const mediaPath = mediaSource ?? fileLinkMeta.filePath;
    const canPreviewMedia =
      mediaMimeTypeFromExtension(
        fileLinkMeta.basename.slice(fileLinkMeta.basename.lastIndexOf(".")),
      ) !== null;
    const panelPath =
      fileLinkMeta.workspaceRelativePath !== null
        ? projectPanelPath(fileLinkMeta.workspaceRelativePath)
        : !canPreviewMedia && isHostPath(fileLinkMeta.filePath)
          ? fileLinkMeta.filePath
          : null;

    return (
      <MarkdownFileLink
        environmentId={environmentId}
        href={fileLinkMeta.targetPath}
        targetPath={fileLinkMeta.targetPath}
        iconPath={
          appIcon && cwd
            ? resolveWorkspaceFilePath(fileLinkMeta.filePath, cwd)
            : fileLinkMeta.filePath
        }
        appIcon={appIcon}
        workspaceRelativePath={fileLinkMeta.workspaceRelativePath}
        panelPath={isAppBundle ? null : panelPath}
        label={fileLinkLabel(
          {
            path: fileLinkMeta.filePath,
            ...(fileLinkMeta.line !== undefined ? { line: fileLinkMeta.line } : {}),
            ...(fileLinkMeta.column !== undefined ? { column: fileLinkMeta.column } : {}),
            ...(fileLinkMeta.endLine !== undefined ? { endLine: fileLinkMeta.endLine } : {}),
          },
          fileLinkParentSuffixByPath,
        )}
        spoken={spoken}
        copyMarkdown={copyMarkdown}
        theme={resolvedTheme}
        threadRef={threadRef}
        onOpen={
          canOpenApp
            ? async () =>
                openInEditor({
                  environmentId,
                  input: { cwd: (await resolveHostPath()).absolutePath, editor: "file-manager" },
                })
            : canUseShellActions
              ? async () =>
                  openInPreferredEditor(
                    markdownFileEditorTarget(fileLinkMeta, await resolveHostPath()),
                  )
              : undefined
        }
        resolveDragPath={async () =>
          resolveLiteralFilePath((await resolveHostPath()).absolutePath, cwd ?? "")
        }
        resolveCopyPaths={async () =>
          markdownFileCopyPaths(fileLinkMeta, await resolveHostPath(), cwd)
        }
        onOpenInPanel={(path, isDirectory) => openFileInPanel(fileLinkMeta, path, isDirectory)}
        resolveOpenInDiff={() => resolveOpenInDiff(fileLinkMeta)}
        onOpenMedia={
          threadRef && canPreviewMedia
            ? () => openMarkdownMedia(mediaPath, async () => (await resolveHostPath()).absolutePath)
            : undefined
        }
        openInEditorMenuLabel={canOpenApp ? gt`Open app` : preferredEditorMenuLabel}
        onReveal={
          canUseShellActions && revealInFileManagerLabel !== undefined
            ? async () => revealFileInFileManager((await resolveHostPath()).absolutePath)
            : undefined
        }
        revealLabel={revealInFileManagerLabel}
        onDownload={
          downloadFile && cwd && !isAppBundle
            ? () =>
                downloadFile(
                  cwd,
                  resolveHostPath().then(({ absolutePath }) => absolutePath),
                )
            : undefined
        }
        onCopyFile={
          copyFile && cwd && !isAppBundle
            ? () =>
                copyFile(
                  cwd,
                  resolveHostPath().then(({ absolutePath }) => absolutePath),
                )
            : undefined
        }
        onOpenInBrowser={
          canPreviewFiles && isBrowserPreviewFile(fileLinkMeta.filePath)
            ? () => openMarkdownFileInPreview(fileLinkMeta.filePath)
            : undefined
        }
      >
        {linkLabel}
      </MarkdownFileLink>
    );
  };

  const componentState = {
    agentDirectories,
    canOperateHost,
    canOperatePreview,
    cwd,
    diffThemeName,
    environmentId,
    expandMedia,
    fileLinkChip,
    sourceControlContent,
    sourceControlMediaRepository,
    sourceControlMediaHost,
    renderContextReference,
    headingLevelOffset,
    homeDirectory,
    imageBaseDir,
    mediaSizes,
    workspaceMutationId,
    inline,
    mathEnabled,
    isStreaming,
    previewMarkdownFences,
    linkTargetPreference,
    onTaskListChange,
    onUseArtifactTemplate,
    onRunShellCommand,
    openChangeRequestLink,
    startDeferredLinkOpen,
    openIssueLink,
    openDeferredMarkdownLink,
    openExternalLink,
    openExternalLinkInPreview,
    openMarkdownMedia,
    projectId,
    projects,
    issueProjects,
    issueTrackers,
    linkedThreadPullRequestFor,
    resolveThreadPullRequest,
    resolvedTheme,
    pullRequestsEnabled,
    issuesEnabled,
    skills,
    threadOrigins: threadLinkOrigins(environmentId),
    threadRef,
    updateThreadPullRequestLink,
    windowsDrivePaths,
  };
  return {
    componentState,
    handleCopy,
    markdownRef,
    localMediaPreview,
    closeLocalMediaPreview,
  };
}

const ChatMarkdownRendererContext = React.createContext<
  ReturnType<typeof useChatMarkdownState>["componentState"]
>(null!);

// Isolate streamed source text from the renderer context; only offset-based renderers need it.
const ChatMarkdownTextContext = React.createContext("");
// Bumps only when a reused pre-parsed tree (e.g. FileMarkdownPreview) updates authored link syntax.
const ChatMarkdownLinkRevisionContext = React.createContext(0);

// A quote card is a block. These say nothing else shares its paragraph or list item on that side.
const LIST_MARKER = String.raw`(?:[-*+]|\d+[.)])[ \t]+`;
const CITATION_LEADS_BLOCK = new RegExp(
  String.raw`(?:(?:^|\n[ \t]*\n)[ \t>]*(?:${LIST_MARKER})?|\n[ \t>]*${LIST_MARKER})$`,
);
const CITATION_ENDS_BLOCK = new RegExp(
  String.raw`^[ \t]*(?:$|\n[ \t]*(?:\n|$)|\n[ \t>]*${LIST_MARKER})`,
);

// Native word selection stops at spaces, dots and hyphens, so a double-click takes the whole snippet.
function selectInlineCode(event: ReactMouseEvent<HTMLElement>) {
  const code = (event.target as Element).closest("code[data-inline-code]");
  if (code) event.currentTarget.ownerDocument.getSelection()?.selectAllChildren(code);
}

function markdownHeadingRenderer(level: 1 | 2 | 3 | 4 | 5 | 6) {
  const Tag = `h${level}` as const;
  return function MarkdownHeading({
    node: _node,
    ...props
  }: ComponentProps<typeof Tag> & { node?: HastElement | undefined }) {
    const { headingLevelOffset } = use(ChatMarkdownRendererContext);
    return (
      <Tag
        {...props}
        aria-level={headingLevelOffset > 0 ? Math.min(level + headingLevelOffset, 6) : undefined}
      />
    );
  };
}

function MarkdownCode({
  node,
  children,
  className,
  ...props
}: ComponentProps<"code"> & { node?: HastElement | undefined }) {
  const {
    cwd,
    homeDirectory,
    imageBaseDir,
    fileLinkChip,
    sourceControlContent,
    windowsDrivePaths,
  } = use(ChatMarkdownRendererContext);
  if (!sourceControlContent && node?.properties?.dataInlineCode != null) {
    const codeText = nodeToPlainText(children);
    const fileLinkMeta = resolveInlineCodeFileLinkMeta(
      codeText.trim(),
      cwd,
      imageBaseDir ?? cwd,
      homeDirectory,
    );
    // Code is linked by its shape alone. On a host that cannot open drive paths, `C:\x` names a
    // file on another machine, so it stays code instead of a chip that opens nothing.
    if (
      fileLinkMeta &&
      (windowsDrivePaths !== false || !isWindowsDrivePath(fileLinkMeta.filePath))
    ) {
      return fileLinkChip(
        fileLinkMeta,
        `\`${codeText}\``,
        true,
        inlineCodeFilePathCandidate(codeText) ?? codeText.trim(),
      );
    }
  }
  return (
    <code {...props} className={className}>
      {children}
    </code>
  );
}

const CHAT_MARKDOWN_COMPONENTS = {
  h1: markdownHeadingRenderer(1),
  h2: markdownHeadingRenderer(2),
  h3: markdownHeadingRenderer(3),
  h4: markdownHeadingRenderer(4),
  h5: markdownHeadingRenderer(5),
  h6: markdownHeadingRenderer(6),
  div: function MarkdownDiv({ node, children, ...props }) {
    const { onUseArtifactTemplate } = use(ChatMarkdownRendererContext);
    const artifactTemplate = artifactTemplateFromHastProperties(node?.properties);
    if (artifactTemplate) {
      return (
        <CodexArtifactTemplateCard template={artifactTemplate} onUse={onUseArtifactTemplate} />
      );
    }
    return <div {...props}>{children}</div>;
  },
  p: function MarkdownParagraph({ node: _node, children, ...props }) {
    const { skills, threadRef, environmentId } = use(ChatMarkdownRendererContext);
    return (
      <p {...props}>
        {renderSkillInlineMarkdownChildren(children, skills, threadRef, environmentId)}
      </p>
    );
  },
  blockquote: function MarkdownBlockquote({ node: _node, children, ...props }) {
    const m = useMessages();
    const alertKind = String((props as Record<string, unknown>)["data-alert"] ?? "");
    const alert = GITHUB_ALERT_PRESENTATIONS[alertKind];
    if (!alert) {
      return <blockquote {...props}>{children}</blockquote>;
    }
    return (
      <div
        role="note"
        data-markdown-alert={alertKind}
        dir={props.dir}
        className={cn("my-1 border-s-2 ps-3", alert.borderClassName)}
      >
        <p
          data-thread-find-ignore="true"
          data-markdown-alert-label=""
          className={cn("flex items-center gap-1.5 font-medium", alert.titleClassName)}
        >
          <alert.Icon aria-hidden className="size-3.5 shrink-0" />
          {m(alert.label)}
        </p>
        {children}
      </div>
    );
  },
  ol: function MarkdownOrderedList({ node, start, style, ...props }) {
    const itemValues =
      node?.children?.flatMap((child) =>
        child.type === "element" && child.tagName === "li" ? [child.properties.value] : [],
      ) ?? [];
    const gutterStyle = orderedListGutterStyle(itemValues, start);
    return (
      <ol {...props} start={start} style={gutterStyle ? { ...style, ...gutterStyle } : style} />
    );
  },
  li: function MarkdownListItem({ node: _node, children, ...props }) {
    const { skills, threadRef, environmentId } = use(ChatMarkdownRendererContext);
    return (
      <li {...props}>
        {renderSkillInlineMarkdownChildren(children, skills, threadRef, environmentId)}
      </li>
    );
  },
  th: function MarkdownTableHeaderCell({ node: _node, children, ...props }) {
    const { skills, threadRef, environmentId } = use(ChatMarkdownRendererContext);
    return (
      <th {...props}>
        {renderSkillInlineMarkdownChildren(children, skills, threadRef, environmentId)}
      </th>
    );
  },
  td: function MarkdownTableCell({ node: _node, children, ...props }) {
    const { skills, threadRef, environmentId } = use(ChatMarkdownRendererContext);
    return (
      <td {...props}>
        {renderSkillInlineMarkdownChildren(children, skills, threadRef, environmentId)}
      </td>
    );
  },
  input: function MarkdownInput({ node, type, checked, disabled: _disabled, ...props }) {
    const gt = useGT();
    const { onTaskListChange } = use(ChatMarkdownRendererContext);
    const markerOffset = node?.position?.start.offset;
    if (type !== "checkbox" || !onTaskListChange || markerOffset === undefined) {
      return (
        <input
          {...props}
          type={type}
          checked={type === "checkbox" ? checked === true : checked}
          disabled={_disabled}
          readOnly={type === "checkbox"}
        />
      );
    }
    return (
      <input
        {...props}
        type="checkbox"
        name="markdown-task"
        aria-label={gt`Toggle task`}
        checked={checked === true}
        onChange={(event) => {
          onTaskListChange({ markerOffset, checked: event.currentTarget.checked });
        }}
      />
    );
  },
  a: function MarkdownAnchor({ node, href, children, title: _title, ...props }) {
    const m = useMessages();
    const gt = useGT();
    const {
      canOperateHost,
      canOperatePreview,
      cwd,
      environmentId,
      homeDirectory,
      imageBaseDir,
      sourceControlContent,
      threadRef,
      openMarkdownMedia,
      openChangeRequestLink,
      startDeferredLinkOpen,
      openIssueLink,
      openDeferredMarkdownLink,
      linkTargetPreference,
      openExternalLink,
      openExternalLinkInPreview,
      projectId,
      projects,
      issueProjects,
      issueTrackers,
      linkedThreadPullRequestFor,
      resolveThreadPullRequest,
      pullRequestsEnabled,
      issuesEnabled,
      updateThreadPullRequestLink,
      fileLinkChip,
      renderContextReference,
      threadOrigins,
      windowsDrivePaths,
    } = use(ChatMarkdownRendererContext);
    const citation = href ? parseAssistantCitationHref(href) : null;
    const contextReference = href ? parseComposerContextHref(href) : null;
    // Only these embeds depend on the text around them. Reading it for every link would render
    // each one again, and scan the whole message, on every streamed update.
    const text = citation || contextReference ? use(ChatMarkdownTextContext) : "";
    const before = node?.position?.start.offset;
    const after = node?.position?.end.offset;
    // Functions, as most links are not cards and `text` can be long.
    const leadsBlock = () =>
      before !== undefined && CITATION_LEADS_BLOCK.test(text.slice(0, before));
    const endsBlock = () => after !== undefined && CITATION_ENDS_BLOCK.test(text.slice(after));
    if (citation) {
      return (
        <AssistantCitationEmbed
          citation={citation}
          threadRef={threadRef ?? null}
          leading={leadsBlock()}
          trailing={endsBlock()}
        />
      );
    }
    const threadLink = href ? parseChatThreadLinkHref(href, environmentId, threadOrigins) : null;
    if (threadLink) {
      const written = hastPlainTextDeep(node);
      // An autolink's text is its own URL, which is no label.
      const label =
        written && parseChatThreadLinkHref(written, environmentId, threadOrigins) === null
          ? written
          : null;
      return environmentId ? (
        <MarkdownThreadLink
          environmentId={environmentId}
          threadRef={threadRef}
          link={threadLink}
          label={label}
        />
      ) : (
        <span>{label ?? gt`Thread`}</span>
      );
    }
    if (contextReference) {
      const label = hastPlainTextDeep(node) || contextReference.contextId;
      return renderContextReference ? (
        renderContextReference({
          ...contextReference,
          label,
          leading: leadsBlock(),
          trailing: endsBlock(),
        })
      ) : (
        <span>{label}</span>
      );
    }
    const workflowRun = href ? parseWorkflowRunHref(href) : null;
    if (workflowRun) {
      return (
        <Link
          to="/workflows"
          search={{ env: workflowRun.environmentId, run: workflowRun.runId }}
          className={props.className}
          data-markdown-image-link={!hastHasText(node) || undefined}
        >
          <MarkdownLinkContext value>{children}</MarkdownLinkContext>
        </Link>
      );
    }
    // Prose is linked by its shape alone. On a host that cannot open drive paths, `C:\x` names a
    // file on another machine, so it stays text instead of a chip that opens nothing.
    if (windowsDrivePaths === false && "data-bare-drive-path" in props) return children;
    const normalizedHref = href ? normalizeMarkdownLinkHrefKey(href) : "";
    if (
      sourceControlContent &&
      (parseMarkdownFileLink(normalizedHref) || isLocalEditorFileHref(normalizedHref))
    )
      return children;
    const fileLinkMeta =
      !sourceControlContent && normalizedHref
        ? resolveMarkdownFileLinkMeta(normalizedHref, cwd, imageBaseDir ?? cwd, homeDirectory)
        : null;
    if (!fileLinkMeta) {
      const faviconHost = resolveExternalWebLinkHost(href);
      const hasText = hastHasText(node);
      const pullRequestAutolink = String(
        (props as Record<string, unknown>)["data-pull-request-autolink"] ?? "",
      );
      const pullRequestCopy =
        pullRequestAutolink === "commit"
          ? /\/commit\/([0-9a-f]{7,40})$/iu.exec(href ?? "")?.[1]
          : pullRequestAutolink === "reference" || pullRequestAutolink === "mention"
            ? plainHastText(node)
            : undefined;
      const isPullRequestAutolink = pullRequestCopy !== undefined;
      const confirmBeforeOpen = pullRequestAutolink === "reference";
      const pullRequestCandidateUrl =
        confirmBeforeOpen && href
          ? sourceControlClients.changeRequestUrlFromReferenceAutolink(href)
          : href;
      const resolvedProjectId =
        projectId ?? (threadRef ? readThreadShell(threadRef)?.projectId : undefined);
      const pullRequestPreviewTarget = pullRequestCandidateUrl
        ? resolvePullRequestPreviewTarget({
            environmentId,
            projects,
            pullRequestsEnabled,
            url: pullRequestCandidateUrl,
            projectId: resolvedProjectId,
            lendHostProject: confirmBeforeOpen,
          })
        : null;
      const issueTarget =
        issuesEnabled && environmentId !== null && href
          ? resolveIssueLinkTarget({
              url: href,
              projects: issueProjects,
              trackers: issueTrackers,
            })
          : null;
      const issuePreviewTarget =
        issueTarget === null || environmentId === null
          ? null
          : { environmentId, input: issueTarget.ref };
      const isSameDocumentLink = href?.startsWith("#") ?? false;
      const onClick = props.onClick;
      const onPointerEnter = props.onPointerEnter;
      const onFocus = props.onFocus;
      const preloadLinkedPanel =
        pullRequestPreviewTarget !== null
          ? preloadPullRequestDetailPanel
          : issuePreviewTarget !== null
            ? preloadIssueDetailPanel
            : !isSameDocumentLink && pullRequestCandidateUrl
              ? () => {
                  const target = pullRequestLinkPanelTarget({
                    url: pullRequestCandidateUrl,
                    environmentId: environmentId ?? undefined,
                    projectId: resolvedProjectId,
                    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
                    lendHostProject: threadRef !== undefined,
                  });
                  if (target !== null) preloadPullRequestDetailPanel();
                }
              : undefined;
      const canOpenInPreview =
        canOperatePreview && Boolean(threadRef && isPreviewAvailableFor(threadRef.environmentId));
      const linkChildren = <MarkdownLinkContext value>{children}</MarkdownLinkContext>;
      if (!href) return <span id={props.id}>{linkChildren}</span>;
      const link = (
        <a
          {...props}
          className={cn(props.className, pullRequestAutolink === "commit" && "font-mono")}
          data-markdown-copy={pullRequestCopy}
          data-markdown-image-link={!hasText || undefined}
          href={href}
          target={isSameDocumentLink ? undefined : "_blank"}
          rel={isSameDocumentLink ? undefined : "noopener noreferrer"}
          onPointerEnter={
            preloadLinkedPanel
              ? (event) => {
                  onPointerEnter?.(event);
                  preloadLinkedPanel();
                }
              : onPointerEnter
          }
          onFocus={
            preloadLinkedPanel
              ? (event) => {
                  onFocus?.(event);
                  preloadLinkedPanel();
                }
              : onFocus
          }
          onClick={(event) => {
            onClick?.(event);
            if (isSameDocumentLink && href) {
              handleMarkdownFragmentClick(event, href);
              return;
            }
            if (
              href &&
              faviconHost !== null &&
              mediaKindFromPath(href) !== null &&
              mediaKindFromPath(href) !== "audio" &&
              !event.defaultPrevented &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.shiftKey &&
              !event.altKey
            ) {
              event.preventDefault();
              event.stopPropagation();
              openMarkdownMedia(
                href,
                undefined,
                event.target instanceof HTMLImageElement
                  ? event.target
                  : event.currentTarget.querySelector("img"),
              );
              return;
            }
            if (
              !href ||
              openChangeRequestLink(event, href, undefined, environmentId ?? undefined) ||
              openIssueLink(event, href, environmentId ?? undefined, issueTrackers)
            ) {
              return;
            }
            if (event.defaultPrevented) return;
            if (
              resolveLinkTarget({
                url: href,
                event,
                preference: linkTargetPreference,
                canOpenInApp: canOpenInPreview,
              }) !== "app"
            ) {
              // Open desktop Alt-clicks before Chromium downloads them so link routers can read the held key.
              // Editor links also go over IPC: the desktop popup handler only passes web links.
              // Localhost links too, on every client: the environment's loopback may be another machine's.
              if (
                (isElectron && (event.altKey || isLocalEditorFileHref(href))) ||
                loopbackWebPort(href) !== null
              ) {
                event.preventDefault();
                event.stopPropagation();
                void openExternalLink(href);
              }
              return;
            }
            event.preventDefault();
            event.stopPropagation();
            void openExternalLinkInPreview(href).then((result) => {
              if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
              reportMarkdownActionFailure(
                { operation: "open-link-in-preview", target: href },
                result.cause,
              );
              if (isBrowserSettingsReadError(squashAtomCommandFailure(result))) return;
              void openExternalLink(href);
            });
          }}
          onAuxClick={(event) => {
            // A middle-click raises no click event, and the desktop popup handler only passes web links.
            if (
              event.button !== 1 ||
              !href ||
              !((isElectron && isLocalEditorFileHref(href)) || loopbackWebPort(href) !== null)
            )
              return;
            event.preventDefault();
            void openExternalLink(href);
          }}
          onKeyDown={(event) => {
            if (href && faviconHost) openContextMenuFromKeyboard(event);
          }}
          onContextMenu={(event) => {
            if (!href || !faviconHost) return;
            event.preventDefault();
            event.stopPropagation();
            const api = readLocalApi();
            if (!api) return;
            const source = contextMenuSourceOf(event);
            const threadLinkAction = !canOperateHost
              ? undefined
              : linkedThreadPullRequestFor(href) !== null
                ? "unlink-from-thread"
                : resolveThreadPullRequest(href) === null
                  ? undefined
                  : "link-to-thread";
            void showExternalLinkContextMenu({
              href,
              canOpenInPreview,
              threadLinkAction,
              position: { x: event.clientX, y: event.clientY },
              showContextMenu: (items, position) => api.contextMenu.show(items, position, source),
              openInPreview: async (target) => {
                const result = await openExternalLinkInPreview(target);
                if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
                  reportMarkdownActionFailure(
                    { operation: "open-link-in-preview", target },
                    result.cause,
                  );
                }
              },
              openExternal: (target) => openExternalLink(target),
              copyLink: (target) =>
                writeTextToClipboard(target, {
                  target: "link",
                  unavailableMessage: msg("Clipboard API is unavailable while copying link."),
                  failureMessage: msg("Failed to copy link to the clipboard."),
                }),
              updateThreadLink: updateThreadPullRequestLink,
              reportFailure: (operation, cause) => {
                reportMarkdownActionFailure({ operation, target: href }, cause);
                if (
                  operation === "link-pull-request-to-thread" ||
                  operation === "unlink-pull-request-from-thread"
                ) {
                  toastManager.add(
                    stackedThreadToast({
                      type: "error",
                      title:
                        operation === "link-pull-request-to-thread"
                          ? gt`Unable to link pull request`
                          : gt`Unable to unlink pull request`,
                      description: thrownErrorMessage(cause, m) ?? gt`The request failed.`,
                    }),
                  );
                }
              },
            });
          }}
        >
          {faviconHost && hasText && !isPullRequestAutolink ? (
            <MarkdownExternalLinkContent host={faviconHost} plainText={plainHastText(node)}>
              {linkChildren}
            </MarkdownExternalLinkContent>
          ) : (
            linkChildren
          )}
        </a>
      );
      if (!faviconHost || !href) {
        return link;
      }
      if (pullRequestPreviewTarget !== null) {
        return (
          <PullRequestLinkPreview
            link={link}
            originalUrl={href}
            target={pullRequestPreviewTarget}
            confirmBeforeOpen={confirmBeforeOpen}
            startOpen={startDeferredLinkOpen}
            onOpenPullRequest={(targetUrl) =>
              openChangeRequestLink(
                {
                  metaKey: false,
                  ctrlKey: false,
                  preventDefault: () => undefined,
                  stopPropagation: () => undefined,
                },
                targetUrl,
                undefined,
                environmentId ?? undefined,
              )
            }
            // A reference that is not a pull request may still be an issue this app can show.
            onOpenFallback={async (url) => {
              const opened = openIssueLink(
                {
                  metaKey: false,
                  ctrlKey: false,
                  preventDefault: () => undefined,
                  stopPropagation: () => undefined,
                },
                url,
                environmentId ?? undefined,
                issueTrackers,
              );
              if (!opened) await openDeferredMarkdownLink(url);
            }}
            fallback={
              issuePreviewTarget === null ? undefined : (
                <IssueLinkPreviewFallback originalUrl={href} target={issuePreviewTarget} />
              )
            }
          />
        );
      }
      if (issuePreviewTarget !== null) {
        return <IssueLinkPreview link={link} originalUrl={href} target={issuePreviewTarget} />;
      }
      return <SharedTooltipTrigger render={link} label={href} />;
    }

    const label = nodeToPlainText(children);
    use(ChatMarkdownLinkRevisionContext);
    const source = authoredMarkdownLinkSource(node);
    const copyMarkdown =
      source.startsWith("[") && source.includes("](")
        ? source
        : // Drive paths keep backslash escapes literally, so character references stand in.
          `[${(label || fileLinkMeta.basename).replace(/[\\[\]]/g, (char) => `&#${char.charCodeAt(0)};`)}](${markdownDestination(normalizedHref)})`;
    // Path, blank, and image-only labels render as a chip; any other label is the link itself.
    const labelledWithFile = isMarkdownFileLinkLabel(label, normalizedHref);
    // Media previews resolve the parsed host path; they do not understand the sandbox: scheme.
    return fileLinkChip(
      fileLinkMeta,
      copyMarkdown,
      labelledWithFile,
      parseMarkdownSandboxFileLink(normalizedHref) ? undefined : normalizedHref,
      labelledWithFile ? undefined : children,
    );
  },
  code: MarkdownCode,
  img: function MarkdownImage({ node, title, src, alt, ...props }) {
    const {
      expandMedia,
      cwd,
      environmentId,
      sourceControlContent,
      sourceControlMediaRepository,
      sourceControlMediaHost,
      homeDirectory,
      imageBaseDir,
      mediaSizes,
      threadRef,
      workspaceMutationId,
      renderContextReference,
      fileLinkChip,
      resolvedTheme,
    } = use(ChatMarkdownRendererContext);
    const insideLink = use(MarkdownLinkContext);
    const imageExpand = insideLink ? undefined : expandMedia;
    const contextReference = typeof src === "string" ? parseComposerContextHref(src) : null;
    if (contextReference) {
      const label = alt || contextReference.contextId;
      return renderContextReference ? (
        renderContextReference({ ...contextReference, label })
      ) : (
        <span>{label}</span>
      );
    }
    const { authoredSrc: srcString = "", classifiedSrc = "" } =
      chatMarkdownImageSource(node?.properties ?? { src }, resolvedTheme) ?? {};
    const markdownTitle = node?.properties?.dataMarkdownTitle;
    const standalone = node?.properties?.dataStandalone === true;
    const authoredTitle = typeof markdownTitle === "string" ? markdownTitle : title;
    const altText = alt ?? "";
    const copyMarkdown = markdownImageCopy(altText, srcString, authoredTitle);
    const { className, style: _style, width, height, ...imageProps } = props;
    const authoredSizeStyle = authoredImageSizeStyle(width, height);
    const attachedImages = use(AttachedImagesContext);
    if (attachedImages && srcString.startsWith("attachment:")) {
      const authoredName = srcString.slice("attachment:".length);
      const name = attachedImages.has(authoredName)
        ? authoredName
        : safeDecodeURIComponent(authoredName);
      const attachedSrc = attachedImages.get(name);
      if (!attachedSrc) return altText;
      return (
        <ChatMarkdownImage
          key={name}
          src={attachedSrc}
          alt={altText}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          actionsSource={{ kind: "image", name: altText || name, src: attachedSrc }}
          onImageExpand={imageExpand}
        />
      );
    }
    const imageSource = classifyMarkdownImageSource(classifiedSrc, imageBaseDir ?? cwd);
    const mediaKind = mediaKindFromPath(classifiedSrc);
    if (sourceControlContent && imageSource._tag === "WorkspaceFile") {
      return (
        <ChatMarkdownImageFallback
          alt={altText}
          copyMarkdown={copyMarkdown}
          kind={mediaKind ?? "image"}
        />
      );
    }
    if (mediaKind === "audio") {
      const filePath = imageSource._tag === "WorkspaceFile" ? imageSource.path : null;
      const segment = (filePath ?? classifiedSrc.split(/[?#]/, 1)[0] ?? "").split(/[\\/]/).at(-1);
      const name =
        (segment && filePath === null ? safeDecodeURIComponent(segment) : segment) ||
        altText ||
        "Audio";
      if (imageSource._tag !== "Direct" && !(filePath && threadRef)) {
        return <ChatMarkdownImageFallback alt={altText} copyMarkdown={copyMarkdown} kind="audio" />;
      }
      return (
        <InlineAudioPreview
          key={classifiedSrc}
          name={name}
          copyMarkdown={copyMarkdown}
          {...(filePath && threadRef
            ? {
                environmentId: threadRef.environmentId,
                resource: {
                  _tag: "media-file" as const,
                  threadId: threadRef.threadId,
                  path: filePath,
                },
                onOpen: () => useRightPanelStore.getState().openFile(threadRef, filePath),
                workspaceMutationId,
              }
            : imageSource._tag === "Direct"
              ? { src: resolveProtocolRelativeMediaUrl(imageSource.uri) }
              : {})}
        />
      );
    }
    if (shouldRenderMarkdownImageAsFileLink(imageSource, mediaKind)) {
      const fileLinkMeta = resolveMarkdownFileLinkMeta(
        srcString,
        cwd,
        imageBaseDir ?? cwd,
        homeDirectory,
      );
      // A file chip is a link, and a link inside a link is invalid HTML.
      if (fileLinkMeta && insideLink) {
        return <span data-markdown-copy={copyMarkdown}>{altText || fileLinkMeta.basename}</span>;
      }
      if (fileLinkMeta) return fileLinkChip(fileLinkMeta, copyMarkdown, false, srcString);
    }
    const kind = mediaKind ?? "image";
    const directUri = imageSource._tag === "Direct" ? imageSource.uri : null;
    const mediaResource =
      directUri === null || cwd === undefined
        ? null
        : pullRequestMediaResource(
            directUri,
            cwd,
            sourceControlMediaRepository,
            sourceControlMediaHost,
          );
    if (
      sourceControlContent &&
      cwd !== undefined &&
      environmentId !== null &&
      directUri !== null &&
      mediaResource !== null
    ) {
      return (
        <ChatMarkdownAssetImage
          environmentId={environmentId}
          resource={mediaResource}
          alt={altText}
          kind={kind}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          srcFragment={markdownImageSourceFragment(classifiedSrc)}
          originalUrl={resolveProtocolRelativeMediaUrl(directUri)}
          framed={false}
          fallbackSrc={mediaResource.url}
          onImageExpand={imageExpand}
        />
      );
    }
    if (imageSource._tag === "Direct") {
      const mediaSrc = resolveProtocolRelativeMediaUrl(imageSource.uri);
      const originalUrl =
        resolveExternalWebLinkHost(imageSource.uri) !== null ? imageSource.uri : undefined;
      const reference = mediaUrlReference(imageSource.uri);
      const actionsSource: MediaActionSource = {
        kind,
        name: altText || kind,
        src: mediaSrc,
        ...(reference ? { reference } : {}),
      };
      if (kind === "video") {
        return (
          <ChatMarkdownVideo
            src={mediaSrc}
            alt={altText}
            copyMarkdown={copyMarkdown}
            originalUrl={originalUrl}
            style={authoredSizeStyle}
            actionsSource={actionsSource}
          />
        );
      }
      return (
        <ChatMarkdownImage
          key={mediaSrc}
          src={mediaSrc}
          alt={altText}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          actionsSource={actionsSource}
          originalUrl={originalUrl}
          onImageExpand={imageExpand}
        />
      );
    }
    const hostImageUrl = use(HostImageUrlContext);
    if (imageSource._tag === "WorkspaceFile" && kind === "image" && hostImageUrl !== null) {
      const hostSrc = hostImageUrl(imageSource.path);
      return (
        <ChatMarkdownImage
          key={hostSrc}
          src={hostSrc}
          alt={altText}
          copyMarkdown={copyMarkdown}
          standalone={standalone}
          className={className}
          style={authoredSizeStyle}
          imageProps={imageProps}
          actionsSource={{ kind, name: altText || kind, src: hostSrc }}
          onImageExpand={imageExpand}
        />
      );
    }
    if (imageSource._tag === "WorkspaceFile" && threadRef) {
      return (
        <ChatMarkdownAssetImage
          environmentId={threadRef.environmentId}
          resource={{
            _tag: "media-file",
            threadId: threadRef.threadId,
            path: imageSource.path,
            ...(imageSource.relative ? { hostOnly: true as const } : {}),
          }}
          alt={altText}
          kind={kind}
          copyMarkdown={copyMarkdown}
          srcFragment={markdownImageSourceFragment(classifiedSrc)}
          standalone={standalone}
          style={authoredSizeStyle}
          knownSize={mediaSizes?.[markdownImageSizeKey(classifiedSrc)]}
          workspaceRoot={cwd}
          workspaceMutationId={workspaceMutationId}
          onImageExpand={imageExpand}
        />
      );
    }
    return <ChatMarkdownImageFallback alt={altText} copyMarkdown={copyMarkdown} kind={kind} />;
  },
  table: function MarkdownTableRenderer({ node: _node, ...props }) {
    return <MarkdownTable {...props} />;
  },
  details: function MarkdownDetailsRenderer({ node: _node, children, open: detailsOpen, dir }) {
    return (
      <MarkdownDetails open={detailsOpen} dir={dir}>
        {children}
      </MarkdownDetails>
    );
  },
  pre: function MarkdownPre({ node, children, ...props }) {
    const gt = useGT();
    const {
      resolvedTheme,
      diffThemeName,
      expandMedia,
      isStreaming,
      onRunShellCommand,
      previewMarkdownFences,
    } = use(ChatMarkdownRendererContext);
    const text = use(ChatMarkdownTextContext);
    const codeBlock = extractCodeBlock(children);
    if (!codeBlock) {
      return <pre {...props}>{children}</pre>;
    }

    const language = extractFenceLanguage(codeBlock.className);
    const fenceTitle = extractFenceTitle(extractPreCodeMeta(node, text));
    const highlightedCode = (
      <RenderErrorBoundary
        resetKeys={[codeBlock.code, language, diffThemeName, isStreaming]}
        fallback={<pre {...props}>{children}</pre>}
      >
        <Suspense
          fallback={
            // Plain text looks the same once highlighted. While streaming, the highlighted block
            // fades in, so showing this first would flash.
            !isStreaming && isPlainTextFence(language) ? (
              <pre {...props}>{children}</pre>
            ) : (
              <pre {...props} className="invisible" aria-hidden>
                {children}
              </pre>
            )
          }
        >
          <SuspenseShikiCodeBlock
            className={codeBlock.className}
            code={codeBlock.code}
            themeName={diffThemeName}
            isStreaming={isStreaming && !isClosedCodeFence(node, text, codeBlock.code)}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
    if (/^mermaid$/i.test(language)) {
      return (
        <MarkdownMermaidCodeBlock
          code={codeBlock.code}
          language={language}
          fenceTitle={fenceTitle}
          theme={resolvedTheme}
          isStreaming={isStreaming && !isClosedCodeFence(node, text, codeBlock.code)}
          onExpand={(src) =>
            expandMedia({
              images: [{ src, name: gt`Mermaid diagram`, mimeType: "image/svg+xml" }],
              index: 0,
            })
          }
        >
          {highlightedCode}
        </MarkdownMermaidCodeBlock>
      );
    }
    if (previewMarkdownFences && /^(?:markdown|md)$/i.test(language)) {
      return (
        <PreviewableMarkdownFence
          code={codeBlock.code}
          language={language}
          fenceTitle={fenceTitle}
          isStreaming={isStreaming}
        >
          {highlightedCode}
        </PreviewableMarkdownFence>
      );
    }
    return (
      <MarkdownCodeBlock
        code={codeBlock.code}
        language={language}
        fenceTitle={fenceTitle}
        theme={resolvedTheme}
        onRunShellCommand={
          onRunShellCommand && !isStreaming && isClosedCodeFence(node, text, codeBlock.code)
            ? onRunShellCommand
            : undefined
        }
        isStreaming={isStreaming}
      >
        {highlightedCode}
      </MarkdownCodeBlock>
    );
  },
} satisfies MarkdownComponents;

function PreviewableMarkdownFence({
  code,
  language,
  fenceTitle,
  isStreaming,
  children,
}: {
  code: string;
  language: string;
  fenceTitle: string | null;
  isStreaming: boolean;
  children: ReactNode;
}) {
  const gt = useGT();
  const [showPreview, setShowPreview] = useState(false);
  const rendered = showPreview && !isStreaming;
  const { agentDirectories, cwd, expandMedia, headingLevelOffset, resolvedTheme, threadRef } = use(
    ChatMarkdownRendererContext,
  );
  const label = rendered ? gt`Show markdown source` : gt`Show rendered markdown`;

  return (
    <MarkdownCodeBlock
      code={code}
      language={language}
      fenceTitle={fenceTitle}
      theme={resolvedTheme}
      isStreaming={isStreaming}
      canWrap={!rendered}
      viewToggle={
        isStreaming ? null : (
          <SharedTooltipTrigger
            label={label}
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                onClick={() => setShowPreview(!showPreview)}
                aria-label={label}
                aria-pressed={rendered}
              />
            }
          >
            {rendered ? <Code2Icon className="size-3" /> : <EyeIcon className="size-3" />}
          </SharedTooltipTrigger>
        )
      }
    >
      {rendered ? (
        <ChatMarkdown
          text={maskMarkdownFrontmatter(code)}
          cwd={cwd}
          agentDirectories={agentDirectories}
          threadRef={threadRef}
          headingLevelOffset={headingLevelOffset}
          onImageExpand={expandMedia}
          className="mt-1 border-t border-border/70 bg-background px-3 py-3"
        />
      ) : (
        children
      )}
    </MarkdownCodeBlock>
  );
}

const markdownOptions = new WeakMap<MarkdownExtensions, Map<string, MarkdownParseOptions>>();

/** One options object per configuration, so equal messages share a renderer and its cache. */
function parseOptions(
  extensions: MarkdownExtensions,
  flags: Omit<Required<MarkdownParseOptions>, "extensions">,
): MarkdownParseOptions {
  let byFlags = markdownOptions.get(extensions);
  if (!byFlags) markdownOptions.set(extensions, (byFlags = new Map()));
  const key = `${+flags.math}${+flags.breaks}${+flags.escapeHtml}${+flags.insights}${+flags.questions}${+flags.speechOffsets}${+flags.localFileLinks}${+flags.mathSearch}`;
  let options = byFlags.get(key);
  if (!options) byFlags.set(key, (options = { ...flags, extensions }));
  return options;
}

const markdownRenderers = new WeakMap<
  MarkdownParseOptions,
  ReturnType<typeof createMarkdownRenderer>
>();

function markdownRenderer(markdown: MarkdownParseOptions) {
  let renderer = markdownRenderers.get(markdown);
  if (!renderer) {
    renderer = createMarkdownRenderer({
      markdown,
      components: CHAT_MARKDOWN_COMPONENTS,
      urlTransform: markdownUrlTransform,
    });
    markdownRenderers.set(markdown, renderer);
  }
  return renderer;
}

type ChatMarkdownComponentState = ReturnType<typeof useChatMarkdownState>["componentState"];

// Paragraphs and list items turn skill and model mentions in their text into chips, except in
// code and links, as SkillInlineText does.
function hastTextHasChip(node: HastElement, skills: ReadonlyArray<ProviderMentionSkill>): boolean {
  return node.children.some((child) =>
    child.type === "text"
      ? (skills.length > 0 && !matchInlineSkills(child.value, skills).next().done) ||
        collectComposerModelMentions(child.value).length > 0
      : child.type === "element" &&
        child.tagName !== "code" &&
        child.tagName !== "a" &&
        hastTextHasChip(child, skills),
  );
}

const HEADING_LEVELS: Record<string, number> = { h1: 1, h2: 2, h3: 3, h4: 4, h5: 5, h6: 6 };

const markdownIslandOptionsByState = new WeakMap<
  ChatMarkdownComponentState,
  MarkdownIslandOptions
>();

/** Which elements need CHAT_MARKDOWN_COMPONENTS, and what the others' components add. */
function markdownIslandOptions(state: ChatMarkdownComponentState): MarkdownIslandOptions {
  const cached = markdownIslandOptionsByState.get(state);
  if (cached) return cached;
  const {
    cwd,
    headingLevelOffset,
    homeDirectory,
    imageBaseDir,
    onTaskListChange,
    skills,
    sourceControlContent,
  } = state;
  const options: MarkdownIslandOptions = {
    components: CHAT_MARKDOWN_COMPONENTS,
    variant: String(headingLevelOffset),
    islandInputs: [
      skills,
      sourceControlContent,
      cwd,
      imageBaseDir ?? cwd,
      homeDirectory,
      onTaskListChange !== undefined,
    ],
    isIsland: (node) => {
      switch (node.tagName) {
        case "a":
        case "img":
        case "pre":
        case "details":
        case "table":
          return true;
        case "blockquote":
          return GITHUB_ALERT_PRESENTATIONS[String(node.properties.dataAlert ?? "")] !== undefined;
        case "div":
          return artifactTemplateFromHastProperties(node.properties) !== null;
        case "input":
          return node.properties.type === "checkbox" && onTaskListChange !== undefined;
        case "code": {
          if (sourceControlContent || node.properties.dataInlineCode == null) return false;
          const codeText = hastPlainTextDeep(node).trim();
          return (
            resolveInlineCodeFileLinkMeta(codeText, cwd, imageBaseDir ?? cwd, homeDirectory) != null
          );
        }
        case "p":
        case "li":
          return hastTextHasChip(node, skills);
        default:
          return false;
      }
    },
    staticElement: (node) => {
      const level = HEADING_LEVELS[node.tagName];
      if (level !== undefined) {
        return headingLevelOffset > 0
          ? withProperties(node, { ariaLevel: Math.min(level + headingLevelOffset, 6) })
          : node;
      }
      switch (node.tagName) {
        case "ol": {
          const itemValues = node.children.flatMap((child) =>
            child.type === "element" && child.tagName === "li" ? [child.properties.value] : [],
          );
          const gutter = orderedListGutterStyle(itemValues, node.properties.start);
          if (!gutter) return node;
          const authored = typeof node.properties.style === "string" ? node.properties.style : "";
          return withProperties(node, {
            style: `${authored}${authored ? ";" : ""}--list-gutter:${gutter["--list-gutter"]}`,
          });
        }
        case "input":
          return node.properties.type === "checkbox"
            ? withProperties(node, { readOnly: true })
            : node;
        default:
          return node;
      }
    },
  };
  markdownIslandOptionsByState.set(state, options);
  return options;
}

const MarkdownSource = memo(function MarkdownSource({
  text,
  offset,
  markdown,
  cache,
}: {
  text: string;
  offset: number;
  markdown: MarkdownParseOptions;
  /** The text will not change again; streamed text would only fill the cache with prefixes. */
  cache: boolean;
}) {
  const render = markdownRenderer(markdown);
  const entry = render.parse(text, offset);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Caching during render would make React Compiler rebuild the element when `cache` flips.
  useEffect(() => {
    if (cache) {
      render.remember(entry);
      render.release(entry);
      return;
    }
    render.retain(text, offset, entry);
    return () => render.release(entry);
  }, [render, entry, cache, text, offset]);
  const islandState = use(ChatMarkdownRendererContext);
  return (
    <ChatMarkdownTextContext value={text}>
      {islandState
        ? renderHastWithIslands(entry.tree, markdownIslandOptions(islandState))
        : render.element(entry)}
    </ChatMarkdownTextContext>
  );
});

const EMPTY_MARKDOWN_ELEMENTS: ReadonlyArray<React.ReactElement> = [];
const finishedMarkdownElementsCache = new WeakMap<
  ReadonlyArray<string>,
  WeakMap<MarkdownParseOptions, ReadonlyArray<React.ReactElement>>
>();

function getFinishedMarkdownElements(
  finishedBlocks: ReadonlyArray<string>,
  markdown: MarkdownParseOptions,
): ReadonlyArray<React.ReactElement> {
  if (finishedBlocks.length === 0) return EMPTY_MARKDOWN_ELEMENTS;
  let byOptions = finishedMarkdownElementsCache.get(finishedBlocks);
  const cached = byOptions?.get(markdown);
  if (cached !== undefined) return cached;
  const elements: Array<React.ReactElement> = [];
  let offset = 0;
  for (let index = 0; index < finishedBlocks.length; index += 1) {
    const source = finishedBlocks[index]!;
    elements.push(
      <MarkdownSource
        // Blocks only change at the end, so the index keeps every finished block mounted.
        key={index}
        text={source}
        offset={offset}
        markdown={markdown}
        cache
      />,
    );
    offset += source.length;
  }
  if (byOptions === undefined) {
    byOptions = new WeakMap();
    finishedMarkdownElementsCache.set(finishedBlocks, byOptions);
  }
  byOptions.set(markdown, elements);
  return elements;
}

function ChatMarkdown({
  text,
  tree,
  className,
  inline = false,
  lineBreaks = false,
  parseRawHtml = true,
  extensions = NO_EXTENSIONS,
  renderInsights = false,
  speechOffsets = false,
  ...props
}: ChatMarkdownProps) {
  const { isStreaming, streamingId } = props;
  // Merging the blocks at completion would clear the reader's selection and reset code wrapping.
  const [streamedId, setStreamedId] = useState(isStreaming ? streamingId : undefined);
  const keepBlocks = isStreaming || (streamingId !== undefined && streamedId === streamingId);
  const nextId = keepBlocks ? streamingId : undefined;
  if (streamedId !== nextId) setStreamedId(nextId);
  const [textAtMount] = useState(text);
  const [remounted] = useState(
    () => streamingId !== undefined && shownStreamingIds.has(streamingId),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Records the reply outside React so the next mount after a thread switch or virtualized scroll knows it was shown.
  useEffect(() => {
    if (isStreaming && streamingId !== undefined) shownStreamingIds.add(streamingId);
  }, [isStreaming, streamingId]);
  // Streaming re-renders only the last block; offsets for task edits, and extensions that read
  // the whole message, need the whole text.
  const canSplitStreamingBlocks =
    keepBlocks && !inline && extensions === NO_EXTENSIONS && !props.onTaskListChange;
  const streamingBlocks = canSplitStreamingBlocks ? splitMarkdownStreamBlocks(text) : null;
  const { componentState, handleCopy, markdownRef, localMediaPreview, closeLocalMediaPreview } =
    useChatMarkdownState(
      { text, tree, inline, ...props },
      canSplitStreamingBlocks ? streamingBlocks : undefined,
    );
  const searching = use(MarkdownFindContext);
  const Root = inline ? "span" : "div";
  const bindMarkdownRef = (node: HTMLElement | null) => {
    markdownRef.current = node;
  };
  const markdown = parseOptions(extensions, {
    math: componentState.mathEnabled,
    mathSearch: searching && componentState.mathEnabled && /[$\\]/.test(text),
    localFileLinks: !componentState.sourceControlContent,
    breaks: lineBreaks,
    escapeHtml: !parseRawHtml,
    speechOffsets,
    questions: renderInsights,
    insights:
      renderInsights &&
      (streamingBlocks !== null
        ? getPrefixTextFlags(streamingBlocks.finished).hasInsight ||
          streamingBlocks.tail.includes("★ Insight")
        : text.includes("★ Insight")),
  });
  const linkRevision = tree ? recordMarkdownLinkSources(tree, text) : 0;
  const sources = tree ? (
    <ChatMarkdownTextContext value={text}>
      <ChatMarkdownLinkRevisionContext value={linkRevision}>
        {renderHastWithIslands(tree, markdownIslandOptions(componentState))}
      </ChatMarkdownLinkRevisionContext>
    </ChatMarkdownTextContext>
  ) : streamingBlocks === null ? (
    [
      <MarkdownSource
        key={0}
        text={text}
        offset={0}
        markdown={markdown}
        cache={!props.isStreaming}
      />,
    ]
  ) : (
    [
      ...getFinishedMarkdownElements(streamingBlocks.finished, markdown),
      <MarkdownSource
        key={streamingBlocks.finished.length}
        text={streamingBlocks.tail}
        offset={streamingBlocks.finishedLength}
        markdown={markdown}
        // Every block before the last is finished, so its parse can be reused.
        cache={!props.isStreaming}
      />,
    ]
  );

  return (
    <Root
      ref={bindMarkdownRef}
      className={cn(
        "chat-markdown w-full min-w-0 [overflow-wrap:anywhere] [word-break:break-word]",
        !inline &&
          "text-sm leading-relaxed text-foreground/[calc(90%+var(--appearance-contrast-boost)/10)]",
        className,
      )}
      data-streaming={
        componentState.isStreaming && (!remounted || text !== textAtMount) ? "" : undefined
      }
      onCopy={handleCopy}
      onDoubleClick={selectInlineCode}
    >
      <ChatMarkdownRendererContext value={componentState}>{sources}</ChatMarkdownRendererContext>
      {localMediaPreview ? (
        <ExpandedImageDialog preview={localMediaPreview} onClose={closeLocalMediaPreview} />
      ) : null}
    </Root>
  );
}

export default memo(ChatMarkdown);
