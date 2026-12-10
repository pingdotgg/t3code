import { m } from "../i18n/messages";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react";
import { resolvePathLinkTarget } from "@t3tools/shared/fileLinks";
import { clientHostEnvironmentAtom } from "../state/clientHostEnvironment";
import { buildFileLinkParentSuffixByPath, fileLinkLabel } from "@t3tools/shared/fileLinks";
import {
  isMarkdownFileLinkLabel,
  isWindowsDrivePathHref,
  shouldRenderMarkdownImageAsFileLink,
  extractInlineCodeSpans,
  encodeMarkdownLinkBoundaryWhitespace,
  extractMarkdownLinkHrefs,
  inlineCodeFilePathCandidate,
  parseMarkdownSandboxFileLink,
} from "@t3tools/shared/markdownLinks";
import { maskMarkdownFrontmatter } from "@t3tools/shared/markdownFrontmatter";
import { taskListMarkerOffset } from "@t3tools/shared/markdownTaskEdits";
import { isHostPath, resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { usePullRequestLinking } from "~/hooks/usePullRequestLinking";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "@t3tools/contracts";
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
import {
  AssetWorkspaceAssetNotFoundError,
  AuthPreviewOperateScope,
  type EditorId,
  type EnvironmentId,
  type ServerConfig,
  type ScopedThreadRef,
  type ServerProviderSkill,
  type ThreadPullRequestKey,
} from "@t3tools/contracts";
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
import { HostImageUrlContext } from "./chat/hostImageUrl";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import React, {
  Suspense,
  type ComponentProps,
  type ClipboardEvent as ReactClipboardEvent,
  use,
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { parseAssistantCitationHref } from "@t3tools/shared/assistantCitations";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import { AssistantCitationEmbed } from "./chat/AssistantCitationChip";
import { MarkdownThreadLink } from "./chat/MarkdownThreadLink";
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
import { markdownImageGallery } from "./chat/markdownImageGallery";
import { type MediaActionSource } from "./media/MediaActions";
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
import { chatMarkdownClipboardPayload } from "../markdown-clipboard";
import {
  isLocalEditorFileHref,
  normalizeMarkdownLinkHrefKey,
  resolveInlineCodeFileLinkMeta,
  resolveMarkdownFileLinkMeta,
  rewriteMarkdownFileUriHref,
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
import { rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";
import { useOpenIssueLink } from "../lib/openIssueLink";
import {
  preloadIssueDetailPanel,
  preloadPullRequestDetailPanel,
} from "./chat/rightPanelSurfacePreload";
import { issueTrackerEnvironment } from "../state/issueTrackers";
import { useEnvironmentQuery } from "../state/query";
import { readThreadShell, useProjects } from "../state/entities";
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
  findAgentDirectoryMatch,
  needsWorkspaceBasenameLookup,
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
import { createMarkdownRenderer } from "./chat/markdownRenderer";
import type { MarkdownExtensions, WordsHastOptions } from "../markdown/wordsHast";
import {
  type MarkdownIslandOptions,
  renderHastWithIslands,
  withProperties,
} from "./chat/markdownIslands";
import type { Element as HastElement, Root as HastRoot } from "hast";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";
import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import { splitMarkdownBlocks } from "./chat/markdownStreamBlocks";
import {
  disposeMarkdownProjectionInWorker,
  isMarkdownWorkerAvailable,
  projectMarkdownInWorker,
  type WorkerOutcome,
  type WorkerProjectionResult,
} from "./chat/markdownWorkerClient";
import {
  canOffloadWordsOptions,
  serializeWordsOptionsKey,
  type MarkdownProjectedBlock,
  type SerializableWordsHastOptions,
} from "./chat/markdownWorkerProtocol";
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
} from "./chat/ChatMarkdownMedia";
import { MarkdownExternalLinkContent } from "./chat/MarkdownExternalLink";
import { MarkdownFileLink } from "./chat/MarkdownFileLink";
import { canUseMarkdownFileShellActions } from "./chat/MarkdownFileLink.logic";
import { handleMarkdownFragmentClick } from "./chat/markdownFragments";
import { hastHasText, hastPlainTextDeep, plainHastText } from "./chat/markdownHast.logic";
import {
  extractCodeBlock,
  extractFenceLanguage,
  extractFenceTitle,
  extractPreCodeMeta,
  isClosedCodeFence,
  nodeToPlainText,
} from "./chat/MarkdownCodeBlock.logic";
import { reportMarkdownActionFailure } from "./chat/markdownActionFailure";

const isAssetNotFoundError = Schema.is(AssetWorkspaceAssetNotFoundError);

interface ChatMarkdownProps {
  renderInsights?: boolean;
  previewMarkdownFences?: boolean;
  /** Compact markdown transforms remove blocks before rendering inside a label. */
  inline?: boolean;
  text: string;
  cwd: string | undefined;
  /** Folders the agent worked in before writing `text`, the latest first; read when a link opens. */
  agentDirectories?: (() => ReadonlyArray<string>) | undefined;
  threadRef?: ScopedThreadRef | undefined;
  pullRequestPanelRef?: ScopedThreadRef | undefined;
  environmentId?: EnvironmentId | undefined;
  onTaskListChange?: ((input: { markerOffset: number; checked: boolean }) => void) | undefined;
  isStreaming?: boolean;
  /** Identifies a streaming reply across remounts, so text already shown does not fade in again. */
  streamingId?: string | undefined;
  skills?: ReadonlyArray<ServerProviderSkill>;
  className?: string;
  lineBreaks?: boolean;
  parseRawHtml?: boolean;
  onUseArtifactTemplate?: ((template: CodexArtifactTemplate) => void) | undefined;
  onRunShellCommand?: ((command: string) => void) | undefined;
  imageBaseDir?: string | undefined;
  workspaceMutationId?: string | null | undefined;
  onImageExpand?: ((preview: ExpandedImagePreview) => void) | undefined;
  /** Keep one object per configuration (a module constant): it keys the shared parse cache. */
  extensions?: MarkdownExtensions | undefined;
  renderContextReference?: ((reference: ChatMarkdownContextReference) => ReactNode) | undefined;
  /** Loads media a source control host keeps behind a credential through the server, which holds
      `cwd`'s; without it a private repository's uploads load unauthenticated and 404. */
  sourceControlMedia?: boolean | undefined;
  /** The change request's repository, when it can differ from the checkout at `cwd`. */
  sourceControlMediaRepository?: string | undefined;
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

const EMPTY_MARKDOWN_SKILLS: ReadonlyArray<ServerProviderSkill> = [];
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
          <div className="truncate text-sm font-medium text-foreground">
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

// react-markdown's defaultUrlTransform: relative URLs, and absolute ones with a safe protocol.
const SAFE_PROTOCOL = /^(?:https?|ircs?|mailto|xmpp)$/i;
function safeUrl(value: string): string {
  const colon = value.indexOf(":");
  const before = (character: string) => {
    const at = value.indexOf(character);
    return at !== -1 && colon > at;
  };
  return colon === -1 ||
    before("/") ||
    before("?") ||
    before("#") ||
    SAFE_PROTOCOL.test(value.slice(0, colon))
    ? value
    : "";
}

function markdownUrlTransform(href: string) {
  if (parseAssistantCitationHref(href)) return href;
  if (parseComposerContextHref(href)) return href;
  if (parseThreadLinkHref(href)) return href;
  if (isWindowsDrivePathHref(href)) return href;
  if (isLocalEditorFileHref(href)) return href;
  if (parseMarkdownSandboxFileLink(href)) return href;
  return rewriteMarkdownFileUriHref(href) ?? safeUrl(href);
}

const NO_MARKDOWN_EDITORS: ReadonlyArray<EditorId> = [];

type MarkdownServerConfigFields = ReturnType<typeof markdownServerConfigFields>;

function markdownServerConfigFields(config: ServerConfig | null, serverBrowser: boolean) {
  return {
    pullRequestsEnabled: config !== null,
    issuesEnabled: config?.environment.capabilities.issues === true,
    serverBrowser,
    isMacOS: config?.environment.platform.os === "darwin",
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
    previous.isMacOS === next.isMacOS &&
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

function blockFileLinkSources(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
): BlockFileLinkSources {
  const hrefs = extractMarkdownLinkHrefs(renderCodexInlineDirectivesAsMarkdown(text))
    .filter((href) => !parseComposerContextHref(href))
    .map((href) => encodeMarkdownLinkBoundaryWhitespace(decodeMarkdownLinkEscapes(href), false))
    .map(normalizeMarkdownLinkHrefKey)
    .filter((href) => resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd));
  const spans = extractInlineCodeSpans(text).filter((span) =>
    resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd),
  );
  return { hrefs, spans };
}

// Links and code spans never cross blocks: a streamed reply rescans only its open last block.
const MAX_CACHED_BLOCK_CHARS = 2_000_000;
const finishedBlockFileLinkSources = new Map<string, BlockFileLinkSources>();
let cachedBlockChars = 0;

function fileLinkSourcesKey(
  text: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
  streamingBlocks: ReadonlyArray<string> | null,
): string {
  if (!streamingBlocks) {
    const { hrefs, spans } = blockFileLinkSources(text, cwd, imageBaseDir);
    return JSON.stringify([[...new Set(hrefs)], [...new Set(spans)]]);
  }
  const config = `${cwd ?? ""}\u0000${imageBaseDir ?? ""}\u0000`;
  const hrefs = new Set<string>();
  const spans = new Set<string>();
  const last = streamingBlocks.length - 1;
  for (const [index, block] of streamingBlocks.entries()) {
    // The last block still grows; caching each of its prefixes would only fill the cache.
    const key = config + block;
    let sources = index === last ? undefined : finishedBlockFileLinkSources.get(key);
    if (!sources) {
      sources = blockFileLinkSources(block, cwd, imageBaseDir);
      if (index !== last) {
        if (cachedBlockChars + key.length > MAX_CACHED_BLOCK_CHARS) {
          finishedBlockFileLinkSources.clear();
          cachedBlockChars = 0;
        }
        finishedBlockFileLinkSources.set(key, sources);
        cachedBlockChars += key.length;
      }
    }
    for (const href of sources.hrefs) hrefs.add(href);
    for (const span of sources.spans) spans.add(span);
  }
  return JSON.stringify([[...hrefs], [...spans]]);
}

function resolveFileLinkSources(
  key: string,
  cwd: string | undefined,
  imageBaseDir: string | undefined,
) {
  const [hrefs, spans] = JSON.parse(key) as [string[], string[]];
  const markdownFileLinkMetaByHref = new Map<string, MarkdownFileLinkMeta>();
  for (const href of hrefs) {
    const meta = resolveMarkdownFileLinkMeta(href, cwd, imageBaseDir ?? cwd);
    if (meta) markdownFileLinkMetaByHref.set(href, meta);
  }
  const inlineCodeFileLinkMetaByText = new Map<string, MarkdownFileLinkMeta>();
  for (const span of spans) {
    const meta = resolveInlineCodeFileLinkMeta(span, cwd, imageBaseDir ?? cwd);
    if (meta) inlineCodeFileLinkMetaByText.set(span, meta);
  }
  const fileLinkParentSuffixByPath = buildFileLinkParentSuffixByPath([
    ...[...markdownFileLinkMetaByHref.values()].map((meta) => meta.filePath),
    ...[...inlineCodeFileLinkMetaByText.values()].map((meta) => meta.filePath),
  ]);
  return { markdownFileLinkMetaByHref, inlineCodeFileLinkMetaByText, fileLinkParentSuffixByPath };
}

function useChatMarkdownState(
  {
    text,
    inline = false,
    cwd,
    agentDirectories,
    threadRef,
    pullRequestPanelRef,
    environmentId: explicitEnvironmentId,
    onTaskListChange,
    isStreaming = false,
    previewMarkdownFences = false,
    skills = EMPTY_MARKDOWN_SKILLS,
    onUseArtifactTemplate,
    onRunShellCommand,
    imageBaseDir,
    workspaceMutationId,
    onImageExpand,
    renderContextReference,
    headingLevelOffset = 0,
    sourceControlMedia = false,
    sourceControlMediaRepository,
  }: ChatMarkdownProps,
  streamingBlocks: ReadonlyArray<string> | null,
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
  const expandMedia =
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
  const pullRequestLinking = usePullRequestLinking(threadRef?.environmentId);
  const environmentId = threadRef?.environmentId ?? explicitEnvironmentId ?? null;
  const canOperateHost = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const canOperatePreview = useEnvironmentScope(environmentId, AuthPreviewOperateScope);
  const isClientHost = useAtomValue(clientHostEnvironmentAtom(environmentId));
  const remoteOpen = useRemoteOpenResolution(environmentId);
  const downloadFile = useFileDownload(environmentId);
  const canUseShellActions =
    canOperateHost &&
    canUseMarkdownFileShellActions(environmentId, remoteOpen.state.mode, remoteOpen.isResolved);
  const openMarkdownMedia = (
    source: string,
    resolvedFilePath?: string,
    clickedImage?: HTMLImageElement | null,
  ) => {
    const requestId = ++mediaRequestId.current;
    void resolveMarkdownMediaPreview({
      source,
      resolvedFilePath,
      cwd,
      threadRef,
      // Read the connection on click; reconnect replaces it, and subscriptions would refresh every markdown
      // context.
      httpBaseUrl:
        environmentId === null ? undefined : readPreparedConnection(environmentId)?.httpBaseUrl,
      createAssetUrl,
      onOpenFile: threadRef
        ? (path) => useRightPanelStore.getState().openFile(threadRef, path)
        : undefined,
    }).then(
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
          thrownErrorMessage(error, m) ??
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
    isMacOS,
    serverBrowser,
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
  // Only text naming a standalone tracker asks for its bindings, whose read probes the tracker.
  const issueTrackers =
    useEnvironmentQuery(
      issuesEnabled && environmentId !== null && mayContainStandaloneIssueLink(text)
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
    const selection = window.getSelection();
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
  const openChangeRequestLink = useOpenChangeRequestLink(threadRef, pullRequestPanelRef);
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
          description: thrownErrorMessage(cause, m) ?? gt`An error occurred.`,
        }),
      );
    });
  // Subscribe so hydrated settings apply before the anchor synchronously decides whether to intercept _blank.
  const linkTargetPreference = useClientSettings((settings) => settings.browserLinkTarget);
  // Keyed by the file links found, not the text, so streamed text that adds none keeps the
  // renderer context, and every block reading it, unchanged.
  // A template literal marks the key as a string, so the compiler memoizes the maps on its value.
  const fileLinksKey = `${fileLinkSourcesKey(text, cwd, imageBaseDir, isStreaming ? (streamingBlocks ?? splitMarkdownBlocks(text) ?? [text]) : null)}`;
  const { markdownFileLinkMetaByHref, inlineCodeFileLinkMetaByText, fileLinkParentSuffixByPath } =
    resolveFileLinkSources(fileLinksKey, cwd, imageBaseDir);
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
    const query = workspaceLinkLookupQuery(workspaceRelativePath, cwd);
    if (query === null) return null;
    const basenameLookup = needsWorkspaceBasenameLookup(workspaceRelativePath);
    // Search can be truncated or still scanning, so it cannot rule out the literal
    // path. A path with a folder opens as written whenever it exists.
    if (!basenameLookup) {
      const metadata = await getFilesystemMetadata({
        environmentId,
        input: { paths: [resolveWorkspaceFilePath(workspaceRelativePath, cwd)] },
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
    const agentRoots = (agentDirectories?.() ?? []).filter((root) => root !== cwd);
    if (otherRoots.length === 0 && agentRoots.length === 0) return null;
    // Another project's file never replaces a thread-local file the search missed.
    if (basenameLookup) {
      const metadata = await getFilesystemMetadata({
        environmentId,
        input: { paths: [resolveWorkspaceFilePath(workspaceRelativePath, cwd)] },
      });
      if (metadata._tag !== "Success" || metadata.value.entries[0] !== null) return null;
    }
    const projectSearches = await Promise.all(otherRoots.map(searchRoot));
    const projectMatch = pickProjectLinkMatch(workspaceRelativePath, [own, ...projectSearches]);
    if (projectMatch !== null || agentRoots.length === 0) return projectMatch;
    // An unresolved project lookup falls back to the agent's working directories.
    const agentPaths = agentRoots.map((root) =>
      resolveWorkspaceFilePath(workspaceRelativePath, root),
    );
    const metadata = await getFilesystemMetadata({ environmentId, input: { paths: agentPaths } });
    if (metadata._tag !== "Success") return null;
    const literal = agentPaths.find((_, index) => metadata.value.entries[index]?.kind === "file");
    if (literal !== undefined || !basenameLookup) {
      return literal ?? null;
    }
    return findAgentDirectoryMatch(workspaceRelativePath, agentRoots, searchRoot);
  };
  const openFileInPanel = (fileLinkMeta: MarkdownFileLinkMeta, panelPath: string) => {
    if (!threadRef) return;
    // The panel reads relative paths from the thread's folder. A pull request body's `cwd` is the
    // checkout of its repository, which can be another folder.
    const shell = readThreadShell(threadRef);
    const panelRoot =
      shell?.worktreePath ??
      projects.find(
        (project) => project.environmentId === environmentId && project.id === shell?.projectId,
      )?.workspaceRoot;
    const openAt = (path: string) =>
      useRightPanelStore
        .getState()
        .openFile(
          threadRef,
          cwd && panelRoot !== undefined && cwd !== panelRoot
            ? resolveWorkspaceFilePath(path, cwd)
            : path,
          fileLinkMeta.line,
        );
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
    void (async () => {
      const match = await findWorkspaceFileMatch(fileLinkMeta);
      if (
        scopedThreadKey(rightPanelHostRef(threadRef)) !== panelKey ||
        useRightPanelStore.getState().getUserActionRevision(panelRef) !== userActionRevision
      )
        return;
      openAt(match ?? panelPath);
    })();
  };
  const fileLinkChip = (
    fileLinkMeta: MarkdownFileLinkMeta,
    copyMarkdown: string,
    // Read aloud says a path in code and a link labelled with its file, not an image or a chip
    // that follows a link's own label.
    spoken: boolean,
    mediaSource?: string,
  ) => {
    const resolveHostPath = () =>
      resolveMarkdownFileHostPath({
        meta: fileLinkMeta,
        cwd,
        findWorkspaceMatch: () => findWorkspaceFileMatch(fileLinkMeta),
      });
    const isAppBundle = isMacOS && fileLinkMeta.filePath.endsWith(".app");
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
      fileLinkMeta.workspaceRelativePath ??
      (!canPreviewMedia && isHostPath(fileLinkMeta.filePath) ? fileLinkMeta.filePath : null);

    return (
      <MarkdownFileLink
        environmentId={environmentId}
        href={fileLinkMeta.targetPath}
        targetPath={fileLinkMeta.targetPath}
        iconPath={
          isAppBundle && cwd
            ? resolveWorkspaceFilePath(fileLinkMeta.filePath, cwd)
            : fileLinkMeta.filePath
        }
        isAppBundle={isAppBundle}
        workspaceRelativePath={fileLinkMeta.workspaceRelativePath}
        panelPath={isAppBundle ? null : panelPath}
        line={fileLinkMeta.line}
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
          resolvePathLinkTarget((await resolveHostPath()).absolutePath, cwd ?? "")
        }
        resolveCopyPaths={async () =>
          markdownFileCopyPaths(fileLinkMeta, await resolveHostPath(), cwd)
        }
        onOpenInPanel={(path) => openFileInPanel(fileLinkMeta, path)}
        onOpenMedia={
          threadRef && canPreviewMedia
            ? () => openMarkdownMedia(mediaPath, fileLinkMeta.filePath)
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
        onOpenInBrowser={
          canPreviewFiles && isBrowserPreviewFile(fileLinkMeta.filePath)
            ? () => openMarkdownFileInPreview(fileLinkMeta.filePath)
            : undefined
        }
      />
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
    sourceControlMedia,
    sourceControlMediaRepository,
    renderContextReference,
    headingLevelOffset,
    imageBaseDir,
    workspaceMutationId,
    inlineCodeFileLinkMetaByText,
    inline,
    isStreaming,
    previewMarkdownFences,
    linkTargetPreference,
    markdownFileLinkMetaByHref,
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
    projects,
    issueProjects,
    issueTrackers,
    linkedThreadPullRequestFor,
    resolveThreadPullRequest,
    resolvedTheme,
    pullRequestsEnabled,
    issuesEnabled,
    skills,
    threadRef,
    updateThreadPullRequestLink,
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

// A quote card is a block. These say nothing else shares its paragraph or list item on that side.
const LIST_MARKER = String.raw`(?:[-*+]|\d+[.)])[ \t]+`;
const CITATION_LEADS_BLOCK = new RegExp(
  String.raw`(?:(?:^|\n[ \t]*\n)[ \t>]*(?:${LIST_MARKER})?|\n[ \t>]*${LIST_MARKER})$`,
);
const CITATION_ENDS_BLOCK = new RegExp(
  String.raw`^[ \t]*(?:$|\n[ \t]*(?:\n|$)|\n[ \t>]*${LIST_MARKER})`,
);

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
  const { cwd, imageBaseDir, inlineCodeFileLinkMetaByText, fileLinkChip } = use(
    ChatMarkdownRendererContext,
  );
  if (node?.properties?.dataInlineCode != null) {
    const codeText = nodeToPlainText(children);
    const fileLinkMeta =
      inlineCodeFileLinkMetaByText.get(codeText.trim()) ??
      resolveInlineCodeFileLinkMeta(codeText, cwd, imageBaseDir ?? cwd);
    if (fileLinkMeta) {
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
  li: function MarkdownListItem({ node, children, ...props }) {
    const { skills, threadRef, environmentId } = use(ChatMarkdownRendererContext);
    // Resolve checkbox markers by offset to avoid rerendering list items on every streamed token.
    const isTaskItem = String(props.className ?? "").includes("task-list-item");
    return (
      <li {...props} data-list-item-offset={isTaskItem ? node?.position?.start.offset : undefined}>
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
  input: function MarkdownInput({ node: _node, type, checked, disabled: _disabled, ...props }) {
    const gt = useGT();
    const { onTaskListChange } = use(ChatMarkdownRendererContext);
    const text = use(ChatMarkdownTextContext);
    if (type !== "checkbox" || !onTaskListChange) {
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
          const listItemStart = Number(event.currentTarget.closest("li")?.dataset.listItemOffset);
          if (!Number.isSafeInteger(listItemStart)) return;
          const markerOffset = taskListMarkerOffset(text, listItemStart);
          if (markerOffset === null) return;
          onTaskListChange({ markerOffset, checked: event.currentTarget.checked });
        }}
      />
    );
  },
  a: function MarkdownAnchor({ node, href, children, title: _title, ...props }) {
    const gt = useGT();
    const {
      canOperateHost,
      canOperatePreview,
      cwd,
      environmentId,
      imageBaseDir,
      markdownFileLinkMetaByHref,
      threadRef,
      openMarkdownMedia,
      openChangeRequestLink,
      startDeferredLinkOpen,
      openIssueLink,
      openDeferredMarkdownLink,
      linkTargetPreference,
      openExternalLink,
      openExternalLinkInPreview,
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
    } = use(ChatMarkdownRendererContext);
    const text = use(ChatMarkdownTextContext);
    const citation = href ? parseAssistantCitationHref(href) : null;
    const before = node?.position?.start.offset;
    const after = node?.position?.end.offset;
    const leading = before !== undefined && CITATION_LEADS_BLOCK.test(text.slice(0, before));
    const trailing = after !== undefined && CITATION_ENDS_BLOCK.test(text.slice(after));
    if (citation) {
      return <AssistantCitationEmbed citation={citation} leading={leading} trailing={trailing} />;
    }
    const threadLink = href ? parseThreadLinkHref(href) : null;
    if (threadLink) {
      const written = hastPlainTextDeep(node);
      // An autolink's text is its own URL, which is no label.
      const label = written && parseThreadLinkHref(written) === null ? written : null;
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
    const contextReference = href ? parseComposerContextHref(href) : null;
    if (contextReference) {
      const label = hastPlainTextDeep(node) || contextReference.contextId;
      return renderContextReference ? (
        renderContextReference({ ...contextReference, label, leading, trailing })
      ) : (
        <span>{label}</span>
      );
    }
    const normalizedHref = href ? normalizeMarkdownLinkHrefKey(href) : "";
    const fileLinkMeta = normalizedHref
      ? (markdownFileLinkMetaByHref.get(normalizedHref) ??
        resolveMarkdownFileLinkMeta(normalizedHref, cwd, imageBaseDir ?? cwd))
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
      const pullRequestPreviewTarget = pullRequestCandidateUrl
        ? resolvePullRequestPreviewTarget({
            environmentId,
            projects,
            pullRequestsEnabled,
            url: pullRequestCandidateUrl,
            projectId: threadRef ? readThreadShell(threadRef)?.projectId : undefined,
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
                    projectId: threadRef ? readThreadShell(threadRef)?.projectId : undefined,
                    primaryEnvironmentId: appAtomRegistry.get(primaryEnvironmentIdAtom),
                    lendHostProject: threadRef !== undefined,
                  });
                  if (target !== null) preloadPullRequestDetailPanel();
                }
              : undefined;
      const canOpenInPreview =
        canOperatePreview && Boolean(threadRef && isPreviewAvailableFor(threadRef.environmentId));
      const linkChildren = <MarkdownLinkContext value>{children}</MarkdownLinkContext>;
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
    const start = node?.position?.start.offset;
    const end = node?.position?.end.offset;
    const source = start !== undefined && end !== undefined ? text.slice(start, end) : "";
    const copyMarkdown =
      source.startsWith("[") && source.includes("](")
        ? source
        : // Drive paths keep backslash escapes literally, so character references stand in.
          `[${(label || fileLinkMeta.basename).replace(/[\\[\]]/g, (char) => `&#${char.charCodeAt(0)};`)}](${markdownDestination(normalizedHref)})`;
    // Media previews resolve the parsed host path; they do not understand the sandbox: scheme.
    const labelledWithFile = isMarkdownFileLinkLabel(label, normalizedHref);
    const chip = fileLinkChip(
      fileLinkMeta,
      copyMarkdown,
      labelledWithFile,
      parseMarkdownSandboxFileLink(normalizedHref) ? undefined : normalizedHref,
    );
    return labelledWithFile ? (
      chip
    ) : (
      <span data-markdown-copy={copyMarkdown}>
        <span className="whitespace-normal">{children} </span>
        {chip}
      </span>
    );
  },
  code: MarkdownCode,
  img: function MarkdownImage({ node, title, src, alt, ...props }) {
    const {
      expandMedia,
      cwd,
      environmentId,
      sourceControlMedia,
      sourceControlMediaRepository,
      imageBaseDir,
      threadRef,
      workspaceMutationId,
      renderContextReference,
      fileLinkChip,
      resolvedTheme,
    } = use(ChatMarkdownRendererContext);
    const imageExpand = use(MarkdownLinkContext) ? undefined : expandMedia;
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
    const imageSource = classifyMarkdownImageSource(classifiedSrc, imageBaseDir ?? cwd);
    const mediaKind = mediaKindFromPath(classifiedSrc);
    if (mediaKind === "audio") {
      const filePath = imageSource._tag === "WorkspaceFile" ? imageSource.path : null;
      const name =
        (filePath ?? classifiedSrc.split(/[?#]/, 1)[0] ?? "").split(/[\\/]/).at(-1) ||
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
      const fileLinkMeta = resolveMarkdownFileLinkMeta(srcString, cwd, imageBaseDir ?? cwd);
      if (fileLinkMeta) return fileLinkChip(fileLinkMeta, copyMarkdown, false, srcString);
    }
    const kind = mediaKind ?? "image";
    const directUri = imageSource._tag === "Direct" ? imageSource.uri : null;
    const hostMediaUrl =
      directUri === null
        ? null
        : (sourceControlClients.mediaUrl(resolveProtocolRelativeMediaUrl(directUri))?.fetchUrl ??
          null);
    if (
      sourceControlMedia &&
      cwd !== undefined &&
      environmentId !== null &&
      directUri !== null &&
      hostMediaUrl !== null
    ) {
      return (
        <ChatMarkdownAssetImage
          environmentId={environmentId}
          resource={{
            _tag: SOURCE_CONTROL_MEDIA_ASSET,
            cwd,
            url: hostMediaUrl,
            ...(sourceControlMediaRepository ? { repository: sourceControlMediaRepository } : {}),
          }}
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
          fallbackSrc={hostMediaUrl}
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
    const fenceTitle = extractFenceTitle(extractPreCodeMeta(node));
    const highlightedCode = (
      <RenderErrorBoundary
        resetKeys={[codeBlock.code, language, diffThemeName, isStreaming]}
        fallback={<pre {...props}>{children}</pre>}
      >
        <Suspense
          fallback={
            <pre {...props} className="invisible" aria-hidden>
              {children}
            </pre>
          }
        >
          <SuspenseShikiCodeBlock
            className={codeBlock.className}
            code={codeBlock.code}
            themeName={diffThemeName}
            isStreaming={isStreaming}
          />
        </Suspense>
      </RenderErrorBoundary>
    );
    if (language === "mermaid") {
      return (
        <MarkdownMermaidCodeBlock
          code={codeBlock.code}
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

const markdownOptions = new WeakMap<MarkdownExtensions, Map<string, WordsHastOptions>>();

/** One options object per configuration, so equal messages share a renderer and its cache. */
function wordsOptions(
  extensions: MarkdownExtensions,
  flags: Omit<WordsHastOptions, "extensions">,
): WordsHastOptions {
  let byFlags = markdownOptions.get(extensions);
  if (!byFlags) markdownOptions.set(extensions, (byFlags = new Map()));
  const key = `${+flags.math}${+flags.breaks}${+flags.escapeHtml}${+flags.insights}`;
  let options = byFlags.get(key);
  if (!options) byFlags.set(key, (options = { ...flags, extensions }));
  return options;
}

const markdownRenderers = new WeakMap<
  WordsHastOptions,
  ReturnType<typeof createMarkdownRenderer>
>();

function markdownRenderer(markdown: WordsHastOptions) {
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

function hastClassName(node: HastElement): string | undefined {
  const { className } = node.properties;
  return Array.isArray(className) ? className.join(" ") : (className as string | undefined);
}

// Paragraphs and list items turn skill and model mentions in their text into chips, except in
// code and links, as SkillInlineText does.
function hastTextHasChip(node: HastElement, skills: ReadonlyArray<ServerProviderSkill>): boolean {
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
    imageBaseDir,
    inlineCodeFileLinkMetaByText,
    onTaskListChange,
    skills,
  } = state;
  const options: MarkdownIslandOptions = {
    components: CHAT_MARKDOWN_COMPONENTS,
    variant: String(headingLevelOffset),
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
          if (node.properties.dataInlineCode == null) return false;
          const codeText = hastPlainTextDeep(node);
          return (
            (inlineCodeFileLinkMetaByText.get(codeText.trim()) ??
              resolveInlineCodeFileLinkMeta(codeText, cwd, imageBaseDir ?? cwd)) != null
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
        case "li":
          return hastClassName(node)?.includes("task-list-item")
            ? withProperties(node, { dataListItemOffset: node.position?.start.offset })
            : node;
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

const WORKER_STREAMING_MIN_CHARS = 512;
const WORKER_STATIC_MIN_CHARS = 1_500;

type WorkerMarkdownSnapshot =
  | { readonly phase: "pending" }
  | { readonly phase: "ready"; readonly projection: WorkerProjectionResult }
  | { readonly phase: "fallback" };

const PENDING_MARKDOWN_SNAPSHOT: WorkerMarkdownSnapshot = { phase: "pending" };
const FALLBACK_MARKDOWN_SNAPSHOT: WorkerMarkdownSnapshot = { phase: "fallback" };

type WorkerMarkdownMachineState =
  | {
      readonly phase: "idle";
      readonly nextAttemptId: number;
      readonly snapshot: WorkerMarkdownSnapshot;
    }
  | {
      readonly phase: "active";
      readonly nextAttemptId: number;
      readonly workerKey: string;
      readonly modeKey: string;
      readonly activeAttemptId: number;
      readonly appliedAttemptId: number;
      readonly isStreaming: boolean;
      readonly snapshot: WorkerMarkdownSnapshot;
    }
  | {
      readonly phase: "fallback";
      readonly snapshot: WorkerMarkdownSnapshot;
    };

type WorkerMarkdownEvent =
  | {
      readonly type: "sync";
      readonly shouldOffload: boolean;
      readonly workerKey: string;
      readonly optionsKey: string | null;
      readonly modeKey: string;
      readonly splitBlocks: boolean;
      readonly text: string;
      readonly isStreaming: boolean;
    }
  | {
      readonly type: "outcome";
      readonly attemptId: number;
      readonly modeKey: string;
      readonly outcome: WorkerOutcome<WorkerProjectionResult>;
    }
  | { readonly type: "dispose" };

type WorkerMarkdownEffect =
  | { readonly type: "request"; readonly attemptId: number }
  | { readonly type: "dispose_worker"; readonly key: string };

function transitionWorkerMarkdown(
  state: WorkerMarkdownMachineState,
  event: WorkerMarkdownEvent,
): {
  readonly state: WorkerMarkdownMachineState;
  readonly effects: ReadonlyArray<WorkerMarkdownEffect>;
} {
  if (state.phase === "fallback") {
    return { state, effects: [] };
  }
  switch (event.type) {
    case "sync": {
      if (!event.shouldOffload || event.optionsKey === null) {
        if (state.phase !== "active") return { state, effects: [] };
        return {
          state: {
            phase: "idle",
            nextAttemptId: state.nextAttemptId,
            snapshot: state.snapshot,
          },
          effects: [{ type: "dispose_worker", key: state.workerKey }],
        };
      }
      if (
        !event.isStreaming &&
        state.snapshot.phase === "ready" &&
        state.snapshot.projection.key === event.workerKey &&
        state.snapshot.projection.optionsKey === event.optionsKey &&
        state.snapshot.projection.splitBlocks === event.splitBlocks &&
        state.snapshot.projection.text === event.text &&
        (state.phase === "idle" || state.activeAttemptId === state.appliedAttemptId)
      ) {
        return state.phase === "active"
          ? {
              state: {
                phase: "idle",
                nextAttemptId: state.nextAttemptId,
                snapshot: state.snapshot,
              },
              effects: [{ type: "dispose_worker", key: state.workerKey }],
            }
          : { state, effects: [] };
      }
      const attemptId = state.nextAttemptId + 1;
      const sameMode = state.phase === "active" && state.modeKey === event.modeKey;
      const effects: WorkerMarkdownEffect[] = [];
      if (state.phase === "active" && state.workerKey !== event.workerKey) {
        effects.push({ type: "dispose_worker", key: state.workerKey });
      }
      effects.push({ type: "request", attemptId });
      return {
        state: {
          phase: "active",
          nextAttemptId: attemptId,
          workerKey: event.workerKey,
          modeKey: event.modeKey,
          activeAttemptId: attemptId,
          appliedAttemptId: sameMode ? state.appliedAttemptId : 0,
          isStreaming: event.isStreaming,
          snapshot: state.snapshot,
        },
        effects,
      };
    }
    case "outcome": {
      if (state.phase !== "active" || state.modeKey !== event.modeKey) {
        return { state, effects: [] };
      }
      if (event.outcome.status === "unavailable") {
        if (event.attemptId !== state.activeAttemptId) {
          return { state, effects: [] };
        }
        return {
          state: { phase: "fallback", snapshot: FALLBACK_MARKDOWN_SNAPSHOT },
          effects: [{ type: "dispose_worker", key: state.workerKey }],
        };
      }
      if (event.outcome.status !== "ok") return { state, effects: [] };
      if (event.attemptId <= state.appliedAttemptId) return { state, effects: [] };
      if (!state.isStreaming && event.attemptId !== state.activeAttemptId) {
        return { state, effects: [] };
      }
      const snapshot: WorkerMarkdownSnapshot = {
        phase: "ready",
        projection: event.outcome.value,
      };
      if (!state.isStreaming) {
        return {
          state: {
            phase: "idle",
            nextAttemptId: state.nextAttemptId,
            snapshot,
          },
          effects: [{ type: "dispose_worker", key: state.workerKey }],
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
        effects: [{ type: "dispose_worker", key: state.workerKey }],
      };
  }
}

function createMarkdownProjectionController() {
  let state: WorkerMarkdownMachineState = {
    phase: "idle",
    nextAttemptId: 0,
    snapshot: PENDING_MARKDOWN_SNAPSHOT,
  };
  const listeners = new Set<() => void>();

  const apply = (
    event: WorkerMarkdownEvent,
    requestInput?: {
      readonly workerKey: string;
      readonly modeKey: string;
      readonly text: string;
      readonly splitBlocks: boolean;
      readonly options: SerializableWordsHastOptions;
    },
  ) => {
    const previousSnapshot = state.snapshot;
    const next = transitionWorkerMarkdown(state, event);
    state = next.state;
    for (const effect of next.effects) {
      if (effect.type === "dispose_worker") {
        disposeMarkdownProjectionInWorker(effect.key);
      } else if (effect.type === "request" && requestInput !== undefined) {
        const attemptId = effect.attemptId;
        const { workerKey, modeKey, text, splitBlocks, options } = requestInput;
        void projectMarkdownInWorker({
          key: workerKey,
          text,
          splitBlocks,
          options,
        }).then((outcome) => {
          apply({ type: "outcome", attemptId, modeKey, outcome });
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
      readonly shouldOffload: boolean;
      readonly workerKey: string;
      readonly optionsKey: string | null;
      readonly modeKey: string;
      readonly splitBlocks: boolean;
      readonly text: string;
      readonly isStreaming: boolean;
      readonly options: SerializableWordsHastOptions | null;
    }) => {
      apply(
        {
          type: "sync",
          shouldOffload: input.shouldOffload && input.options !== null,
          workerKey: input.workerKey,
          optionsKey: input.optionsKey,
          modeKey: input.modeKey,
          splitBlocks: input.splitBlocks,
          text: input.text,
          isStreaming: input.isStreaming,
        },
        input.options === null
          ? undefined
          : {
              workerKey: input.workerKey,
              modeKey: input.modeKey,
              text: input.text,
              splitBlocks: input.splitBlocks,
              options: input.options,
            },
      );
    },
    dispose: () => apply({ type: "dispose" }),
  };
}

function selectActiveWorkerBlocks(
  snapshot: WorkerMarkdownSnapshot,
  input: {
    readonly workerKey: string;
    readonly workerOptionsKey: string | null;
    readonly text: string;
    readonly isStreaming: boolean;
    readonly canSplitBlocks: boolean;
    readonly shouldOffloadToWorker: boolean;
    readonly hasTaskListChange: boolean;
  },
): ReadonlyArray<MarkdownProjectedBlock> | null {
  if (snapshot.phase !== "ready" || input.workerOptionsKey === null) return null;
  const { projection } = snapshot;
  if (projection.key !== input.workerKey || projection.optionsKey !== input.workerOptionsKey) {
    return null;
  }
  if (
    !projection.splitBlocks &&
    projection.blocks.length === 1 &&
    projection.blocks[0]!.source === input.text
  ) {
    return projection.blocks;
  }
  if (input.canSplitBlocks && projection.splitBlocks && projection.text === input.text) {
    return projection.blocks;
  }
  if (!input.shouldOffloadToWorker) return null;
  if (input.canSplitBlocks) {
    return projection.splitBlocks && input.text.startsWith(projection.text)
      ? projection.blocks
      : null;
  }
  if (
    !projection.splitBlocks &&
    projection.blocks.length === 1 &&
    input.isStreaming &&
    input.text.startsWith(projection.text)
  ) {
    return projection.blocks;
  }
  // Keep append-compatible streamed blocks while a settled large reply awaits its whole-doc parse.
  if (
    !input.hasTaskListChange &&
    projection.splitBlocks &&
    (projection.text === input.text || input.text.startsWith(projection.text))
  ) {
    return projection.blocks;
  }
  return null;
}

const shiftedSpeechTrees = new WeakMap<HastRoot, Map<number, HastRoot>>();

function shiftSpeechElement(node: HastElement, offset: number): HastElement {
  let nextChildren: HastElement["children"] | undefined;
  for (let index = 0; index < node.children.length; index += 1) {
    const child = node.children[index]!;
    if (child.type !== "element") continue;
    const shifted = shiftSpeechElement(child, offset);
    if (shifted !== child) {
      nextChildren ??= node.children.slice();
      nextChildren[index] = shifted;
    }
  }
  const { properties } = node;
  const speechStart =
    typeof properties.dataSpeechStart === "number" ? properties.dataSpeechStart + offset : null;
  const speechEnd =
    typeof properties.dataSpeechEnd === "number" ? properties.dataSpeechEnd + offset : null;
  const mathStart =
    typeof properties.dataMathStart === "number" ? properties.dataMathStart + offset : null;
  const mathEnd =
    typeof properties.dataMathEnd === "number" ? properties.dataMathEnd + offset : null;
  if (speechStart === null && speechEnd === null && mathStart === null && mathEnd === null) {
    return nextChildren ? { ...node, children: nextChildren } : node;
  }
  return {
    ...node,
    properties: {
      ...properties,
      ...(speechStart !== null ? { dataSpeechStart: speechStart } : {}),
      ...(speechEnd !== null ? { dataSpeechEnd: speechEnd } : {}),
      ...(mathStart !== null ? { dataMathStart: mathStart } : {}),
      ...(mathEnd !== null ? { dataMathEnd: mathEnd } : {}),
    },
    ...(nextChildren ? { children: nextChildren } : {}),
  };
}

function shiftSpeechOffsets(tree: HastRoot, offset: number): HastRoot {
  if (offset === 0) return tree;
  let byOffset = shiftedSpeechTrees.get(tree);
  if (!byOffset) {
    byOffset = new Map();
    shiftedSpeechTrees.set(tree, byOffset);
  }
  const cached = byOffset.get(offset);
  if (cached) return cached;
  let nextChildren: HastRoot["children"] | undefined;
  for (let index = 0; index < tree.children.length; index += 1) {
    const child = tree.children[index]!;
    if (child.type !== "element") continue;
    const shifted = shiftSpeechElement(child, offset);
    if (shifted !== child) {
      nextChildren ??= tree.children.slice();
      nextChildren[index] = shifted;
    }
  }
  const shifted = nextChildren ? { ...tree, children: nextChildren } : tree;
  byOffset.set(offset, shifted);
  return shifted;
}

interface RenderedMarkdownBlock {
  readonly source: string;
  readonly tree?: HastRoot | undefined;
  readonly sourceOffset: number;
}

function buildRenderedMarkdownBlocks(
  activeWorkerBlocks: ReadonlyArray<MarkdownProjectedBlock> | null,
  syncBlocks: ReadonlyArray<string> | null,
): ReadonlyArray<RenderedMarkdownBlock> {
  let offset = 0;
  if (activeWorkerBlocks !== null) {
    return activeWorkerBlocks.map((block) => {
      const sourceOffset = offset;
      offset += block.source.length;
      return { source: block.source, tree: block.tree, sourceOffset };
    });
  }
  if (syncBlocks === null) return [];
  return syncBlocks.map((source) => {
    const sourceOffset = offset;
    offset += source.length;
    return { source, sourceOffset };
  });
}

const MarkdownSource = memo(function MarkdownSource({
  text,
  markdown,
  cache,
  preparsedTree,
  sourceOffset = 0,
}: {
  text: string;
  markdown: WordsHastOptions;
  /** The text will not change again; streamed text would only fill the cache with prefixes. */
  cache: boolean;
  preparsedTree?: HastRoot | undefined;
  /** UTF-16 start offset of this block in the full message, for read-aloud range attributes. */
  sourceOffset?: number | undefined;
}) {
  const render = markdownRenderer(markdown);
  const entry = preparsedTree ? render.prepareTree(preparsedTree) : render.parse(text);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Caching during render would make React Compiler rebuild the element when `cache` flips.
  useEffect(() => {
    if (cache) render.remember(text, entry);
  }, [render, text, entry, cache]);
  const islandState = use(ChatMarkdownRendererContext);
  const tree = sourceOffset === 0 ? entry.tree : shiftSpeechOffsets(entry.tree, sourceOffset);
  return (
    <ChatMarkdownTextContext value={text}>
      {islandState
        ? renderHastWithIslands(tree, markdownIslandOptions(islandState))
        : sourceOffset === 0
          ? render.element(entry)
          : render.element({ tree })}
    </ChatMarkdownTextContext>
  );
});

function ChatMarkdown({
  text,
  className,
  inline = false,
  lineBreaks = false,
  parseRawHtml = true,
  extensions = NO_EXTENSIONS,
  renderInsights = false,
  ...props
}: ChatMarkdownProps) {
  const { isStreaming, streamingId } = props;
  const workerInstanceId = useId();
  const workerKey = streamingId
    ? `stream:${streamingId}:${workerInstanceId}`
    : `msg:${workerInstanceId}`;
  const [textAtMount] = useState(text);
  const [remounted] = useState(
    () => streamingId !== undefined && shownStreamingIds.has(streamingId),
  );
  const [hasStreamed, setHasStreamed] = useState(isStreaming === true);
  if (isStreaming === true && !hasStreamed) setHasStreamed(true);
  const [workerController] = useState(createMarkdownProjectionController);
  const workerSnapshot = useSyncExternalStore(
    workerController.subscribe,
    workerController.getSnapshot,
  );
  const mathEnabled = useClientSettings((settings) => settings.mathRenderingEnabled);
  // Streaming and stream completion keep split blocks so code blocks stay mounted and preserve
  // selections; offsets for task edits and document-wide extensions need the whole text.
  const canSplitBlocks =
    (isStreaming === true || hasStreamed) &&
    !inline &&
    extensions === NO_EXTENSIONS &&
    !props.onTaskListChange;
  const markdown = wordsOptions(extensions, {
    math: mathEnabled,
    breaks: lineBreaks,
    escapeHtml: !parseRawHtml,
    insights: renderInsights && text.includes("★ Insight"),
  });
  const renderer = markdownRenderer(markdown);
  const serializableMarkdown = canOffloadWordsOptions(markdown) ? markdown : null;
  const workerOptionsKey =
    serializableMarkdown === null ? null : serializeWordsOptionsKey(serializableMarkdown);
  const staticOffloadAllowed = extensions.footnotes == null && extensions.preview == null;
  const shouldOffloadToWorker =
    !inline &&
    workerSnapshot.phase !== "fallback" &&
    serializableMarkdown !== null &&
    isMarkdownWorkerAvailable() &&
    (isStreaming === true
      ? text.length >= WORKER_STREAMING_MIN_CHARS
      : staticOffloadAllowed &&
        text.length >= WORKER_STATIC_MIN_CHARS &&
        !renderer.hasCached(text));
  const workerModeKey =
    shouldOffloadToWorker && serializableMarkdown !== null && workerOptionsKey !== null
      ? `${workerKey}\u0000${workerOptionsKey}\u0000${canSplitBlocks ? "1" : "0"}`
      : "";
  const activeWorkerBlocks = selectActiveWorkerBlocks(workerSnapshot, {
    workerKey,
    workerOptionsKey,
    text,
    isStreaming: isStreaming === true,
    canSplitBlocks,
    shouldOffloadToWorker,
    hasTaskListChange: Boolean(props.onTaskListChange),
  });
  const deferInitialLargeParse =
    shouldOffloadToWorker &&
    activeWorkerBlocks === null &&
    text.length >= WORKER_STATIC_MIN_CHARS &&
    staticOffloadAllowed;
  const syncBlocks =
    activeWorkerBlocks !== null || deferInitialLargeParse
      ? null
      : canSplitBlocks
        ? (splitMarkdownBlocks(text) ?? [text])
        : [text];
  const streamingBlocks = canSplitBlocks
    ? (activeWorkerBlocks?.map((block) => block.source) ?? syncBlocks)
    : null;
  const renderedBlocks = buildRenderedMarkdownBlocks(activeWorkerBlocks, syncBlocks);
  const { componentState, handleCopy, markdownRef, localMediaPreview, closeLocalMediaPreview } =
    useChatMarkdownState({ text, inline, ...props }, streamingBlocks);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Records the reply outside React so the next mount after a thread switch or virtualized scroll knows it was shown.
  useEffect(() => {
    if (isStreaming && streamingId !== undefined) shownStreamingIds.add(streamingId);
  }, [isStreaming, streamingId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- disposes the message's cached block projection in the Web Worker on unmount or Activity hide
  useEffect(() => () => workerController.dispose(), [workerController]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- offloads streaming and large markdown parsing to the Web Worker with latest-wins deduplication
  useEffect(() => {
    workerController.sync({
      shouldOffload: shouldOffloadToWorker,
      workerKey,
      optionsKey: workerOptionsKey,
      modeKey: workerModeKey,
      splitBlocks: canSplitBlocks,
      text,
      isStreaming: isStreaming === true,
      options: serializableMarkdown,
    });
  }, [
    canSplitBlocks,
    isStreaming,
    serializableMarkdown,
    shouldOffloadToWorker,
    text,
    workerController,
    workerKey,
    workerModeKey,
    workerOptionsKey,
  ]);

  const Root = inline ? "span" : "div";
  const bindMarkdownRef = (node: HTMLElement | null) => {
    markdownRef.current = node;
  };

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
    >
      <ChatMarkdownRendererContext value={componentState}>
        {deferInitialLargeParse ? (
          <div className="whitespace-pre-wrap">{text}</div>
        ) : (
          renderedBlocks.map((block, index) => (
            <MarkdownSource
              // oxlint-disable-next-line react/no-array-index-key -- split blocks only change at the end
              key={index}
              text={block.source}
              markdown={markdown}
              preparsedTree={block.tree}
              sourceOffset={block.sourceOffset}
              // Every block before the last is finished, so its parse can be reused.
              cache={!isStreaming || index < renderedBlocks.length - 1}
            />
          ))
        )}
      </ChatMarkdownRendererContext>
      {localMediaPreview ? (
        <ExpandedImageDialog preview={localMediaPreview} onClose={closeLocalMediaPreview} />
      ) : null}
    </Root>
  );
}

export default memo(ChatMarkdown);
