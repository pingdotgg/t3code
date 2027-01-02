import { storesPastedSecretsOf } from "./composer/pendingKeys.ts";
import { CarryDraftPicks } from "./composer/draftPicks.ts";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import type * as View from "effect/ui/View";
import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Mount from "effect/ui/Mount";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import { lastUsedProjectOf } from "./newThread/lastUsedProject.ts";
import * as Html from "effect/ui/html/Html";
import * as HtmlCommand from "effect/ui/html/HtmlCommand";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import { WorktreeLayoutCommand } from "@t3tools/contracts/workspaceFolders";
import {
  EnvironmentMachineKind,
  ScopedProjectRef,
  ScopedThreadRef,
} from "@t3tools/contracts/environment";
import { ProjectId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  resolveDefaultWorktreeBaseBranch,
  worktreeAheadTarget,
} from "@t3tools/client-runtime/state/vcs";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveReportedProviderEnabled } from "@t3tools/contracts/settings";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import { VcsCreateWorktreeInput, type VcsStatusResult } from "@t3tools/contracts/git";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { wasLaunchThreadIdTaken } from "@t3tools/client-runtime/errors";
import { chooseLoadBalancedEnvironment } from "@t3tools/client-runtime/load-balancing";
import { refSearchMatches, sanitizeNewRefName } from "@t3tools/shared/git";
import { projectDefaultProviderSelection } from "../lib/projectDefaultModel.ts";
import {
  resolveNewThreadEnvMode,
  resolveProjectSettings,
  resolveSendEnvMode,
} from "@t3tools/shared/projectSettings";
import type { T3ProjectFile } from "@t3tools/contracts/t3ProjectFile";
import { resolveWorktreeRepositorySelection } from "@t3tools/client-runtime/state/thread-repositories";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  Folder,
  FolderGit,
  FolderGit2,
  FolderPlus,
  GitBranch,
  History,
  Copy,
  Download,
  PanelBottom,
  PanelRight,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Scale,
  SquareMenu,
  ListTree,
} from "lucide";
import { msg, part, plural, select, type M as Messages } from "gt-i18n";
import { scopedProjectKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import {
  deriveLogicalProjectKeyFromSettings,
  selectGroupProjectPerEnvironment,
  deriveProjectGroupLabel,
  selectGroupDefaultProject,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../i18n/I18n.ts";
import { messagesFor } from "../i18n/messages.ts";
import {
  environmentPinFailedToast,
  isPinnedSectionBoundary,
  isPinShortcut,
  PinShortcutPressed,
  SetEnvironmentPinned,
  setEnvironmentPinned,
} from "./settings/connections/environmentPin.ts";
import {
  DEV_REPLAY_PROVIDER,
  extractModelOptions,
  ProjectItem,
  projectRefOf,
  ProviderModelOption,
  UploadedAttachment,
} from "../model.ts";
import {
  DEFAULT_PROJECT_GROUPING,
  firstInProjectOrder,
  historyProjectKeyOf,
  projectDisplayTitle,
} from "../lib/projectGroups.ts";
import { readUiState } from "../lib/appsWebUiState.ts";
import {
  type KeybindingCommand,
  appKeybindingsOf,
  awayHome,
  resolveHandledCommand,
  shortcutLabelForCommand,
} from "../lib/keybindings.ts";
import { textDirection, type TextDirection } from "@t3tools/shared/textDirection";
import { writeDraftContext } from "./composer/draftContext.ts";
import { AddHandoff } from "./composer/reviewComments.ts";
import { PullRequestHandoff } from "./pullRequest/pullRequestHandoff.ts";
import {
  DraftCheckoutPullRequest,
  DraftSession,
  draftComposerKey,
  draftNotSentToastId,
  draftSessionStore,
  EnvironmentSelection,
  EnvMode,
  InteractionMode,
} from "./newThread/draftSession.ts";
import { AppRoute, DraftId, threadRoute } from "../routes.ts";
import * as ComposerApi from "../services/ComposerApi.ts";
import * as Environments from "../services/Environments.ts";
import * as SettingsDataApi from "../services/SettingsDataApi.ts";
import { ThreadDetailsCard } from "./thread/ThreadDetailsCard.ts";
import { DismissDetailsPopover, TrackChatCanvas } from "./thread/mounts.ts";
import * as EnvironmentServices from "../services/EnvironmentServices.ts";
import * as ServerConfigService from "../services/ServerConfig.ts";
import * as T3Rpc from "../services/T3Rpc.ts";
import * as ProjectFavicons from "../services/ProjectFavicons.ts";
import * as T3Server from "../services/T3Server.ts";
import { environmentRouter } from "../queries/environment.ts";
import { GetSourceControlWriteAccess } from "../queries/GetSourceControlWriteAccess.ts";
import { ListIgnoredFiles } from "../queries/ListIgnoredFiles.ts";
import { LiveClientSettings } from "../queries/LiveClientSettings.ts";
import { LiveComposerCatalog } from "../queries/LiveComposerCatalog.ts";
import { offersLinkedEnvironments } from "@t3tools/client-runtime/link-request";
import { GetLinkedEnvironmentIds } from "../queries/GetLinkedEnvironmentIds.ts";
import { LiveServerConfig } from "../queries/LiveServerConfig.ts";
import { LiveVcsStatus } from "../queries/LiveVcsStatus.ts";
import { GetT3ProjectFile } from "../queries/GetT3ProjectFile.ts";
import { previewFilesOf } from "./preview/PreviewComposerInbox.ts";
import {
  LiveWorktreeRepositories,
  type WorktreeRepositories,
} from "../queries/LiveWorktreeRepositories.ts";
import {
  Alert,
  Button,
  ContextMenu,
  InlineButton,
  inlineButtonClass,
  Input,
  LucideIcon,
  Menu,
  Popover,
  Separator,
  Spinner,
  Switch,
  Toast,
  Toggle,
  Tooltip,
  VirtualList,
} from "../ui/index.ts";
import { ComposerAsk, ComposerRequest } from "./composer/composerState.ts";
import { FileDropOverlay } from "./composer/FileDropOverlay.ts";
import {
  LayoutApproval,
  WorktreeLayoutApprovalDialog,
} from "./newThread/WorktreeLayoutApprovalDialog.ts";
import {
  RememberedWorktreeChoice,
  rememberChoice,
  rememberedChoiceOf,
  worktreeAfterBranchPick,
  worktreeChoiceKey,
  worktreeChoicesStore,
} from "./newThread/newThreadWorktree.ts";
import { WorktreeRepositoriesControl } from "./newThread/WorktreeRepositoriesControl.ts";
import {
  CollapseContextStripLabels,
  ADD_TO_MACHINE_LABEL,
  LOCKED_ROW,
  STRIP_CONTROL,
} from "./newThread/contextStripLabels.ts";
import { DraftNotice } from "./newThread/DraftNotice.ts";
import {
  type AddProjectTarget,
  AddProjectToMachineDialog,
  ProjectFileCopies,
  StartCloneToMachine,
} from "./newThread/AddProjectToMachineDialog.ts";
import { Composer } from "./Composer.ts";
import { parsePullRequestReference } from "@t3tools/client-runtime/pull-request-link-input";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as SourceControlApi from "../services/SourceControlApi.ts";
import { changeRequestTerm } from "./pullRequest/presentation.ts";
import { ObserveRefsEnd } from "./ObserveRefsEnd.ts";
import { SourceControlIconImage } from "./settings/AgentsSourceControlIcons.ts";
import { RightPanelStore, TerminalStore } from "./app/appCommands.ts";
import {
  rightPanelOpenIn,
  terminalOpenIn,
  withRightPanelOpen,
  withTerminalOpen,
} from "./app/appState.ts";
import { CopyText } from "./panel/clipboard.ts";
import { PanelAsk, PanelRequest } from "./panel/panelRequest.ts";
import { LinkResolution, ResolveChangeRequestLink } from "./panel/openChangeRequest.ts";
import { OpenExternal } from "./pullRequest/listShared.ts";
import { MachineIcon } from "./settings/AgentsMachineIcon.ts";
import { ProjectAvatar } from "./sidebar/sidebarVisuals.ts";
import { AppClock } from "../lib/appClock.ts";
import { makeOperationRunner, operationErrorText } from "./sidebar/sidebarOperations.ts";
import { SidebarOperation } from "./sidebar/sidebarSchema.ts";
import {
  compatibleRuntimeModes,
  isRuntimeModeValue,
  modelKey,
  RUNTIME_MODE_CONFIG,
} from "../domain/composer/composerLogic.ts";
import {
  permissionItems,
  PermissionsSection,
  RuntimeModeIcon,
} from "./composer/ComposerControls.ts";
import { StickyModel } from "./composer/stickyModel.ts";
import { comboboxContains } from "../lib/comboboxFilter.ts";
import {
  type ComposerCatalog,
  LaunchThreadInput,
  ModelChoice,
  ModelOptionSelection,
  RuntimeModeValue,
  ThreadMention,
} from "../domain/composer/composerSchemas.ts";

export const NewThreadEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  /** Tells two environments with the same name apart, as `environmentDisplayLabel` shows. */
  address: Schema.optional(Schema.NullOr(Schema.String)),
  /** The machine's icon in the "Run on" picker and project badges; a server when absent. */
  machine: Schema.optional(EnvironmentMachineKind),
  /** Pinned on this device: listed first in "Run on", under a separator from the rest. */
  pinned: Schema.optional(Schema.Boolean),
});
export type NewThreadEnvironment = typeof NewThreadEnvironment.Type;

/** Each environment with its picker label, " · host" added when two share a name. */
const labelledEnvironments = (environments: ReadonlyArray<NewThreadEnvironment>) => {
  const entries = environments.map((env) => ({ ...env, address: env.address ?? null }));
  return entries.map((env) => ({
    ...env,
    label: Environments.environmentDisplayLabel(env, entries),
  }));
};

export const NewThreadProps = Schema.Struct({
  /** Projects of every environment; the picker groups them across machines. */
  projects: Schema.Array(ProjectItem),
  /** The primary environment's models; another environment's arrive from its config. */
  primaryEnvironmentId: EnvironmentId,
  /**
   * The machine whose keymap the app's shortcuts follow (App's home environment), as apps/web's
   * primaryServerKeybindingsAtom; the draft's machine when omitted.
   */
  homeEnvironmentId: Schema.optional(EnvironmentId),
  /**
   * Set on a client with no primary (the hosted app): `primaryEnvironmentId` is then only where a
   * draft with no project starts, and its models arrive from its config like any machine's.
   */
  noPrimary: Schema.optional(Schema.Boolean),
  modelOptions: Schema.Array(ProviderModelOption),
  /** Connected environments; the picker lists those that have the draft's project. */
  environments: Schema.optional(Schema.Array(NewThreadEnvironment)),
  /** The project picked in the palette's "New thread in..." page; absent opens the first. */
  initialProject: Schema.optional(ScopedProjectRef),
  /**
   * Projects whose machine has no provider that can start a thread, with the checkout on another
   * machine a draft opens on instead when the user picks the project but not its machine.
   */
  providerFallbacks: Schema.optional(
    Schema.Array(Schema.Struct({ from: ScopedProjectRef, to: ScopedProjectRef })),
  ),
  /** The draft session this view edits (`/draft/:draftId`); its pickers persist under the id. */
  draftId: Schema.optional(DraftId),
  /**
   * App renders `AppRoute.Draft`: without a `draftId` the view mints a draft session from its
   * initial state and replaces the route with `/draft/<id>`, as apps/web opens drafts.
   */
  draftRouting: Schema.optional(Schema.Boolean),
  /** `/new?noProject=true` (`chat.newWithoutProject`): the draft starts in the scratch project. */
  startWithoutProject: Schema.optional(Schema.Boolean),
  /** The branch a fresh draft starts on, such as from "New thread on <branch>". */
  initialBranch: Schema.optional(Schema.String),
  /** A group heading's New thread in group: the thread joins this group when sent. */
  initialGroup: Schema.optional(ThreadGroup),
  /** The model a fresh draft starts on, such as from a prompt link; absent follows the project. */
  initialModel: Schema.optional(ModelChoice),
  /** The projects with threads, by scoped key: a new name-only project starts in its checkout. */
  threadedProjects: Schema.optional(Schema.Array(Schema.String)),
  theme: Schema.optional(Schema.Literals(["dark", "light"])),
});
export type NewThreadProps = typeof NewThreadProps.Type;

export { draftComposerKey } from "./newThread/draftSession.ts";

/**
 * A draft's terminal drawer, as apps/web's on a draft: the thread the draft starts as on its
 * machine, so the drawer apps/web kept for it carries over and its toasts show on the draft page.
 */
export const draftTerminalProps = (environmentId: EnvironmentId, threadId: ThreadId) => ({
  threadId,
  environmentId,
});
const Picker = Schema.Literals([
  "none",
  "environment",
  "project",
  "workspace",
  "branch",
  "repositories",
  "permissions",
  "run-context",
  /** The run-context menu's "Add to another machine" submenu, over that menu. */
  "add-machine",
]);

// apps/web's DraftHeroProjectHeading: the heading reads as one sentence only while that
// sentence fits; the hidden copy is measured whatever the current layout, so it can't oscillate.
const FitDraftHeroInline = Mount.make("FitDraftHeroInline", { args: {} }, (node: HTMLElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const inline = node.querySelector<HTMLElement>("[data-draft-hero-inline]");
      const update = () => {
        const fits =
          inline !== null &&
          inline.getBoundingClientRect().width <= node.getBoundingClientRect().width;
        node.dataset.inline = String(fits);
      };
      update();
      const observer = new ResizeObserver(update);
      observer.observe(node);
      if (inline) observer.observe(inline);
      return observer;
    }),
    (observer) => Effect.sync(() => observer.disconnect()),
  ).pipe(Effect.as(Component.noop)),
);

/** What the composer submitted, as `SubmittedComposerPrompt` carries it. */
const Submission = Schema.Struct({
  text: Schema.String,
  attachments: Schema.Array(UploadedAttachment),
  modelOptions: Schema.Array(ModelOptionSelection),
  /** The extra models' options, by `choiceKey`. */
  extraModelOptions: Schema.Record(Schema.String, Schema.Array(ModelOptionSelection)),
  threadMentions: Schema.Array(ThreadMention),
  background: Schema.Boolean,
});
type Submission = typeof Submission.Type;

export const NewThreadModel = Schema.Struct({
  /** A group draft's group, which the thread joins when sent. */
  group: Schema.optional(Schema.NullOr(ThreadGroup)),
  /** The environment the thread starts in. */
  selectedEnvironmentId: EnvironmentId,
  selectedProjectId: Schema.NullOr(ProjectId),
  /** The model the user picked, or null to follow the project's default. */
  pickedModel: Schema.NullOr(ModelChoice),
  /** More models to start the same prompt on, each in its own worktree. */
  extraModels: Schema.Array(ModelChoice),
  interactionMode: InteractionMode,
  /** The permissions the user picked, or null for the project's default. */
  runtimeMode: Schema.NullOr(RuntimeModeValue),
  /**
   * The workspace the user picked, or null to follow the workspace default (Settings → New
   * thread mode, as the project and its t3.json override it), as apps/web's `workspaceExplicit`.
   */
  envMode: Schema.NullOr(EnvMode),
  refs: Schema.Array(ComposerApi.DraftRef),
  refsCwd: Schema.NullOr(Schema.String),
  /** Where the branch list's next page starts; null once every ref is listed. */
  refsNextCursor: Schema.NullOr(Schema.Number),
  /** How many refs the search finds in all, for apps/web's "Showing N of M refs". */
  refsTotal: Schema.NullOr(Schema.Number),
  /** A page of the branch list failed; it is asked again until it loads, as apps/web's. */
  refsFailed: Schema.Boolean,
  /** The search the server found `refs` by, as apps/web's paginated branch list. */
  refsQuery: Schema.optional(Schema.String),
  refsLoadingMore: Schema.Boolean,
  /** The draft session this view persists to; null until minted or without draft routing. */
  draftId: Schema.NullOr(DraftId),
  /** Waiting for the scratch project ("start without a project"). */
  scratch: Schema.Boolean,
  previousWorktree: Schema.NullOr(ComposerApi.PreviousWorktree),
  projectQuery: Schema.String,
  /** The picker's row order when it opened: pinning a row keeps rows in place while it's open. */
  projectOrder: Schema.Array(Schema.String),
  /** The machines' order when "Run on" opened, so a pin does not move a row under the pointer. */
  environmentOrder: Schema.Array(Schema.String),
  /** The open picker's highlighted row, which the thread pin shortcut pins. */
  pinHighlight: Schema.NullOr(Schema.String),
  /** The project row the arrow keys last moved to, which the list scrolls to; the pointer doesn't. */
  projectScrollKey: Schema.NullOr(Schema.String),
  favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  selectedBranch: Schema.NullOr(Schema.String),
  branchQuery: Schema.String,
  /** A New worktree starts from the base branch's remote commit; the default's while `envMode` is null. */
  startFromOrigin: Schema.Boolean,
  /** The worktree being prepared ahead while the prompt is edited, as its request's key. */
  worktreeAheadPending: Schema.NullOr(Schema.String),
  /** The existing worktree a picked branch moved the draft into; null runs in the project's checkout. */
  worktreePath: Schema.NullOr(Schema.String),
  /** This draft's choice of tracked repositories; null follows `remembered`. */
  worktreeRepositories: Schema.NullOr(Schema.Array(Schema.String)),
  /** The selected project's last choice on this device, under its `worktreeChoiceKey`. */
  remembered: Schema.NullOr(
    Schema.Struct({ key: Schema.String, choice: RememberedWorktreeChoice }),
  ),
  repositoryFilter: Schema.String,
  /** A worktree send held while its project's layout commands wait for approval. */
  pendingLaunch: Schema.NullOr(
    Schema.Struct({
      inputs: Schema.Array(LaunchThreadInput),
      background: Schema.Boolean,
      project: ScopedProjectRef,
      projectTitle: Schema.String,
      text: Schema.String,
    }),
  ),
  layoutApproval: Schema.NullOr(LayoutApproval),
  /** Hands a held prompt back to the composer when its send is called off. */
  composerRequest: Schema.NullOr(ComposerRequest),
  requestSeq: Schema.Number,
  /** Files are dragged over the draft, which shows apps/web's drop overlay. */
  fileDragActive: Schema.Boolean,
  picker: Picker,
  error: Schema.NullOr(Schema.String),
  /** The header's details toggle, kept here as ThreadView keeps its own. */
  detailsOpen: Schema.Boolean,
  // As the thread view: inline beside the chat lane while it fits, otherwise a popover.
  detailsPopoverOpen: Schema.Boolean,
  detailsFits: Schema.Boolean,
  detailsTall: Schema.Boolean,
  /** The draft session's thread id; null until one is minted. */
  draftThreadId: Schema.NullOr(ThreadId),
  /** apps/web's canOperateThread on the selected machine, which Add to chat needs; unknown at first. */
  operateGranted: Schema.optional(
    Schema.Struct({ environmentId: EnvironmentId, granted: Schema.Boolean }),
  ),
  /** The branch whose "Copy branch name" menu is open at the pointer, on the web. */
  branchMenu: Schema.NullOr(
    Schema.Struct({ branch: Schema.String, x: Schema.Number, y: Schema.Number }),
  ),
  /** The model last picked in any composer here (apps/web's sticky selection). */
  stickyModel: Schema.NullOr(ModelChoice),
  /** Null follows Settings → Connections' load balancing until a machine is picked. */
  environmentSelection: Schema.NullOr(EnvironmentSelection),
  /** The machine load balancing picked for the draft; null while it hasn't. */
  loadBalancedEnvironmentId: Schema.NullOr(EnvironmentId),
  /** The last check of the machines' resources, for the "Auto balance" label. */
  machineCheck: Schema.Literals(["checking", "failed", "done"]),
  /** apps/web's composerHasAttachments, which keep a draft on the machine they went up to. */
  composerHasAttachments: Schema.optional(Schema.Boolean),
  /** The draft names saved API keys, whose files keep it on this machine (apps/web's machineLocked). */
  composerHasSavedKeys: Schema.optional(Schema.Boolean),
  /**
   * A send waiting on apps/web's refresh before sending: the machines are checked again, and a
   * move to another one waits for that machine's project to load (`moving`).
   */
  heldSend: Schema.NullOr(Schema.Struct({ submission: Submission, moving: Schema.Boolean })),
  /** "Add to another machine" is open, on the machine picked in the submenu if any. */
  addToMachine: Schema.NullOr(Schema.Struct({ targetEnvironmentId: Schema.NullOr(EnvironmentId) })),
  /** The right panel's pending ask: focus, once the user opens it. */
  panelRequest: Schema.NullOr(PanelRequest),
  /** apps/web's "Checkout pull request" dialog, opened from the branch picker; `seq` remounts it. */
  pullRequestDialog: Schema.NullOr(
    Schema.Struct({ reference: Schema.NullOr(Schema.String), seq: Schema.Number }),
  ),
  checkoutPullRequest: Schema.NullOr(DraftCheckoutPullRequest),
});
export type NewThreadModel = typeof NewThreadModel.Type;

export const NewThreadMessage = UiSchema.TaggedEnum({
  EnteredFileDrop: {},
  LeftFileDrop: {},
  DroppedFiles: { files: Schema.Array(Schema.instanceOf(File)) },
  SelectedEnvironment: { environmentId: EnvironmentId },
  SelectedProject: { project: ScopedProjectRef },
  SelectedComposerModel: ModelChoice.fields,
  SelectedComposerInteractionMode: { interactionMode: InteractionMode },
  SelectedComposerRuntimeMode: { runtimeMode: RuntimeModeValue },
  SelectedEnvMode: { envMode: EnvMode },
  ToggledComposerModel: ModelChoice.fields,
  RequestedOpenPicker: { picker: Picker },
  RequestedClosePicker: {},
  UpdatedBranchQuery: { query: Schema.String },
  PickedBranch: { branch: Schema.String },
  ToggledStartFromOrigin: { startFromOrigin: Schema.Boolean },
  /** apps/web onPromptEdit: the message was edited, so a New worktree can be prepared. */
  EditedComposerPrompt: {},
  SettledWorktreeAhead: { key: Schema.String },
  ChoseWorktreeRepositories: { repositories: Schema.Array(Schema.String) },
  UpdatedRepositoryFilter: { filter: Schema.String },
  UpdatedWorktreeBaseBranch: { branch: Schema.String },
  RecalledWorktreeChoice: { key: Schema.String, choice: RememberedWorktreeChoice },
  ClearedWorktreeLayout: {},
  FoundUnapprovedWorktreeLayout: { commands: Schema.Array(WorktreeLayoutCommand) },
  BlockedWorktreeLayout: { message: Schema.String },
  PressedApproveWorktreeLayout: {},
  PressedCancelWorktreeLayout: {},
  SucceededApproveWorktreeLayout: {},
  FailedApproveWorktreeLayout: { message: Schema.String },
  HandledComposerRequest: { seq: Schema.Number },
  LoadedRefs: {
    cwd: Schema.String,
    query: Schema.String,
    refs: Schema.Array(ComposerApi.DraftRef),
    nextCursor: Schema.NullOr(Schema.Number),
    totalCount: Schema.NullOr(Schema.Number),
  },
  /** The branch list's first page failed; it is asked again shortly. */
  FailedRefs: { cwd: Schema.String, query: Schema.String },
  /** apps/web's readInitialBranchRefs: a held first send stops waiting for the refs after 5 s. */
  GaveUpInitialRefs: { cwd: Schema.String },
  /** The branch list scrolled to its end. */
  ReachedRefsEnd: {},
  LoadedMoreRefs: {
    cwd: Schema.String,
    query: Schema.String,
    page: Schema.NullOr(ComposerApi.DraftRefPage),
  },
  /** The New worktree's base, found by name while the branch menu's list is not loaded. */
  LoadedSelectedRef: { cwd: Schema.String, ref: ComposerApi.DraftRef },
  SubmittedComposerPrompt: Submission.fields,
  PickedAutoEnvironment: {},
  /** The draft's saved composer holds attachments, which stay on the machine they're on. */
  ReadAutoEnvironmentAttachments: { attached: Schema.Boolean },
  /** The interval at which an unbalanced draft checks the machines again (apps/web's freshness). */
  ElapsedMachineCheckInterval: {},
  FocusedWindow: {},
  ChangedComposerAttachments: { present: Schema.Boolean },
  ChangedComposerSavedKeys: { present: Schema.Boolean },
  CheckedMachines: {
    environmentId: Schema.NullOr(EnvironmentId),
    failed: Schema.Boolean,
    forSend: Schema.Boolean,
  },
  /** The held send's machine has loaded what a send reads for the draft's project. */
  LoadedHeldSendMachine: {},
  /** The user tried to leave while a send waits, which stops it (apps/web's "Message not sent"). */
  TriedLeavingWithHeldSend: { attempt: Router.Attempt },
  /** The held prompt is back in the draft's storage, so the user can leave. */
  KeptHeldDraft: { attempt: Router.Attempt },
  PickedAddToMachine: { targetEnvironmentId: Schema.NullOr(EnvironmentId) },
  ClosedAddToMachine: {},
  StartedCloneToMachine: { project: ScopedProjectRef },
  DismissedFileCopyFailure: {},
  SucceededLaunchThread: {
    threadId: ThreadId,
    background: Schema.Boolean,
    /** What the first thread started on, which its composer draft keeps, as apps/web's. */
    started: Schema.optional(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: Schema.String,
        modelOptions: Schema.Array(ModelOptionSelection),
        runtimeMode: RuntimeModeValue,
      }),
    ),
  },
  FailedLaunchThread: {
    message: Schema.String,
    /** Nothing started: the draft's thread id belongs to another thread, so it takes a new one. */
    threadIdTaken: Schema.optionalKey(Schema.Literal(true)),
  },
  MintedDraft: { draftId: DraftId },
  MintedDraftThread: { threadId: ThreadId },
  ReportedThread: { thread: Schema.NullOr(ScopedThreadRef) },
  ReceivedOperateAccess: { environmentId: EnvironmentId, granted: Schema.Boolean },
  PressedToggleTerminal: {},
  PressedToggleRightPanel: {},
  /** apps/web's composer chips: a file opens in the draft's right panel, a pull request in its tab. */
  RequestedComposerOpenFile: { path: Schema.String },
  RequestedComposerOpenChangeRequest: { url: Schema.String },
  ResolvedComposerChangeRequest: { resolution: LinkResolution },
  /** The right panel acted on `panelRequest`. */
  HandledPanelRequest: { seq: Schema.Number },
  /** A pull request's ask from the right panel, for this draft's composer. */
  RequestedAddToComposer: { handoff: PullRequestHandoff },
  RequestedOpenTerminal: {},
  PressedPanelShortcut: { command: Schema.String },
  RightClickedBranch: { branch: Schema.String, x: Schema.Number, y: Schema.Number },
  DismissedBranchMenu: {},
  PickedCopyBranchName: { branch: Schema.String },
  PressedStartWithoutProject: {},
  SucceededEnsureScratch: { projectId: ProjectId },
  ReceivedPreviousWorktree: {
    projectId: ProjectId,
    seed: Schema.NullOr(ComposerApi.PreviousWorktree),
  },
  UpdatedProjectQuery: { query: Schema.String },
  PressedAddProject: {},
  PressedNewThreadInProject: { project: ScopedProjectRef },
  PressedToggleDetails: {},
  ChangedCanvasFit: { fits: Schema.Boolean, tall: Schema.Boolean },
  DismissedDetailsPopover: {},
  PressedPinProject: {
    project: ScopedProjectRef,
    members: Schema.Array(ScopedProjectRef),
    pinned: Schema.Boolean,
    /** A held key's auto-repeat, which must not undo the pin it made, as apps/web. */
    held: Schema.optional(Schema.Boolean),
  },
  FailedPinProject: { message: Schema.String },
  PressedPinEnvironment: { environmentId: EnvironmentId, pinned: Schema.Boolean },
  HighlightedPickerRow: { value: Schema.NullOr(Schema.String) },
  /** An arrow key in the project search moved the highlight to `key`. */
  MovedProjectHighlight: { key: Schema.String },
  CompletedPinEnvironment: { pinned: Schema.Boolean, error: Schema.NullOr(Schema.String) },
  PressedCreateRef: { name: Schema.String },
  SucceededCreateRef: { cwd: Schema.String, name: Schema.String },
  FailedCreateRef: { message: Schema.String },
  ReceivedFavicons: { favicons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  PressedComposerCommand: { command: Schema.String },
  PressedCheckoutPullRequest: { reference: Schema.String },
  ClosedPullRequestDialog: {},
  PreparedPullRequestThread: {
    branch: Schema.String,
    worktreePath: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.String,
  },
});
export type NewThreadMessage = typeof NewThreadMessage.Type;

export const NewThreadEvents = UiSchema.TaggedEnum({
  StartedThread: { thread: ScopedThreadRef },
  /** "Add project" in the project picker; App opens the sidebar's add-project field. */
  /** `group`: a group draft's group, which the added project's new thread keeps, as apps/web's. */
  RequestedAddProject: { group: Schema.optional(ThreadGroup) },
  /** The header's project crumb: a fresh draft in that project, as apps/web's. */
  /** `group`: a group draft's group, which the fresh draft keeps, as apps/web's. */
  RequestedNewThreadInProject: { project: ScopedProjectRef, group: Schema.optional(ThreadGroup) },
  /** The thread the draft starts as, which App scopes the page's toasts to, as apps/web's. */
  ChangedThread: { thread: Schema.NullOr(ScopedThreadRef) },
});
export type NewThreadEvents = typeof NewThreadEvents.Type;

/** Starts one thread per model; the first one opens unless started in the background. */
export class LaunchThreads extends Command.Service<LaunchThreads>()("t3/NewThreadLaunch", {
  args: {
    inputs: Schema.Array(LaunchThreadInput),
    background: Schema.Boolean,
    /** The draft's thread id, which the first thread starts as. */
    threadId: Schema.NullOr(ThreadId),
  },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ inputs, background, threadId }) =>
        Effect.forEach(inputs, (input, index) =>
          index === 0 && threadId !== null
            ? api.launchThread(input, threadId)
            : api.launchThread(input),
        ).pipe(
          Effect.match({
            onSuccess: ([threadId]) =>
              threadId === undefined
                ? NewThreadMessage.FailedLaunchThread({ message: msg("No model to start.") })
                : NewThreadMessage.SucceededLaunchThread({
                    threadId,
                    background,
                    ...(inputs[0] === undefined
                      ? {}
                      : {
                          started: {
                            provider: inputs[0].provider,
                            model: inputs[0].model,
                            modelOptions: inputs[0].modelOptions,
                            runtimeMode: inputs[0].runtimeMode,
                          },
                        }),
                  }),
            onFailure: (error) =>
              NewThreadMessage.FailedLaunchThread({
                message: ComposerApi.composerErrorText(error),
                ...(error._tag === "ComposerRequestError" && wasLaunchThreadIdTaken(error.cause)
                  ? { threadIdTaken: true }
                  : {}),
              }),
          }),
        );
    }),
  );
}

/** apps/web's linkCheckoutPullRequest: a failed link leaves the thread as it is. */
export class LinkCheckoutPullRequest extends Command.Service<LinkCheckoutPullRequest>()(
  "t3/NewThreadLinkCheckoutPullRequest",
  {
    args: { environmentId: EnvironmentId, threadId: ThreadId, url: Schema.String },
    success: Component.Noop,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(SourceControlApi.SourceControlApi, (api) => ({ environmentId, threadId, url }) => {
      const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
      return link === undefined
        ? Effect.succeed(Component.noop)
        : api
            .linkPullRequestToThread({
              environmentId,
              threadId,
              host: link.host,
              repository: link.repository,
              number: link.number,
              url,
            })
            .pipe(
              Effect.match({ onSuccess: () => Component.noop, onFailure: () => Component.noop }),
            );
    }),
  );
}

/**
 * apps/web's composerHasAttachments for "Auto balance": the draft's saved composer, which the
 * composer writes once typing pauses. Files still uploading count too.
 */
export class ReadDraftAttachments extends Command.Service<ReadDraftAttachments>()(
  "t3/NewThreadReadDraftAttachments",
  { args: { draftKey: Schema.String }, success: NewThreadMessage },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ draftKey }) =>
      Effect.sync(() => {
        const draft = ComposerApi.readStoredDraft(draftKey);
        return NewThreadMessage.ReadAutoEnvironmentAttachments({
          attached:
            draft !== null && (draft.attachments.length > 0 || (draft.files ?? []).length > 0),
        });
      }),
    ),
  );
}

/** apps/web keeps the draft until a send starts; here the composer cleared it, so it goes back. */
class KeepHeldDraft extends Command.Service<KeepHeldDraft>()("t3/NewThreadKeepHeldDraft", {
  args: {
    key: Schema.String,
    text: Schema.String,
    attachments: Schema.Array(UploadedAttachment),
    threadMentions: Schema.Array(ThreadMention),
    attempt: Router.Attempt,
  },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return ({ key, text, attachments, threadMentions, attempt }) =>
        api
          .saveDraft(key, { text, attachments: [...attachments], previews: {}, imageBytes: {} })
          .pipe(
            Effect.tap(() =>
              Effect.sync(() =>
                writeDraftContext(key, {
                  annotations: [],
                  threadMentions: [...threadMentions],
                  replyTo: null,
                }),
              ),
            ),
            Effect.as(NewThreadMessage.KeptHeldDraft({ attempt })),
          );
    }),
  );
}

/** Writes the session, then hands its fresh id back so the view can open `/draft/<id>`. */
class MintDraft extends Command.Service<MintDraft>()("t3/NewThreadMintDraft", {
  args: { session: DraftSession },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ session }) =>
      Effect.sync(() => {
        const draftId = DraftId.make(SecureRandom.uuidV4Unsafe());
        const threadId = ThreadId.make(SecureRandom.uuidV4Unsafe());
        draftSessionStore(draftId).write({ ...session, threadId });
        return NewThreadMessage.MintedDraft({ draftId });
      }),
    ),
  );
}

/** A thread id for a draft session that has none: one saved before ids, or left by its launch. */
export class MintDraftThread extends Command.Service<MintDraftThread>()(
  "t3/NewThreadMintDraftThread",
  {
    args: {},
    success: NewThreadMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() =>
      Effect.sync(() =>
        NewThreadMessage.MintedDraftThread({
          threadId: ThreadId.make(SecureRandom.uuidV4Unsafe()),
        }),
      ),
    ),
  );
}

export class EnsureScratch extends Command.Service<EnsureScratch>()("t3/NewThreadEnsureScratch", {
  args: {},
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* ComposerApi.ComposerApi;
      return () =>
        api.ensureScratchProject.pipe(
          Effect.match({
            onSuccess: (projectId) => NewThreadMessage.SucceededEnsureScratch({ projectId }),
            onFailure: (error) =>
              NewThreadMessage.FailedLaunchThread({
                message: ComposerApi.composerErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** Creates the ref in the project's checkout and switches to it, as apps/web's "Create new ref". */
/** The checkout's refs from `cursor` on, for the branch list's next page. */
export class LoadMoreDraftRefs extends Command.Service<LoadMoreDraftRefs>()(
  "t3/NewThreadLoadMoreRefs",
  {
    args: { cwd: Schema.String, cursor: Schema.Number, query: Schema.String },
    success: Schema.NullOr(ComposerApi.DraftRefPage),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      ComposerApi.ComposerApi,
      (api) =>
        ({
          cwd,
          cursor,
          query,
        }: {
          readonly cwd: string;
          readonly cursor: number;
          readonly query: string;
        }) =>
          api.listDraftRefPage(cwd, cursor, query),
    ),
  );
}

/** apps/web's createWorktreeAhead; a failure only means the send creates the worktree itself. */
class CreateWorktreeAhead extends Command.Service<CreateWorktreeAhead>()(
  "t3/NewThreadCreateWorktreeAhead",
  {
    args: { key: Schema.String, input: VcsCreateWorktreeInput },
    success: NewThreadMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ key, input }) =>
        server
          .createVcsWorktreeAhead(input)
          .pipe(Effect.ignore, Effect.as(NewThreadMessage.SettledWorktreeAhead({ key })));
    }),
  );
}

class CreateRef extends Command.Service<CreateRef>()("t3/NewThreadCreateRef", {
  args: { cwd: Schema.String, name: Schema.String },
  success: NewThreadMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const server = yield* T3Server.T3Server;
      return ({ cwd, name }) =>
        server.createVcsRef({ cwd, refName: name }).pipe(
          Effect.match({
            onSuccess: () => NewThreadMessage.SucceededCreateRef({ cwd, name }),
            onFailure: (error) =>
              NewThreadMessage.FailedCreateRef({ message: T3Server.t3ServerErrorText(error) }),
          }),
        );
    }),
  );
}

/**
 * apps/web's ensureWorktreeLayoutApproved, up to the question: a project may set up worktrees with
 * its own commands, which run only once a person approved their text. The server refuses
 * unapproved commands either way, so a read that fails here lets the send go on to that answer.
 */
export class CheckWorktreeLayout extends Command.Service<CheckWorktreeLayout>()(
  "t3/NewThreadCheckWorktreeLayout",
  {
    args: { project: ScopedProjectRef, policyDenies: Schema.Boolean },
    success: NewThreadMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const data = yield* SettingsDataApi.SettingsDataApi;
      return ({ project, policyDenies }) =>
        Effect.gen(function* () {
          const grants = yield* environments
            .sessionGrants(project.environmentId)
            .pipe(Effect.option);
          const scopes: ReadonlyArray<string> = Option.match(grants, {
            onNone: () => [],
            onSome: (granted) => granted.scopes,
          });
          if (!scopes.includes(AuthFilesystemReadScope)) {
            return NewThreadMessage.ClearedWorktreeLayout();
          }
          const read = yield* data.layoutCommands(project).pipe(Effect.option);
          const commands = Option.match(read, {
            onNone: () => [],
            onSome: (all) => all.filter((command) => !command.approved),
          });
          // An approval would change nothing; the server's refusal names the policy.
          if (commands.length === 0 || policyDenies)
            return NewThreadMessage.ClearedWorktreeLayout();
          if (!scopes.includes(AuthTerminalOperateScope)) {
            return NewThreadMessage.BlockedWorktreeLayout({
              message: msg(
                "This project sets up worktrees with its own command, which nobody has approved as it is written now. This connection cannot approve it: approve it from a client that can use the terminal.",
              ),
            });
          }
          return NewThreadMessage.FoundUnapprovedWorktreeLayout({ commands });
        });
    }),
  );
}

/** Approves the commands as the dialog showed them, so a file that changed since is not approved unseen. */
export class ApproveWorktreeLayout extends Command.Service<ApproveWorktreeLayout>()(
  "t3/NewThreadApproveWorktreeLayout",
  {
    args: { project: ScopedProjectRef, commands: Schema.Array(WorktreeLayoutCommand) },
    success: NewThreadMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const data = yield* SettingsDataApi.SettingsDataApi;
      return ({ project, commands }) =>
        Effect.forEach(commands, ({ kind, command }) =>
          data.approveLayoutCommand({ project, kind, command }),
        ).pipe(
          Effect.match({
            onSuccess: () => NewThreadMessage.SucceededApproveWorktreeLayout(),
            onFailure: (error) =>
              NewThreadMessage.FailedApproveWorktreeLayout({
                message: SettingsDataApi.dataErrorText(error),
              }),
          }),
        );
    }),
  );
}

/** Pins or unpins every project of a picker row, on each one's own machine. */
class PinProjectGroup extends Command.Service<PinProjectGroup>()("t3/NewThreadPinProject", {
  args: { operation: SidebarOperation },
  success: Schema.Union([NewThreadMessage, Component.Noop]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const run = yield* makeOperationRunner;
      return ({ operation }) =>
        run(operation).pipe(
          Effect.match({
            onSuccess: () => Component.noop,
            onFailure: (error) =>
              NewThreadMessage.FailedPinProject({ message: operationErrorText(error) }),
          }),
        );
    }),
  );
}

/** The project picker's trigger; "or start without a project" moves focus to it. */
const ProjectTriggerRef = Html.ref("NewThreadProjectTrigger", "button");
/** The project picker's Add project row, which the highlight reaches after the projects. */
const ADD_PROJECT_ROW = "add-project";
const projectRowId = (key: string) => `new-thread-project-${encodeURIComponent(key)}`;

export class RememberWorktreeChoice extends Command.Service<RememberWorktreeChoice>()(
  "t3/NewThreadRememberWorktreeChoice",
  {
    args: {
      key: Schema.String,
      repositories: Schema.optional(Schema.Array(Schema.String)),
      baseBranch: Schema.optional(Schema.String),
    },
    success: Component.Noop,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ key, repositories, baseBranch }) =>
      worktreeChoicesStore.get.pipe(
        Effect.flatMap((current) =>
          worktreeChoicesStore.set(
            rememberChoice(Option.getOrUndefined(current), key, {
              ...(repositories === undefined ? {} : { repositories }),
              ...(baseBranch === undefined ? {} : { baseBranch }),
            }),
          ),
        ),
        Effect.as(Component.noop),
      ),
    ),
  );
}

export class RefreshWorktreeRepositories extends Command.Service<RefreshWorktreeRepositories>()(
  "t3/NewThreadRefreshWorktreeRepositories",
  { args: LiveWorktreeRepositories.args, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed((args) =>
      LiveWorktreeRepositories.invalidate(args).pipe(Effect.as(Component.noop)),
    ),
  );
}

/** A machine load balancing may pick: the draft project's copy there, and its Settings weight. */
const MachineCandidate = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
  weight: Schema.Number,
});

/**
 * apps/web's useLoadBalancedEnvironment over its candidate filter: each machine whose copy of the
 * project runs the draft's provider reports its resources, and the best one is picked.
 */
export class CheckMachines extends Command.Service<CheckMachines>()("t3/NewThreadCheckMachines", {
  args: {
    candidates: Schema.Array(MachineCandidate),
    instanceId: ProviderInstanceId,
    /** Null when the draft's machine went offline with its config: the instance id alone. */
    driver: Schema.NullOr(Schema.String),
    /** apps/web's refresh before sending, rather than the draft's first pick. */
    forSend: Schema.Boolean,
  },
  success: NewThreadMessage,
  // A newer check supersedes one still waiting on a slow machine.
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const route = yield* environmentRouter<ServerConfigService.ServerConfig | T3Rpc.T3Rpc>();
      const check = (
        candidate: typeof MachineCandidate.Type,
        instanceId: ProviderInstanceId,
        driver: string | null,
      ) =>
        route
          .effect(
            candidate.environmentId,
            Effect.gen(function* () {
              const config = yield* Effect.flatMap(ServerConfigService.ServerConfig, (service) =>
                Stream.runHead(service.config),
              );
              const runsProvider = Option.match(config, {
                onNone: () => false,
                onSome: (value) =>
                  value.providers.some(
                    (provider) =>
                      provider.instanceId === instanceId &&
                      (driver === null || provider.driver === driver) &&
                      resolveReportedProviderEnabled(
                        value.settings,
                        candidate.projectId,
                        provider,
                      ) &&
                      provider.installed &&
                      provider.status !== "error" &&
                      provider.auth.status !== "unauthenticated" &&
                      provider.availability !== "unavailable",
                  ),
              });
              // apps/web: a machine that is often offline is picked only when no other can take it.
              const alwaysOn = Option.getOrUndefined(config)?.environment.alwaysOn;
              if (!runsProvider) return { resources: null, alwaysOn };
              const client = yield* Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client);
              const resources = yield* client[WS_METHODS.serverGetHostResources]({});
              return { resources, alwaysOn };
            }),
          )
          .pipe(
            Effect.timeout("5 seconds"),
            Effect.zipWith(Clock.currentTimeMillis, ({ resources, alwaysOn }, receivedAt) => ({
              resources,
              receivedAt,
              failed: false,
              alwaysOn,
            })),
            Effect.orElseSucceed(() => ({ resources: null, receivedAt: 0, failed: true })),
          );
      return ({ candidates, instanceId, driver, forSend }) =>
        Effect.gen(function* () {
          const reports = yield* Effect.forEach(
            candidates,
            (candidate) =>
              Effect.map(check(candidate, instanceId, driver), (report) => ({
                ...report,
                environmentId: candidate.environmentId,
                weight: candidate.weight,
              })),
            { concurrency: "unbounded" },
          );
          const chosen = chooseLoadBalancedEnvironment(reports, yield* Clock.currentTimeMillis);
          const environmentId =
            candidates.find((candidate) => candidate.environmentId === chosen)?.environmentId ??
            null;
          return NewThreadMessage.CheckedMachines({
            environmentId,
            failed: environmentId === null && reports.some((report) => report.failed),
            forSend,
          });
        });
    }),
  );
}

// The draft's panels load as their own chunks, as the thread view's do.
const TerminalDrawer = Component.lazy("TerminalDrawer", () =>
  import("./TerminalDrawer.ts").then((module) => module.TerminalDrawer),
);
const PullRequestThreadDialog = Component.lazy("PullRequestThreadDialog", () =>
  import("./newThread/PullRequestThreadDialog.ts").then((module) => module.PullRequestThreadDialog),
);
const DiffView = Component.lazy("DiffView", () =>
  import("./DiffView.ts").then((module) => module.DiffView),
);

const projectsIn = (props: NewThreadProps, environmentId: EnvironmentId) =>
  props.projects.filter((p) => p.environmentId === environmentId);

interface EnvironmentResults {
  readonly config: AsyncResult.AsyncResult<ServerConfigValue, unknown>;
  readonly repositories?: AsyncResult.AsyncResult<WorktreeRepositories, never> | undefined;
  readonly catalog: AsyncResult.AsyncResult<ComposerCatalog, unknown>;
  /** The project checkout's git status. */
  readonly status?: AsyncResult.AsyncResult<VcsStatusResult, unknown> | undefined;
  /** The project's t3.json, read only while it may decide the workspace default. */
  readonly projectFile?: AsyncResult.AsyncResult<T3ProjectFile | null, unknown> | undefined;
  readonly clientSettings?:
    | AsyncResult.AsyncResult<
        {
          readonly loadBalancingEnabled: boolean;
          readonly loadBalancingWeights: Readonly<Record<string, number>>;
        },
        unknown
      >
    | undefined;
}

/** What the draft reads from the selected environment's config and catalog. */
interface EnvironmentFacts {
  /** null until the config arrives. */
  readonly config: ServerConfigValue | null;
  readonly catalog: ComposerCatalog | null;
  /** The environment's scratch folder; null when it offers none or its config hasn't arrived. */
  readonly scratchRoot: string | null;
  readonly multipleModelsSupported: boolean;
}

const environmentFactsOf = (queries: EnvironmentResults): EnvironmentFacts => {
  const config = Option.getOrNull(AsyncResult.value(queries.config));
  const catalog = Option.getOrNull(AsyncResult.value(queries.catalog));
  return {
    config,
    catalog,
    scratchRoot: config?.scratchWorkspaceRoot ?? null,
    multipleModelsSupported: catalog?.multipleModelsSupported ?? false,
  };
};

/** Where a draft opens for `project` when the user did not pick its machine. */
const withUsableProvider = (props: NewThreadProps, project: ScopedProjectRef) =>
  props.providerFallbacks?.find(
    ({ from }) =>
      from.environmentId === project.environmentId && from.projectId === project.projectId,
  )?.to ?? project;

/**
 * The draft's project. A draft opened without one starts in the first project, as apps/web's
 * new-thread shortcut does; a project that isn't listed (removed, or not yet arrived) leaves the
 * draft asking for one.
 */
const projectOf = (model: NewThreadModel, props: NewThreadProps, facts: EnvironmentFacts) => {
  const picked = props.projects.find(
    (p) => p.environmentId === model.selectedEnvironmentId && p.id === model.selectedProjectId,
  );
  if (picked !== undefined) return picked;
  // Waiting for the scratch project: no other project stands in for it.
  if (model.scratch || model.selectedProjectId !== null) return undefined;
  const candidates = projectsIn(props, model.selectedEnvironmentId);
  const lastUsed =
    lastUsedProjectOf(candidates) ?? firstInProjectOrder(candidates, readUiState().projectOrder);
  if (lastUsed !== undefined) return lastUsed;
  return pickableProjects(projectsIn(props, model.selectedEnvironmentId), {
    scratchRootFor: () => facts.scratchRoot,
    preferred: null,
  })[0]?.target;
};

/** The repositories read for the draft's project, if it has one. */
const repositoriesArgsOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
) => {
  const project = projectOf(model, props, environmentFactsOf(queries));
  return project === undefined
    ? undefined
    : {
        environmentId: model.selectedEnvironmentId,
        projectId: project.id,
        workspaceRoot: project.workspaceRoot,
      };
};

/** Extra models apply only where the environment can start several in worktrees. */
const extraModelsOf = (model: NewThreadModel, facts: EnvironmentFacts) =>
  facts.multipleModelsSupported ? model.extraModels : [];

const isScratch = (project: ProjectItem, scratchRoot: string | null) =>
  isScratchProject(project, scratchRoot);

/** A project as the shared grouping reads it, keeping the item it came from. */
const groupable = (project: ProjectItem) => ({
  item: project,
  environmentId: project.environmentId,
  id: project.id,
  workspaceRoot: project.workspaceRoot,
  repositoryIdentity: project.repositoryIdentity ?? null,
  archivedAt: project.archived === true ? "archived" : null,
});

const logicalKeyOf = (project: ProjectItem) =>
  deriveLogicalProjectKeyFromSettings(
    {
      environmentId: project.environmentId,
      id: project.id,
      workspaceRoot: project.workspaceRoot,
      repositoryIdentity: project.repositoryIdentity ?? null,
    },
    DEFAULT_PROJECT_GROUPING,
  );

interface PickableProject {
  /** The repository group's key. */
  readonly key: string;
  /** The project a pick opens: the draft's own, else the group's on the draft's machine. */
  readonly target: ProjectItem;
  /** The repository group's name, as apps/web's picker labels it. */
  readonly label: string;
  /** Projects folded under this row, on every machine, the target included. */
  readonly members: ReadonlyArray<ProjectItem>;
  readonly pinned: boolean;
}

/**
 * apps/web's project picker rows (pickableProjectGroups, buildSidebarProjectPickerEntries): open
 * projects of every machine, one row per repository group, the draft's own first, then pinned,
 * without scratch projects, which "start without a project" opens.
 */
function pickableProjects(
  projects: ReadonlyArray<ProjectItem>,
  options: {
    /** A machine's scratch folder, when known. */
    readonly scratchRootFor: (environmentId: EnvironmentId) => string | null;
    readonly preferred: ProjectItem | null;
  },
): ReadonlyArray<PickableProject> {
  const groups = new Map<string, Array<ProjectItem>>();
  for (const project of projects) {
    if (project.archived === true) continue;
    if (isScratch(project, options.scratchRootFor(project.environmentId))) continue;
    const key = logicalKeyOf(project);
    const members = groups.get(key);
    if (members === undefined) groups.set(key, [project]);
    else members.push(project);
  }
  const preferred = options.preferred;
  const groupable = (members: ReadonlyArray<ProjectItem>) =>
    members.map((member) => ({ ...member, repositoryIdentity: member.repositoryIdentity ?? null }));
  const rows = Array.from(groups).flatMap(([groupKey, members]): ReadonlyArray<PickableProject> => {
    const all = groupable(members);
    const representative = selectGroupDefaultProject(all) ?? all[0];
    if (representative === undefined) return [];
    const local =
      preferred === null
        ? undefined
        : (all.find(
            (member) =>
              member.environmentId === preferred.environmentId && member.id === preferred.id,
          ) ??
          selectGroupDefaultProject(
            all.filter((member) => member.environmentId === preferred.environmentId),
          ));
    const targetId = local ?? representative;
    const target =
      members.find(
        (member) => member.environmentId === targetId.environmentId && member.id === targetId.id,
      ) ?? members[0];
    if (target === undefined) return [];
    return [
      {
        key: groupKey,
        target,
        label:
          members.length === 1
            ? representative.title
            : deriveProjectGroupLabel({ groupKey, representative, members: all }),
        members,
        pinned: members.some((member) => member.pinned === true),
      },
    ];
  });
  const isPreferred = (row: PickableProject) =>
    preferred !== null &&
    row.members.some(
      (member) => member.environmentId === preferred.environmentId && member.id === preferred.id,
    );
  const lead = rows.find(isPreferred);
  const rest = rows.filter((row) => row !== lead);
  return [
    ...(lead === undefined ? [] : [lead]),
    ...rest.filter((row) => row.pinned),
    ...rest.filter((row) => !row.pinned),
  ];
}

/** apps/web's useLogicalProjectEnvironments: a draft's machine choices. */
interface EnvironmentOption {
  readonly environmentId: EnvironmentId;
  /** The draft project's copy on this machine. */
  readonly projectId: ProjectId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly machine: EnvironmentMachineKind;
  readonly pinned: boolean;
}

/** The machines this project is on, primary first; a scratch draft stays on its own machine. */
const projectEnvironments = (
  props: NewThreadProps,
  project: ProjectItem | undefined,
  scratchDraft: boolean,
): ReadonlyArray<EnvironmentOption> => {
  if (project === undefined) return [];
  const environments = labelledEnvironments(props.environments ?? []);
  // apps/web: an unsent chat moving machine keeps its folder of the repository there.
  const members = scratchDraft
    ? [groupable(project)]
    : selectGroupProjectPerEnvironment(
        groupable(project),
        props.projects.map(groupable),
        DEFAULT_PROJECT_GROUPING,
        { sameFolder: true },
      );
  const options = environments.flatMap((env): ReadonlyArray<EnvironmentOption> => {
    const member = members.find((entry) => entry.environmentId === env.environmentId)?.item;
    return member === undefined
      ? []
      : [
          {
            environmentId: env.environmentId,
            projectId: member.id,
            label: env.label,
            isPrimary: isPrimaryEnvironment(props, env.environmentId),
            machine: env.machine ?? "server",
            pinned: env.pinned === true,
          },
        ];
  });
  // apps/web's useLogicalProjectEnvironments: pinned first, then the primary, then by name.
  return [...options].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      Number(b.isPrimary) - Number(a.isPrimary) ||
      a.label.localeCompare(b.label) ||
      a.environmentId.localeCompare(b.environmentId),
  );
};

/** apps/web's keepOrder: `options` in `order`, any it does not name after, in their own order. */
const keepOrderWhileOpen = <T extends { readonly environmentId: string }>(
  options: ReadonlyArray<T>,
  order: ReadonlyArray<string> | null,
): ReadonlyArray<T> => {
  if (order === null || order.length === 0) return options;
  const rank = new Map(order.map((id, index) => [id, index]));
  return options
    .map((option, index) => ({
      option,
      rank: rank.get(option.environmentId) ?? order.length + index,
    }))
    .toSorted((a, b) => a.rank - b.rank)
    .map(({ option }) => option);
};

const isScratchDraft = (
  model: NewThreadModel,
  project: ProjectItem | undefined,
  facts: EnvironmentFacts,
) => model.scratch || (project !== undefined && isScratch(project, facts.scratchRoot));

const draftEnvironmentsOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
) => {
  const project = projectOf(model, props, facts);
  return projectEnvironments(props, project, isScratchDraft(model, project, facts));
};

/** The project offers Current checkout and New worktree: apps/web's offersWorkspaceModes. */
const offersWorkspaceModes = (
  model: NewThreadModel,
  project: ProjectItem | undefined,
  queries: EnvironmentResults,
  tracksGitRepositories: boolean,
) =>
  project !== undefined &&
  !isScratchDraft(model, project, environmentFactsOf(queries)) &&
  (isRepoOf(queries) || tracksGitRepositories);

/**
 * The draft moves to a project, on its machine; another machine brings that machine's model.
 * The multiple-model selections go along, as apps/web's carryFanoutSelections.
 */
const retarget = (model: NewThreadModel, project: ScopedProjectRef) => ({
  selectedEnvironmentId: project.environmentId,
  selectedProjectId: project.projectId,
  ...(project.environmentId === model.selectedEnvironmentId ? {} : { pickedModel: null }),
  refs: [],
  refsCwd: null,
  refsNextCursor: null,
  refsTotal: null,
  refsFailed: false,
  selectedBranch: null,
  picker: "none" as const,
  projectQuery: "",
  error: null,
  scratch: false,
  previousWorktree: null,
  worktreePath: null,
  worktreeRepositories: null,
  repositoryFilter: "",
  envMode: model.envMode === "previous" ? ("local" as const) : model.envMode,
  checkoutPullRequest: null,
});

const sessionOf = (model: NewThreadModel): DraftSession => ({
  environmentId: model.selectedEnvironmentId,
  ...(model.group == null ? {} : { group: model.group }),
  projectId: model.selectedProjectId,
  scratch: model.scratch,
  pickedModel: model.pickedModel,
  extraModels: model.extraModels,
  interactionMode: model.interactionMode,
  runtimeMode: model.runtimeMode,
  // apps/web keeps "the previous worktree" as that worktree, picked by its path.
  ...(model.envMode === "previous" && model.previousWorktree !== null
    ? {
        envMode: "worktree" as const,
        selectedBranch: model.selectedBranch ?? model.previousWorktree.branch,
        worktreePath: model.worktreePath ?? model.previousWorktree.worktreePath,
      }
    : {
        envMode: model.envMode === "previous" ? ("local" as const) : model.envMode,
        selectedBranch: model.selectedBranch,
        worktreePath: model.worktreePath,
      }),
  startFromOrigin: model.startFromOrigin,
  worktreeRepositories: model.worktreeRepositories,
  environmentSelection: model.environmentSelection,
  loadBalancedEnvironmentId: model.loadBalancedEnvironmentId,
  ...(model.draftThreadId === null ? {} : { threadId: model.draftThreadId }),
  ...(model.checkoutPullRequest === null ? {} : { checkoutPullRequest: model.checkoutPullRequest }),
});

/**
 * The draft's terminal and right-panel key: its thread on its machine, as apps/web keys a draft's
 * by its route thread ref. Null while the draft has no project, where neither is available.
 */
const draftPanelKeyOf = (model: NewThreadModel, project: ProjectItem | undefined): string | null =>
  model.draftThreadId === null || project === undefined
    ? null
    : scopedThreadKey({
        environmentId: model.selectedEnvironmentId,
        threadId: model.draftThreadId,
      });

type PanelStoreReads = {
  readonly rightPanelStore: Readonly<Record<string, unknown>>;
  readonly terminalStore: Readonly<Record<string, unknown>>;
};
const panelStoresOf = (reads: PanelStoreReads) => ({
  rightPanel: reads.rightPanelStore,
  terminal: reads.terminalStore,
});

/** The write that opens, closes or toggles the draft's terminal drawer. */
const terminalWrite = (key: string | null, reads: PanelStoreReads, open?: boolean) =>
  key === null
    ? null
    : TerminalStore.set(
        withTerminalOpen(
          reads.terminalStore,
          key,
          open ?? !terminalOpenIn(panelStoresOf(reads), key),
        ),
      );

/** The write that toggles the draft's right panel. */
const rightPanelWrite = (key: string | null, reads: PanelStoreReads) =>
  key === null
    ? null
    : RightPanelStore.set(
        withRightPanelOpen(
          reads.rightPanelStore,
          key,
          !rightPanelOpenIn(panelStoresOf(reads), key),
        ),
      );

/** Toggles the draft's right panel; opening it asks the panel for focus, as App does a thread's. */
const toggleRightPanel = (
  $: { readonly model: NewThreadModel; readonly reads: PanelStoreReads },
  key: string | null,
) => {
  const write = rightPanelWrite(key, $.reads);
  if (write === null || key === null) return null;
  if (rightPanelOpenIn(panelStoresOf($.reads), key)) return { patch: {}, write };
  const seq = ($.model.panelRequest?.seq ?? 0) + 1;
  return { patch: { panelRequest: { seq, ask: PanelAsk.Focus() } }, write };
};

/** Asks the draft's right panel for `ask`, opening the panel when it is closed. */
const askDraftPanel = (
  $: { readonly model: NewThreadModel; readonly reads: PanelStoreReads },
  key: string | null,
  ask: PanelAsk,
) => {
  if (key === null) return null;
  const seq = ($.model.panelRequest?.seq ?? 0) + 1;
  return {
    patch: { panelRequest: { seq, ask } },
    write: rightPanelOpenIn(panelStoresOf($.reads), key)
      ? null
      : RightPanelStore.set(withRightPanelOpen($.reads.rightPanelStore, key, true)),
  };
};

/** The panel shortcuts a draft handles itself, as App does a thread's. */
const DRAFT_PANEL_SHORTCUTS: ReadonlySet<string> = new Set([
  "terminal.toggle",
  "rightPanel.toggle",
]);

/** Whether `environmentId` is the primary, whose models arrive as `modelOptions`. */
const isPrimaryEnvironment = (props: NewThreadProps, environmentId: EnvironmentId | null) =>
  props.noPrimary !== true && environmentId === props.primaryEnvironmentId;

const modelOptionsOf = (model: NewThreadModel, props: NewThreadProps, facts: EnvironmentFacts) =>
  isPrimaryEnvironment(props, model.selectedEnvironmentId)
    ? props.modelOptions
    : facts.config === null
      ? []
      : extractModelOptions(facts.config);

/**
 * apps/web ChatView's draftModelResolution: the project's default selection (else the first
 * healthy provider's), swapped for Settings' fallback model while its provider is out of usage.
 */
const draftModelResolution = (config: ServerConfigValue, project: ProjectItem, now: number) => {
  const projectId = project.id;
  // The project shell's own selection, which apps/web passes as the legacy project fields.
  const legacy =
    project.defaultProvider && project.defaultModel
      ? {
          defaultModelSelection: {
            instanceId: project.defaultProvider,
            model: project.defaultModel,
          },
        }
      : null;
  const projectSelection = resolveProjectSettings(config.settings, projectId, legacy).settings
    .defaultModelSelection;
  const defaultSelection =
    projectSelection ??
    projectDefaultProviderSelection(config.providers, config.settings, projectId);
  const resolution = resolveNewThreadModelSelection({
    defaultSelection,
    fallbackSelection: config.settings.fallbackModelSelection,
    providers: config.providers,
    settings: config.settings,
    projectId,
    now,
  });
  return { projectSelection, defaultSelection, ...resolution };
};

/** apps/web ChatView's draft model: the project's default selection, then the usage fallback. */
const serverDefaultModel = (
  config: ServerConfigValue,
  project: ProjectItem,
  now: number,
  sticky: ModelChoice | null,
): ModelChoice | null => {
  const { projectSelection, selection } = draftModelResolution(config, project, now);
  // apps/web seedDraftModelSelection: with no project default, the model last picked anywhere
  // (the sticky selection) wins over the provider's default.
  if (projectSelection == null && sticky !== null) return sticky;
  return selection === null ? null : { provider: selection.instanceId, model: selection.model };
};

const choiceKey = (choice: ModelChoice) => modelKey(choice.provider, choice.model);

/** The model a send starts on; `now` is the shared clock's ISO time, for usage-limit fallbacks. */
function resolveModel(
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  now: string,
): ModelChoice | null {
  const project = projectOf(model, props, facts);
  const options = modelOptionsOf(model, props, facts);
  const keys = new Set(options.map(choiceKey));
  const offered = (choice: ModelChoice | null) =>
    choice !== null && keys.has(choiceKey(choice)) ? choice : null;
  const serverChoice =
    facts.config !== null && project !== undefined
      ? serverDefaultModel(facts.config, project, Date.parse(now), offered(model.stickyModel))
      : null;
  const projectChoice =
    project?.defaultProvider && project.defaultModel
      ? { provider: project.defaultProvider, model: project.defaultModel }
      : null;
  const first = options[0];
  const firstChoice = first ? { provider: first.provider, model: first.model } : null;
  const config = facts.config;
  if (config === null || project === undefined) {
    return (
      offered(model.pickedModel) ??
      serverChoice ??
      offered(projectChoice) ??
      firstChoice ??
      projectChoice
    );
  }
  // apps/web's resolveComposerProviderSelection: a provider that is off or unavailable here gives
  // way to a healthy one, its own driver's first.
  const providerOf = (choice: ModelChoice) =>
    config.providers.find((provider) => provider.instanceId === choice.provider);
  const selectable = (choice: ModelChoice | null) => {
    const provider = choice === null ? undefined : providerOf(choice);
    return provider === undefined ||
      (resolveReportedProviderEnabled(config.settings, project.id, provider) &&
        provider.availability !== "unavailable")
      ? choice
      : null;
  };
  const requested =
    offered(model.pickedModel) ??
    serverChoice ??
    offered(projectChoice) ??
    firstChoice ??
    projectChoice;
  const chosen =
    selectable(offered(model.pickedModel)) ??
    selectable(serverChoice) ??
    selectable(offered(projectChoice));
  if (chosen !== null || requested === null) return chosen ?? requested;
  const fallback = projectDefaultProviderSelection(
    config.providers,
    config.settings,
    project.id,
    providerOf(requested)?.driver,
  );
  return fallback === null ? requested : { provider: fallback.instanceId, model: fallback.model };
}

/**
 * apps/web's modelFallbackBannerItem on a draft: it starts on Settings' fallback model because the
 * default's provider is out of usage, and the user hasn't picked a model since.
 */
const modelFallbackOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  now: string,
) => {
  const project = projectOf(model, props, facts);
  if (
    facts.config === null ||
    project === undefined ||
    model.pickedModel !== null ||
    extraModelsOf(model, facts).length > 0
  )
    return null;
  const { fallback, selection, defaultSelection } = draftModelResolution(
    facts.config,
    project,
    Date.parse(now),
  );
  const resolved = resolveModel(model, props, facts, now);
  if (
    fallback === null ||
    selection === null ||
    defaultSelection === null ||
    resolved === null ||
    resolved.provider !== selection.instanceId ||
    resolved.model !== selection.model
  )
    return null;
  return {
    key: `${fallback.provider.instanceId}:${fallback.resetsAt ?? ""}`,
    fallbackModelName:
      facts.config.providers
        .find((provider) => provider.instanceId === selection.instanceId)
        ?.models.find((entry) => entry.slug === selection.model)?.name ?? selection.model,
    defaultProviderName: fallback.provider.displayName ?? fallback.provider.driver,
    defaultModelName:
      fallback.provider.models.find((entry) => entry.slug === defaultSelection.model)?.name ??
      defaultSelection.model,
    resetsAt: fallback.resetsAt,
    defaultProvider: defaultSelection.instanceId,
    defaultModel: defaultSelection.model,
  };
};

/** The draft's fallback-model banner, from the view's query results. */
export const draftModelFallback = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
  now: string,
) => modelFallbackOf(model, props, environmentFactsOf(queries), now);

/** Settings → Connections' load balancing; null until the client settings arrive. */
interface LoadBalancing {
  readonly enabled: boolean;
  readonly weights: Readonly<Record<string, number>>;
}

const loadBalancingOf = (queries: EnvironmentResults): LoadBalancing | null => {
  const settings =
    queries.clientSettings === undefined
      ? null
      : Option.getOrNull(AsyncResult.value(queries.clientSettings));
  return settings === null
    ? null
    : { enabled: settings.loadBalancingEnabled, weights: settings.loadBalancingWeights };
};

/** apps/web's `onAutoEnvironment` gate: the project is on several machines and balancing is on. */
const offersAutoBalance = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  balancing: LoadBalancing | null,
) => {
  const project = projectOf(model, props, facts);
  return (
    balancing?.enabled === true &&
    model.composerHasSavedKeys !== true &&
    model.draftId !== null &&
    !isScratchDraft(model, project, facts) &&
    projectEnvironments(props, project, false).length > 1
  );
};

/**
 * apps/web's automaticEnvironment: load balancing picks the draft's machine until the user picks
 * one, a branch, or an existing worktree.
 */
const automaticEnvironmentOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  balancing: LoadBalancing | null,
) =>
  offersAutoBalance(model, props, facts, balancing) &&
  model.environmentSelection !== "manual" &&
  (model.selectedBranch === null || model.environmentSelection === "auto") &&
  model.worktreePath === null;

/**
 * apps/web's needsLoadBalancing: automatic routing has no machine yet, or the one it picked went
 * offline (it is no longer among the connected environments). Attachments keep a draft on the
 * machine they were uploaded to, so `attached` keeps an offline pick.
 */
const needsLoadBalancingOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  balancing: LoadBalancing | null,
  attached = model.composerHasAttachments === true || model.composerHasSavedKeys === true,
) => {
  const balanced = model.loadBalancedEnvironmentId;
  // Only connected machines are listed, so one left behind may leave the project on one machine
  // that auto balance would no longer offer: the draft still moves off the one that went away.
  if (
    balanced !== null &&
    !attached &&
    model.environmentSelection === "auto" &&
    model.worktreePath === null &&
    balancing?.enabled === true &&
    !(props.environments ?? []).some((env) => env.environmentId === balanced)
  ) {
    return true;
  }
  return balanced === null && automaticEnvironmentOf(model, props, facts, balancing);
};

/**
 * apps/web's autoUpdateEnvironments: while load balancing picks the machine, the composer's update
 * notice covers the project's machines.
 */
export const draftAutoUpdateEnvironments = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
) => {
  const facts = environmentFactsOf(queries);
  return automaticEnvironmentOf(model, props, facts, loadBalancingOf(queries))
    ? {
        autoBalanceUpdateEnvironments: projectEnvironments(
          props,
          projectOf(model, props, facts),
          false,
        ).map((env) => env.environmentId),
      }
    : {};
};

/**
 * apps/web's load-balancing candidates: the project's machines with a non-zero weight, which
 * `CheckMachines` narrows to those that run the draft's provider. Null without a model.
 */
const machineCheckArgs = (
  model: NewThreadModel,
  props: NewThreadProps,
  facts: EnvironmentFacts,
  balancing: LoadBalancing | null,
  now: string,
  forSend: boolean,
) => {
  // A machine that went offline may take its config along: the draft's own pick still names the
  // provider instance to look for on the others, as apps/web's draft selection does.
  const resolved =
    facts.config === null
      ? (model.pickedModel ?? resolveModel(model, props, facts, now))
      : resolveModel(model, props, facts, now);
  const driver =
    facts.config === null
      ? null
      : facts.config.providers.find((provider) => provider.instanceId === resolved?.provider)
          ?.driver;
  if (resolved === null || driver === undefined || balancing === null) return null;
  const candidates = projectEnvironments(props, projectOf(model, props, facts), false)
    .map((env) => ({
      environmentId: env.environmentId,
      projectId: env.projectId,
      weight: balancing.weights[env.environmentId] ?? 50,
    }))
    .filter((candidate) => candidate.weight > 0);
  return { candidates, instanceId: resolved.provider, driver, forSend };
};

/** The draft moves to the machine load balancing picked, keeping its models (they run there). */
const retargetAuto = (model: NewThreadModel, option: EnvironmentOption) => ({
  ...(option.environmentId !== model.selectedEnvironmentId ||
  option.projectId !== model.selectedProjectId
    ? {
        ...retarget(model, option),
        pickedModel: model.pickedModel,
        extraModels: model.extraModels,
      }
    : {}),
  environmentSelection: "auto" as const,
  loadBalancedEnvironmentId: option.environmentId,
  machineCheck: "done" as const,
});

/** apps/web's loadBalancingSendWarning; `unreadableThreads` is its attached-threads case. */
const loadBalancingSendWarning = (m: Messages, pending: boolean, unreadableThreads = false) =>
  pending
    ? {
        title: m(msg("Checking machine resources")),
        description: m(
          msg("Resource checks are still running. You can choose a machine in the composer."),
        ),
      }
    : {
        title: m(msg("Choose a machine to continue")),
        description: unreadableThreads
          ? m(
              msg(
                "No machine can read every attached thread. Choose a machine in the composer or remove the threads.",
              ),
            )
          : m(
              msg(
                "No eligible machine has available resources. Choose a machine in the composer to override.",
              ),
            ),
      };

/** The machines the prompt's attached threads live on; a thread without one is on the draft's. */
const mentionedEnvironments = (model: NewThreadModel, mentions: ReadonlyArray<ThreadMention>) =>
  mentions.map((mention) => mention.environmentId ?? model.selectedEnvironmentId);

/**
 * apps/web's environmentsReadingEveryThread: the candidates whose agent can read every attached
 * thread. A machine holding all of them comes first; only without one does the draft's machine
 * count through the machines it links to.
 */
export const machinesReadingEveryThread = (
  candidates: ReadonlyArray<EnvironmentId>,
  threads: ReadonlyArray<EnvironmentId>,
  draftEnvironmentId: EnvironmentId,
  linked: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<EnvironmentId> => {
  const owners = candidates.filter((id) => threads.every((thread) => thread === id));
  if (owners.length > 0) return owners;
  return candidates.filter(
    (id) =>
      id === draftEnvironmentId &&
      threads.every((thread) => thread === id || linked.includes(thread)),
  );
};

/** The draft project's scoped key, or "" without one. */
const draftProjectKey = (
  model: Pick<NewThreadModel, "selectedEnvironmentId" | "selectedProjectId">,
) =>
  model.selectedProjectId === null
    ? ""
    : scopedProjectKey({
        environmentId: model.selectedEnvironmentId,
        projectId: model.selectedProjectId,
      });

/**
 * apps/web's useAddProjectTargets: connected machines that don't have the project yet and that
 * this session may clone on. A project without a git remote gets none.
 */
const addProjectTargetsOf = (
  props: NewThreadProps,
  project: ProjectItem | undefined,
  options: ReadonlyArray<EnvironmentOption>,
  writable: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<AddProjectTarget> => {
  if (project === undefined || !project.repositoryIdentity?.locator.remoteUrl) return [];
  return labelledEnvironments(props.environments ?? [])
    .filter(
      (env) =>
        env.environmentId !== project.environmentId &&
        !options.some((option) => option.environmentId === env.environmentId) &&
        writable.includes(env.environmentId) &&
        // A machine's kind comes from its server config, which a clone target must have sent.
        env.machine !== undefined,
    )
    .map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      machine: env.machine ?? "server",
      pinned: env.pinned === true,
    }))
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        a.label.localeCompare(b.label) ||
        a.environmentId.localeCompare(b.environmentId),
    );
};

/** The machines that may be clone targets, before the session's permissions are read. */
const cloneCandidatesOf = (
  props: NewThreadProps,
  project: ProjectItem | undefined,
  options: ReadonlyArray<EnvironmentOption>,
) =>
  project === undefined || !project.repositoryIdentity?.locator.remoteUrl
    ? []
    : (props.environments ?? [])
        .map((env) => env.environmentId)
        .filter(
          (environmentId) =>
            environmentId !== project.environmentId &&
            !options.some((option) => option.environmentId === environmentId),
        )
        .sort();

/**
 * apps/web's draftSupportedRuntimeModes: the modes the model's provider offers; with several
 * models, those any of them offers, or all when one names none.
 */
const runtimeModesOf = (
  facts: EnvironmentFacts,
  selections: ReadonlyArray<ModelChoice>,
): ReadonlyArray<RuntimeModeValue> => {
  const modesOf = (choice: ModelChoice) =>
    facts.catalog?.providers.find((provider) => provider.instanceId === choice.provider)
      ?.supportedRuntimeModes ?? [];
  const supported = selections.map(modesOf);
  if (supported.length <= 1) return compatibleRuntimeModes(supported[0]);
  if (supported.some((modes) => modes.length === 0)) return compatibleRuntimeModes(undefined);
  return compatibleRuntimeModes(undefined).filter((mode) =>
    supported.some((modes) => modes.includes(mode)),
  );
};

/** The picked permissions, else the project's default (apps/web ChatView's defaultRuntimeMode). */
const runtimeModeOf = (
  model: NewThreadModel,
  facts: EnvironmentFacts,
  project: ProjectItem | undefined,
): RuntimeModeValue =>
  model.runtimeMode ??
  (facts.config === null
    ? "full-access"
    : resolveProjectSettings(facts.config.settings, project?.id ?? null).settings
        .defaultRuntimeMode);

const checkoutStatusOf = (queries: EnvironmentResults) =>
  queries.status === undefined ? null : Option.getOrNull(AsyncResult.value(queries.status));

/** The checkout's status has answered, or failed to. */
const checkoutStatusSettled = (queries: EnvironmentResults) =>
  queries.status !== undefined && !AsyncResult.isInitial(queries.status);

/** apps/web's currentGitBranch, from the checkout's git status. */
const currentRef = (queries: EnvironmentResults) => checkoutStatusOf(queries)?.refName ?? null;

/** apps/web's needsDefaultWorktreeBaseBranch: a New worktree in a repository with no base picked. */
const needsDefaultWorktreeBase = (
  model: WorkspaceModel,
  project: ProjectItem | undefined,
  facts: EnvironmentFacts,
  queries: EnvironmentResults,
) =>
  (model.envMode === "worktree" || extraModelsOf(model, facts).length > 0) &&
  model.worktreePath === null &&
  model.selectedBranch === null &&
  isRepoOf(queries) &&
  !isScratchDraft(model, project, facts);

/** The project checkout's refs are listed (null until then). */
/** apps/web's branch search, sent to the server: a ref name cannot hold whitespace. */
const refsQueryOf = (model: NewThreadModel) =>
  model.picker === "branch" ? sanitizeNewRefName(model.branchQuery.trim()) : "";

const listedRefsOf = (model: NewThreadModel, project: ProjectItem | undefined) =>
  project !== undefined && model.refsCwd === project.workspaceRoot ? model.refs : null;

/** apps/web's retry of a failed ref page: from 1 s, doubling, at most 30 s apart. */
const nextRefsRetry = (delay: Duration.Duration | null) =>
  delay === null
    ? Duration.seconds(1)
    : Duration.min(Duration.times(delay, 2), Duration.seconds(30));

/**
 * The checkout's first page of refs. A failed read says so and asks again, as apps/web's shared
 * ref list does while it is shown.
 */
const refsStream = (
  cwd: string,
  query: string,
  retryIn: Duration.Duration | null,
): Stream.Stream<NewThreadMessage, never, ComposerApi.ComposerApi | T3Server.T3Server> =>
  Stream.unwrap(
    Effect.gen(function* () {
      if (retryIn !== null) yield* Effect.sleep(retryIn);
      const page = yield* Effect.flatMap(ComposerApi.ComposerApi, (api) =>
        api.listDraftRefPage(cwd, 0, query),
      );
      if (page === null) {
        return Stream.concat(
          Stream.succeed(NewThreadMessage.FailedRefs({ cwd, query })),
          refsStream(cwd, query, nextRefsRetry(retryIn)),
        );
      }
      // A search finds its refs on the server, as apps/web's; an empty result is no match.
      if (page.refs.length > 0 || query !== "")
        return Stream.succeed(
          NewThreadMessage.LoadedRefs({
            cwd,
            query,
            refs: [...page.refs],
            nextCursor: page.nextCursor,
            totalCount: page.totalCount,
          }),
        );
      // Not a repository, or a host whose ComposerApi lists none (play tests): plain refs.
      const plain = yield* Effect.flatMap(Effect.service(T3Server.T3Server), (server) =>
        server.listVcsRefs(cwd),
      ).pipe(Effect.orElseSucceed(() => []));
      return Stream.succeed(
        NewThreadMessage.LoadedRefs({
          cwd,
          query,
          refs: plain.map((ref) => ({ ...ref, isDefault: false, worktreePath: null })),
          nextCursor: null,
          totalCount: null,
        }),
      );
    }),
  );

/** The base a New worktree with no pick starts from, once the refs are listed. */
const defaultWorktreeBaseOf = (model: NewThreadModel, project: ProjectItem | undefined) => {
  const refs = listedRefsOf(model, project);
  return refs === null ? null : resolveDefaultWorktreeBaseBranch(refs);
};

const NEW_WORKTREE = msg("New worktree");
const CURRENT_CHECKOUT = msg("Current checkout");
const CURRENT_WORKTREE = msg("Current worktree");

/** apps/web's resolveCompatibleRuntimeMode: a mode the provider lacks shows as its first one. */
const compatibleRuntimeMode = (
  mode: RuntimeModeValue,
  modes: ReadonlyArray<RuntimeModeValue>,
): RuntimeModeValue => (modes.includes(mode) ? mode : (modes[0] ?? mode));

/** apps/web's isGitRepo: the folder counts as a repository until its git status says otherwise. */
const isRepoOf = (queries: EnvironmentResults) => checkoutStatusOf(queries)?.isRepo ?? true;

const NO_REPOSITORIES: WorktreeRepositories = { choices: [], tracksGitRepositories: false };

const repositoriesOf = (
  result: AsyncResult.AsyncResult<WorktreeRepositories, never> | undefined,
): WorktreeRepositories =>
  result === undefined
    ? NO_REPOSITORIES
    : Option.getOrElse(AsyncResult.value(result), () => NO_REPOSITORIES);

/** The project's remembered choice, once it is read for this very project. */
const rememberedFor = (model: NewThreadModel, project: ProjectItem | undefined) =>
  project !== undefined && model.remembered?.key === worktreeChoiceKey(project)
    ? model.remembered.choice
    : { baseBranch: "" };

/** apps/web's worktreeRepositories: the draft's choice, else the project's last one. */
const repositorySelection = (
  model: NewThreadModel,
  project: ProjectItem | undefined,
  repositories: WorktreeRepositories,
  m?: Messages,
) =>
  resolveWorktreeRepositorySelection(
    {
      choices: repositories.choices,
      chosen: model.worktreeRepositories ?? rememberedFor(model, project).repositories,
    },
    m,
  );

/** apps/web's resolveNewDraftStartFromOrigin: Settings → Worktrees, as the project overrides it. */
const startsFromOriginByDefault = (facts: EnvironmentFacts, project: ProjectItem | undefined) =>
  facts.config === null
    ? false
    : resolveProjectSettings(facts.config.settings, project?.id ?? null).settings
        .newWorktreesStartFromOrigin;

/** The t3.json read the workspace default needs: settings leave the project's mode to the file. */
const projectFileArgsOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
) => {
  const facts = environmentFactsOf(queries);
  const project = projectOf(model, props, facts);
  return model.envMode !== null ||
    project === undefined ||
    facts.config === null ||
    resolveProjectSettings(facts.config.settings, project.id).settings.defaultThreadEnvMode !== null
    ? undefined
    : { environmentId: project.environmentId, cwd: project.workspaceRoot };
};

/**
 * apps/web's new-thread workspace default (resolveNewThreadEnvMode and
 * resolveNewDraftStartFromOrigin). It is followed until the user picks a workspace, so a
 * changed default moves an open draft. `settled` is false while the t3.json that decides it loads.
 */
const workspaceDefaultOf = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
) => {
  const facts = environmentFactsOf(queries);
  const project = projectOf(model, props, facts);
  if (facts.config === null)
    return { envMode: "local" as const, startFromOrigin: false, settled: true };
  const read =
    projectFileArgsOf(model, props, queries) === undefined ? undefined : queries.projectFile;
  const pending = read === undefined ? false : AsyncResult.isInitial(read) || read.waiting;
  const projectFile = read === undefined ? null : Option.getOrNull(AsyncResult.value(read));
  const projectSettings = resolveProjectSettings(
    facts.config.settings,
    project?.id ?? null,
    null,
    projectFile,
  );
  const envMode = resolveNewThreadEnvMode({
    projectId: project?.id ?? null,
    projectSettings,
    workspaceRoot: project?.workspaceRoot ?? null,
    newProjectsRoot: facts.config.newProjectsRoot,
    projectHasThreads:
      project !== undefined &&
      (props.threadedProjects?.includes(projectKey(projectRefOf(project))) ?? false),
  });
  return {
    envMode,
    startFromOrigin: envMode === "worktree" && projectSettings.settings.newWorktreesStartFromOrigin,
    settled: !pending,
  };
};

/** The draft with its workspace decided: the user's pick, else the workspace default. */
interface WorkspaceModel extends Omit<NewThreadModel, "envMode"> {
  readonly envMode: EnvMode;
}

const withWorkspaceDefault = (
  model: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
): WorkspaceModel => {
  if (model.envMode !== null) return { ...model, envMode: model.envMode };
  const workspace = workspaceDefaultOf(model, props, queries);
  return { ...model, envMode: workspace.envMode, startFromOrigin: workspace.startFromOrigin };
};

/** Hands a prompt and its attachments back to the composer, whose send took them. */
const promptHandedBack = (
  model: NewThreadModel,
  text: string,
  attachments: ReadonlyArray<UploadedAttachment>,
) => {
  if (text.length === 0 && attachments.length === 0) return {};
  const seq = model.requestSeq + 1;
  return {
    requestSeq: seq,
    composerRequest: {
      seq,
      ask: ComposerAsk.Insert({
        text,
        ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
      }),
    },
  };
};

/** The New worktree base to look up by name: picked or current, and not among the listed refs. */
const selectedRefLookupOf = (
  model: WorkspaceModel,
  project: ProjectItem | undefined,
  queries: EnvironmentResults,
) => {
  const startsNewWorktree =
    (model.envMode === "worktree" ||
      extraModelsOf(model, environmentFactsOf(queries)).length > 0) &&
    model.worktreePath === null;
  const name = needsDefaultWorktreeBase(model, project, environmentFactsOf(queries), queries)
    ? defaultWorktreeBaseOf(model, project)
    : (model.selectedBranch ?? currentRef(queries));
  if (project === undefined || !startsNewWorktree || !model.startFromOrigin || name === null) {
    return null;
  }
  const listed =
    model.refsCwd === project.workspaceRoot && model.refs.some((ref) => ref.name === name);
  return listed ? null : { cwd: project.workspaceRoot, name };
};

/** Hands a held worktree send's prompt back to the composer. */
const restoredPrompt = (model: NewThreadModel) =>
  promptHandedBack(
    model,
    model.pendingLaunch?.text ?? "",
    model.pendingLaunch?.inputs[0]?.attachments ?? [],
  );

/** What a send does: the error it stops on, or the threads it starts (after a layout check). */
const launchStep = (
  draft: NewThreadModel,
  props: NewThreadProps,
  queries: EnvironmentResults,
  now: string,
  submission: Submission,
  /** The UI's language, for the title seed. */
  locale?: string,
) => {
  const { text, attachments, modelOptions, extraModelOptions, threadMentions, background } =
    submission;
  // apps/web's readPendingWorkspaceDefault: a send waits for the t3.json that decides the workspace.
  if (draft.envMode === null && !workspaceDefaultOf(draft, props, queries).settled) {
    return { patch: { heldSend: { submission, moving: true }, error: null }, commands: [] };
  }
  const model = withWorkspaceDefault(draft, props, queries);
  const facts = environmentFactsOf(queries);
  const project = projectOf(model, props, facts);
  if (!project)
    return { patch: { error: msg("Choose a project above to start a thread") }, commands: [] };
  const primary = resolveModel(model, props, facts, now);
  if (!primary) return { patch: { error: msg("No model to start.") }, commands: [] };
  // Until git status loads the folder may or may not be a repository. A server that checks it
  // itself takes the launch without a base; an older one needs it, so the send waits for status.
  const baseCheckedByServer =
    !checkoutStatusSettled(queries) &&
    facts.config?.environment.capabilities.worktreeLaunchWithoutBaseRef === true;
  if (
    !baseCheckedByServer &&
    !checkoutStatusSettled(queries) &&
    (model.envMode === "worktree" || extraModelsOf(model, facts).length > 0) &&
    model.selectedBranch === null &&
    model.worktreePath === null &&
    !isScratchDraft(model, project, facts)
  ) {
    return { patch: { heldSend: { submission, moving: true }, error: null }, commands: [] };
  }
  const needsDefaultBase =
    !baseCheckedByServer && needsDefaultWorktreeBase(model, project, facts, queries);
  // apps/web writes the default base once the refs load; a send before then waits for them.
  if (needsDefaultBase && listedRefsOf(model, project) === null) {
    return { patch: { heldSend: { submission, moving: true }, error: null }, commands: [] };
  }
  const branch = needsDefaultBase
    ? defaultWorktreeBaseOf(model, project)
    : (model.selectedBranch ?? currentRef(queries));
  const extras = extraModelsOf(model, facts);
  const previous = model.previousWorktree;
  const previousBranch = model.selectedBranch ?? previous?.branch ?? null;
  const isRepo = isRepoOf(queries);
  const repositories = repositoriesOf(queries.repositories);
  // A plain folder that tracks repositories still gets worktrees, one per repository.
  const offersWorktree =
    resolveSendEnvMode({
      requestedEnvMode: "worktree",
      isGitRepo: isRepo,
      tracksGitRepositories: repositories.tracksGitRepositories,
    }) === "worktree";
  // Several models each need their own checkout of the same base.
  const wantsWorktree =
    (model.envMode === "worktree" || extras.length > 0) && model.worktreePath === null;
  // apps/web's missingWorktreeBaseBranch: a chosen New worktree never quietly runs locally.
  if (
    model.envMode === "worktree" &&
    isRepo &&
    branch === null &&
    !model.scratch &&
    !baseCheckedByServer
  ) {
    return {
      patch: { error: msg("Select a base branch before sending in New worktree mode.") },
      commands: [],
    };
  }
  // The launch needs a base; `HEAD` leaves each repository on its own default branch.
  const baseRef = baseCheckedByServer
    ? branch
    : isRepo
      ? branch
      : offersWorktree
        ? rememberedFor(model, project).baseBranch || "HEAD"
        : null;
  const plainProjectBaseRef = rememberedFor(model, project).baseBranch;
  const strategyRepositories = repositorySelection(
    model,
    project,
    repositories,
  ).strategyRepositories;
  const workspace =
    wantsWorktree && (baseRef !== null || baseCheckedByServer)
      ? {
          type: "worktree" as const,
          ...(baseRef !== null ? { baseRef } : plainProjectBaseRef ? { plainProjectBaseRef } : {}),
          ...(model.startFromOrigin ? { startFromOrigin: true } : {}),
          ...(strategyRepositories === undefined ? {} : { repositories: strategyRepositories }),
        }
      : model.worktreePath !== null
        ? {
            type: "existing_worktree" as const,
            worktreePath: model.worktreePath,
            ...(model.selectedBranch === null ? {} : { branch: model.selectedBranch }),
          }
        : model.envMode === "previous" && previous !== null
          ? {
              type: "existing_worktree" as const,
              worktreePath: previous.worktreePath,
              ...(previousBranch === null ? {} : { branch: previousBranch }),
            }
          : {
              type: "root" as const,
              ...(model.selectedBranch !== null && model.selectedBranch !== currentRef(queries)
                ? { branch: model.selectedBranch }
                : {}),
            };
  const base = {
    projectId: project.id,
    runtimeMode: runtimeModeOf(model, facts, project),
    // apps/web starts every thread in the default mode; the draft's mode only carries over.
    interactionMode: "default" as const,
    workspace,
    text,
    attachments,
    threadMentions,
    ...(locale === undefined ? {} : { locale }),
    ...(model.group == null ? {} : { group: model.group }),
  };
  const inputs = [
    { ...base, ...primary, modelOptions },
    ...extras.map((extra) => ({
      ...base,
      ...extra,
      modelOptions: extraModelOptions[choiceKey(extra)] ?? [],
    })),
  ];
  if (workspace.type !== "worktree") {
    return {
      patch: { error: null },
      commands: [LaunchThreads.make({ inputs, background, threadId: model.draftThreadId })],
    };
  }
  // The project's own worktree commands run only once a person approved their text. The
  // prompt waits here, and goes back to the composer if the send is called off.
  const projectRef = projectRefOf(project);
  return {
    patch: {
      error: null,
      pendingLaunch: {
        inputs,
        background,
        project: projectRef,
        projectTitle: project.title,
        text,
      },
    },
    commands: [
      CheckWorktreeLayout.make({
        project: projectRef,
        policyDenies:
          managedCapabilityDenial(
            facts.config?.managedPolicy ?? undefined,
            "worktreeLayoutCommands",
          ) !== undefined,
      }),
    ],
  };
};

// The project picker sits inside the sentence; translators place it with `{project}`.
const PROJECT_SLOT = "\uE000";

/** apps/web's locked strip row, such as a machine with no other to pick. */

/** apps/web's composer context strip control. */

export const NewThreadViewNoDeps = Html.component({
  name: "NewThreadView",
  props: NewThreadProps,
  model: NewThreadModel,
  message: NewThreadMessage,
  events: NewThreadEvents,
  reads: {
    i18n: I18n,
    now: AppClock,
    rightPanelStore: RightPanelStore,
    terminalStore: TerminalStore,
    // apps/web's useProjectFileCopy: a copy into the draft's project holds sends until it lands.
    fileCopy: { provider: ProjectFileCopies, select: (model) => draftProjectKey(model) },
  },
  // The selected environment's; another environment's values never stand in while it loads.
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ model }) => ({ environmentId: model.selectedEnvironmentId }),
      restore: false,
      dropPrevious: true,
    },
    // The app's keymap, when another machine holds it than the draft's (`config` otherwise).
    homeConfig: {
      query: LiveServerConfig,
      args: ({ model, props }) => {
        const home = awayHome(model.selectedEnvironmentId, props.homeEnvironmentId);
        return home === null ? undefined : { environmentId: home };
      },
      restore: false,
    },
    catalog: {
      query: LiveComposerCatalog,
      args: ({ model }) => ({ environmentId: model.selectedEnvironmentId }),
      restore: false,
      dropPrevious: true,
    },
    // apps/web's useLinkedEnvironments for the draft's machine, whose agent reads linked threads.
    draftLinks: {
      query: GetLinkedEnvironmentIds,
      args: ({ model, queries }) =>
        offersLinkedEnvironments(Option.getOrNull(AsyncResult.value(queries.config)))
          ? { environmentId: model.selectedEnvironmentId }
          : undefined,
      restore: false,
      dropPrevious: true,
    },
    // apps/web decides the repository and its current branch from git status, not the ref list.
    status: {
      query: LiveVcsStatus,
      args: ({ model, props, queries }) => {
        const project = projectOf(model, props, environmentFactsOf(queries));
        return project === undefined
          ? undefined
          : { environmentId: model.selectedEnvironmentId, cwd: project.workspaceRoot };
      },
      restore: false,
      dropPrevious: true,
    },
    // apps/web's readT3ProjectFile: the file names the workspace default when settings don't.
    projectFile: {
      query: GetT3ProjectFile,
      args: ({ model, props, queries }) => projectFileArgsOf(model, props, queries),
      restore: false,
      dropPrevious: true,
    },
    repositories: {
      query: LiveWorktreeRepositories,
      args: ({ model, props, queries }) => repositoriesArgsOf(model, props, queries),
      restore: false,
      dropPrevious: true,
    },
    clientSettings: { query: LiveClientSettings, args: () => ({}), restore: false },
    // apps/web's canWriteSourceControl, which the branch picker's "Checkout pull request" needs.
    sourceControlWrite: {
      query: GetSourceControlWriteAccess,
      args: ({ model }) =>
        model.picker === "branch" ? { environmentIds: [model.selectedEnvironmentId] } : undefined,
      restore: false,
    },
    // apps/web's useAddProjectTargets reads each machine's source-control write permission.
    cloneAccess: {
      query: GetSourceControlWriteAccess,
      args: ({ model, props, queries }) => {
        const facts = environmentFactsOf(queries);
        const project = projectOf(model, props, facts);
        const environmentIds = cloneCandidatesOf(
          props,
          project,
          projectEnvironments(props, project, isScratchDraft(model, project, facts)),
        );
        return environmentIds.length === 0 ? undefined : { environmentIds };
      },
      restore: false,
    },
  },
}).make({
  init: ($) => {
    const draftId = $.props.draftId ?? null;
    const stored = draftId === null ? Option.none() : draftSessionStore(draftId).read();
    // apps/web's defaultProjectRef: a draft opened without a project starts in the last used one,
    // else the first in apps/web's manual project order.
    const lastUsed =
      $.props.initialProject === undefined && $.props.startWithoutProject !== true
        ? (lastUsedProjectOf($.props.projects) ??
          firstInProjectOrder($.props.projects, readUiState().projectOrder))
        : undefined;
    const initial =
      $.props.initialProject ??
      (lastUsed === undefined
        ? undefined
        : withUsableProvider($.props, {
            environmentId: lastUsed.environmentId,
            projectId: lastUsed.id,
          }));
    const environmentId = initial?.environmentId ?? $.props.primaryEnvironmentId;
    const scratch = $.props.startWithoutProject === true;
    const project =
      scratch || initial === undefined
        ? undefined
        : $.props.projects.find(
            (p) => p.environmentId === environmentId && p.id === initial.projectId,
          );
    const session: DraftSession = Option.getOrElse(stored, () => ({
      environmentId,
      // A project added a moment ago can reach the route before the shell lists it.
      projectId: project?.id ?? (scratch ? null : (initial?.projectId ?? null)),
      scratch,
      pickedModel: $.props.initialModel ?? null,
      extraModels: [],
      interactionMode: "default" as const,
      runtimeMode: null,
      envMode: null,
      selectedBranch: $.props.initialBranch ?? null,
      ...($.props.initialGroup === undefined ? {} : { group: $.props.initialGroup }),
      startFromOrigin: false,
      worktreePath: null,
      worktreeRepositories: null,
      environmentSelection: null,
      loadBalancedEnvironmentId: null,
    }));
    const step = $.set({
      group: session.group ?? null,
      selectedEnvironmentId: session.environmentId,
      selectedProjectId: session.projectId,
      pickedModel: session.pickedModel,
      extraModels: session.extraModels,
      interactionMode: session.interactionMode,
      runtimeMode: session.runtimeMode,
      envMode: session.envMode,
      refs: [],
      refsCwd: null,
      refsNextCursor: null,
      refsTotal: null,
      refsFailed: false,
      refsLoadingMore: false,
      selectedBranch: session.selectedBranch,
      branchQuery: "",
      picker: "none",
      error: null,
      detailsOpen: true,
      detailsPopoverOpen: false,
      detailsFits: true,
      detailsTall: true,
      draftThreadId: session.threadId ?? null,
      branchMenu: null,
      stickyModel: Option.getOrNull(StickyModel.read()),
      draftId,
      scratch: session.scratch,
      previousWorktree: null,
      projectQuery: "",
      projectOrder: [],
      environmentOrder: [],
      pinHighlight: null,
      projectScrollKey: null,
      favicons: {},
      startFromOrigin: session.startFromOrigin,
      worktreeAheadPending: null,
      worktreePath: session.worktreePath,
      worktreeRepositories: session.worktreeRepositories,
      remembered: null,
      repositoryFilter: "",
      pendingLaunch: null,
      layoutApproval: null,
      composerRequest: null,
      requestSeq: 0,
      fileDragActive: false,
      environmentSelection: session.environmentSelection,
      loadBalancedEnvironmentId: session.loadBalancedEnvironmentId,
      machineCheck: "checking",
      heldSend: null,
      addToMachine: null,
      panelRequest: null,
      pullRequestDialog: null,
      checkoutPullRequest: session.checkoutPullRequest ?? null,
    });
    if (draftId === null && $.props.draftRouting === true) {
      return step.run(MintDraft.make({ session }));
    }
    const minted =
      draftId !== null && session.threadId === undefined
        ? step.run(MintDraftThread.make({}))
        : step;
    return session.scratch && session.projectId === null
      ? minted.run(EnsureScratch.make({}))
      : minted;
  },
  update: {
    // A machine picked by hand ends load balancing for the draft (apps/web's "manual").
    SelectedEnvironment: ($, { environmentId }) => {
      if (
        $.model.composerHasSavedKeys === true &&
        environmentId !== $.model.selectedEnvironmentId
      ) {
        return $.evolve({ picker: "none" });
      }
      const manual = {
        environmentSelection: "manual" as const,
        loadBalancedEnvironmentId: null,
      };
      if (environmentId === $.model.selectedEnvironmentId) {
        return $.evolve({ ...manual, picker: "none" });
      }
      const option = draftEnvironmentsOf($.model, $.props, environmentFactsOf($.queries)).find(
        (env) => env.environmentId === environmentId,
      );
      return option === undefined
        ? $.evolve({ picker: "none" })
        : $.evolve({
            ...retarget($.model, { environmentId, projectId: option.projectId }),
            ...manual,
          });
    },
    // A row names a project, not a machine, so it opens where a provider can start the thread.
    // Saved keys' files are on this machine: the draft then moves only to its other projects.
    SelectedProject: ($, { project: row }) => {
      const staysHere = (ref: ScopedProjectRef) =>
        $.model.composerHasSavedKeys !== true ||
        ref.environmentId === $.model.selectedEnvironmentId;
      const usable = withUsableProvider($.props, row);
      const project = staysHere(usable) ? usable : row;
      return staysHere(project)
        ? $.evolve({ ...retarget($.model, project), loadBalancedEnvironmentId: null })
        : $.evolve({ picker: "none" });
    },
    // apps/web's onAutoEnvironment, once the draft's attachments are read.
    PickedAutoEnvironment: ($) => {
      const facts = environmentFactsOf($.queries);
      const balancing = loadBalancingOf($.queries);
      const draftId = $.model.draftId;
      if (
        draftId === null ||
        !offersAutoBalance($.model, $.props, facts, balancing) ||
        $.model.heldSend !== null
      ) {
        return $.evolve({ picker: "none" });
      }
      return $.evolve({ picker: "none" }).run(
        ReadDraftAttachments.make({ draftKey: draftComposerKey(draftId) }),
      );
    },
    // Load balancing picks again, from a fresh check. Attachments stay on their machine.
    ReadAutoEnvironmentAttachments: ($, { attached }) => {
      const facts = environmentFactsOf($.queries);
      const balancing = loadBalancingOf($.queries);
      if (!offersAutoBalance($.model, $.props, facts, balancing) || $.model.heldSend !== null) {
        return $.model;
      }
      if (attached) {
        const m = messagesFor($.reads.i18n.locale);
        return $.send(
          Toast.Owner,
          Toast.add({
            id: "load-balancing-attachments",
            variant: "warning",
            title: m(msg("Keep attachments on this machine")),
            description: m(
              msg(
                "Remove attachments before choosing automatic routing, then attach them on the selected machine.",
              ),
            ),
          }),
        );
      }
      const wasChecking = needsLoadBalancingOf($.model, $.props, facts, balancing);
      const next = $.evolve({
        picker: "none",
        environmentSelection: "auto",
        loadBalancedEnvironmentId: null,
        selectedBranch: null,
        worktreePath: null,
        machineCheck: "checking",
      });
      // Otherwise the check subscription starts, and checks at once.
      const args = machineCheckArgs($.model, $.props, facts, balancing, $.reads.now, false);
      return wasChecking && args !== null ? next.run(CheckMachines.make(args)) : next;
    },
    ElapsedMachineCheckInterval: ($) => {
      const facts = environmentFactsOf($.queries);
      const args = machineCheckArgs(
        $.model,
        $.props,
        facts,
        loadBalancingOf($.queries),
        $.reads.now,
        false,
      );
      return args === null ? $.model : $.run(CheckMachines.make(args));
    },
    ChangedComposerAttachments: ($, { present }) =>
      ($.model.composerHasAttachments === true) === present
        ? $.model
        : $.evolve({ composerHasAttachments: present }),
    ChangedComposerSavedKeys: ($, { present }) =>
      ($.model.composerHasSavedKeys === true) === present
        ? $.model
        : $.evolve({ composerHasSavedKeys: present }),
    CheckedMachines: ($, { environmentId, failed, forSend }) => {
      const facts = environmentFactsOf($.queries);
      const option =
        environmentId === null
          ? undefined
          : draftEnvironmentsOf($.model, $.props, facts).find(
              (env) => env.environmentId === environmentId,
            );
      if (!forSend) {
        const needsBalancing = needsLoadBalancingOf(
          $.model,
          $.props,
          facts,
          loadBalancingOf($.queries),
        );
        if (!needsBalancing) return $.model;
        return option === undefined
          ? $.evolve({ machineCheck: failed ? "failed" : "done" })
          : $.evolve(retargetAuto($.model, option));
      }
      const held = $.model.heldSend;
      if (held === null) return $.model;
      if (option === undefined) {
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({
          ...promptHandedBack($.model, held.submission.text, held.submission.attachments),
          heldSend: null,
        }).send(
          Toast.Owner,
          Toast.add({
            id: "load-balancing-send",
            variant: "warning",
            ...loadBalancingSendWarning(m, false),
          }),
        );
      }
      if (option.environmentId === $.model.selectedEnvironmentId) {
        const step = launchStep(
          $.model,
          $.props,
          $.queries,
          $.reads.now,
          held.submission,
          $.reads.i18n.locale,
        );
        return $.evolve({ heldSend: null, ...step.patch }).run(...step.commands);
      }
      // The send waits for the new machine's project, config and status (`LoadedHeldSendMachine`).
      return $.evolve({ ...retargetAuto($.model, option), heldSend: { ...held, moving: true } });
    },
    LoadedHeldSendMachine: ($) => {
      const held = $.model.heldSend;
      if (held === null || !held.moving) return $.model;
      const step = launchStep(
        $.model,
        $.props,
        $.queries,
        $.reads.now,
        held.submission,
        $.reads.i18n.locale,
      );
      return $.evolve({ heldSend: null, ...step.patch }).run(...step.commands);
    },
    TriedLeavingWithHeldSend: ($, { attempt }) => {
      const held = $.model.heldSend;
      const draftId = $.model.draftId;
      if (held === null || draftId === null)
        return $.run(Router.Retry.make({ attempt }).pipe(Command.asNoop));
      return $.run(
        KeepHeldDraft.make({
          key: draftComposerKey(draftId),
          text: held.submission.text,
          attachments: held.submission.attachments,
          threadMentions: held.submission.threadMentions,
          attempt,
        }),
      );
    },
    KeptHeldDraft: ($, { attempt }) => {
      const draftId = $.model.draftId;
      // Releasing the block and retrying in one update lets the navigation through.
      const left = $.evolve({ heldSend: null }).run(
        Router.Retry.make({ attempt }).pipe(Command.asNoop),
      );
      if (draftId === null) return left;
      const m = messagesFor($.reads.i18n.locale);
      return left.send(
        Toast.Owner,
        Toast.add({
          id: draftNotSentToastId(draftId),
          variant: "warning",
          title: m(msg("Message not sent")),
          description: m(msg("Your new draft was kept.")),
          timeout: 0,
        }),
      );
    },
    PickedAddToMachine: ($, { targetEnvironmentId }) =>
      $.evolve({ picker: "none", addToMachine: { targetEnvironmentId } }),
    ClosedAddToMachine: ($) => $.evolve({ addToMachine: null }),
    // apps/web's openClonedProject: the draft moves to the clone, which holds sends until done.
    StartedCloneToMachine: ($, { project }) =>
      $.evolve({
        ...retarget($.model, project),
        addToMachine: null,
        environmentSelection: "manual",
        loadBalancedEnvironmentId: null,
      }),
    // apps/web keeps a failed copy on the cloned project's composer until it is dismissed.
    DismissedFileCopyFailure: ($) => $.run(ProjectFileCopies.set(draftProjectKey($.model), null)),
    SelectedComposerModel: ($, { provider, model }) =>
      $.evolve({ pickedModel: { provider, model }, extraModels: [] }).run(
        StickyModel.save({ provider, model }),
      ),
    SelectedComposerInteractionMode: ($, { interactionMode }) => $.evolve({ interactionMode }),
    SelectedComposerRuntimeMode: ($, { runtimeMode }) => $.evolve({ runtimeMode }),
    SelectedEnvMode: ($, { envMode }) =>
      $.evolve({
        envMode,
        picker: "none",
        worktreePath: null,
        startFromOrigin:
          envMode === "worktree" &&
          startsFromOriginByDefault(
            environmentFactsOf($.queries),
            projectOf($.model, $.props, environmentFactsOf($.queries)),
          ),
      }),
    // apps/web's ComposerModelPicker toggleModel: the first remaining model stays the primary.
    ToggledComposerModel: ($, { provider, model }) => {
      const key = modelKey(provider, model);
      const facts = environmentFactsOf($.queries);
      const primary = resolveModel($.model, $.props, facts, $.reads.now);
      const choices = [...(primary ? [primary] : []), ...extraModelsOf($.model, facts)];
      const next = choices.some((choice) => choiceKey(choice) === key)
        ? choices.filter((choice) => choiceKey(choice) !== key)
        : [...choices, { provider, model }];
      const [first, ...rest] = next;
      return first === undefined ? $.model : $.evolve({ pickedModel: first, extraModels: rest });
    },
    RequestedOpenPicker: ($, { picker }) => {
      const facts = environmentFactsOf($.queries);
      const project = projectOf($.model, $.props, facts);
      const projectOrder =
        picker === "project"
          ? pickableProjects($.props.projects, {
              scratchRootFor: (environmentId) =>
                environmentId === $.model.selectedEnvironmentId ? facts.scratchRoot : null,
              preferred: project ?? null,
            }).map((row) => row.key)
          : $.model.projectOrder;
      const environmentOrder =
        picker === "environment" || picker === "run-context"
          ? projectEnvironments($.props, project, isScratchDraft($.model, project, facts)).map(
              (env) => env.environmentId,
            )
          : $.model.environmentOrder;
      const opened = $.evolve({
        picker,
        branchQuery: "",
        projectQuery: "",
        repositoryFilter: "",
        projectOrder,
        environmentOrder,
        pinHighlight: null,
        projectScrollKey: null,
      });
      // A repository can get its first commit outside the app, so the list is read again.
      return picker === "repositories" && project !== undefined
        ? opened.run(
            RefreshWorktreeRepositories.make({
              environmentId: $.model.selectedEnvironmentId,
              projectId: project.id,
              workspaceRoot: project.workspaceRoot,
            }),
          )
        : opened;
    },
    FocusedWindow: ($) => {
      const args = repositoriesArgsOf($.model, $.props, $.queries);
      return args === undefined ? $.model : $.run(RefreshWorktreeRepositories.make(args));
    },
    RequestedClosePicker: ($) =>
      $.evolve({
        picker: "none",
        branchQuery: "",
        projectQuery: "",
        repositoryFilter: "",
        pinHighlight: null,
        projectScrollKey: null,
      }),
    HighlightedPickerRow: ($, { value }) => $.evolve({ pinHighlight: value }),
    // Focus stays in the search field (`aria-activedescendant`), so the list scrolls to the row.
    MovedProjectHighlight: ($, { key }) => $.evolve({ pinHighlight: key, projectScrollKey: key }),
    UpdatedBranchQuery: ($, { query }) => $.evolve({ branchQuery: query }),
    // A branch picked by hand keeps the draft on this machine (apps/web's "manual"). A remote
    // base for a New worktree resolves on any machine, so it keeps Auto balance.
    PickedBranch: ($, { branch }) => {
      const ref = $.model.refs.find((candidate) => candidate.name === branch);
      const { envMode } = withWorkspaceDefault($.model, $.props, $.queries);
      const remoteBase =
        ref?.isRemote === true && envMode === "worktree" && $.model.worktreePath === null;
      const picked = $.evolve({
        selectedBranch: branch,
        picker: "none",
        branchQuery: "",
        environmentSelection: remoteBase ? $.model.environmentSelection : "manual",
      });
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      // A New worktree's base stays a base; only a checkout follows the branch to its worktree.
      if (ref === undefined || project === undefined || envMode !== "local") return picked;
      return picked.evolve({
        worktreePath: worktreeAfterBranchPick({
          projectCwd: project.workspaceRoot,
          activeWorktreePath: $.model.worktreePath,
          ref,
        }),
      });
    },
    // The toggle is a workspace pick, so the draft stops following the default.
    ToggledStartFromOrigin: ($, { startFromOrigin }) =>
      $.evolve({
        startFromOrigin,
        envMode: withWorkspaceDefault($.model, $.props, $.queries).envMode,
      }),
    // apps/web prepareWorktreeOnEdit; one request per target at a time, as its singleFlight.
    EditedComposerPrompt: ($) => {
      const model = withWorkspaceDefault($.model, $.props, $.queries);
      if (model.envMode !== "worktree" || model.worktreePath !== null) return $.model;
      const facts = environmentFactsOf($.queries);
      const project = projectOf(model, $.props, facts);
      const refName = needsDefaultWorktreeBase(model, project, facts, $.queries)
        ? defaultWorktreeBaseOf(model, project)
        : (model.selectedBranch ?? currentRef($.queries));
      const target = worktreeAheadTarget(facts.config, project, refName, model.startFromOrigin);
      if (target === null) return $.model;
      const key = JSON.stringify(target);
      return $.model.worktreeAheadPending === key
        ? $.model
        : $.evolve({ worktreeAheadPending: key }).run(
            CreateWorktreeAhead.make({ key, input: target.input }),
          );
    },
    SettledWorktreeAhead: ($, { key }) =>
      $.model.worktreeAheadPending === key ? $.evolve({ worktreeAheadPending: null }) : $.model,
    ChoseWorktreeRepositories: ($, { repositories }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      if (project === undefined) return $.model;
      const key = worktreeChoiceKey(project);
      return $.evolve({
        worktreeRepositories: repositories,
        remembered: { key, choice: { ...rememberedFor($.model, project), repositories } },
      }).run(RememberWorktreeChoice.make({ key, repositories }));
    },
    UpdatedRepositoryFilter: ($, { filter }) => $.evolve({ repositoryFilter: filter }),
    UpdatedWorktreeBaseBranch: ($, { branch }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      if (project === undefined) return $.model;
      const key = worktreeChoiceKey(project);
      const baseBranch = branch.trim();
      return $.evolve({
        remembered: { key, choice: { ...rememberedFor($.model, project), baseBranch } },
      }).run(RememberWorktreeChoice.make({ key, baseBranch }));
    },
    RecalledWorktreeChoice: ($, { key, choice }) => $.evolve({ remembered: { key, choice } }),
    ClearedWorktreeLayout: ($) => {
      const pending = $.model.pendingLaunch;
      return pending === null
        ? $.model
        : $.evolve({ pendingLaunch: null }).run(
            LaunchThreads.make({
              inputs: pending.inputs,
              background: pending.background,
              threadId: $.model.draftThreadId,
            }),
          );
    },
    SucceededApproveWorktreeLayout: ($) => {
      const pending = $.model.pendingLaunch;
      return pending === null
        ? $.model
        : $.evolve({ pendingLaunch: null }).run(
            LaunchThreads.make({
              inputs: pending.inputs,
              background: pending.background,
              threadId: $.model.draftThreadId,
            }),
          );
    },
    FoundUnapprovedWorktreeLayout: ($, { commands }) =>
      $.model.pendingLaunch === null
        ? $.model
        : $.evolve({
            layoutApproval: {
              open: true,
              projectTitle: $.model.pendingLaunch.projectTitle,
              commands,
            },
          }),
    BlockedWorktreeLayout: ($, { message }) => {
      const approval = $.model.layoutApproval;
      return $.evolve({
        ...restoredPrompt($.model),
        pendingLaunch: null,
        layoutApproval: approval === null ? null : { ...approval, open: false },
        error: message,
      });
    },
    FailedApproveWorktreeLayout: ($, { message }) => {
      const approval = $.model.layoutApproval;
      return $.evolve({
        ...restoredPrompt($.model),
        pendingLaunch: null,
        layoutApproval: approval === null ? null : { ...approval, open: false },
        error: message || msg("Could not approve the worktree layout command."),
      });
    },
    PressedApproveWorktreeLayout: ($) => {
      const approval = $.model.layoutApproval;
      const pending = $.model.pendingLaunch;
      if (approval === null || !approval.open || pending === null) return $.model;
      return $.evolve({ layoutApproval: { ...approval, open: false } }).run(
        ApproveWorktreeLayout.make({ project: pending.project, commands: approval.commands }),
      );
    },
    PressedCancelWorktreeLayout: ($) => {
      const approval = $.model.layoutApproval;
      if (approval === null || !approval.open) return $.model;
      return $.evolve({
        ...restoredPrompt($.model),
        pendingLaunch: null,
        layoutApproval: { ...approval, open: false },
      });
    },
    EnteredFileDrop: ($) => ($.model.fileDragActive ? $.model : $.evolve({ fileDragActive: true })),
    LeftFileDrop: ($) => ($.model.fileDragActive ? $.evolve({ fileDragActive: false }) : $.model),
    // apps/web: a draft's whole canvas takes file drops, which its composer attaches.
    DroppedFiles: ($, { files }) =>
      $.evolve({
        fileDragActive: false,
        requestSeq: $.model.requestSeq + 1,
        composerRequest: {
          seq: $.model.requestSeq + 1,
          ask: ComposerAsk.Attach({ files: [...files] }),
        },
      }),
    HandledComposerRequest: ($, { seq }) =>
      $.model.composerRequest?.seq === seq ? $.evolve({ composerRequest: null }) : $.model,
    LoadedRefs: ($, { cwd, query, refs, nextCursor, totalCount }) =>
      cwd === projectOf($.model, $.props, environmentFactsOf($.queries))?.workspaceRoot &&
      query === refsQueryOf($.model)
        ? $.evolve({
            refs,
            refsCwd: cwd,
            refsQuery: query,
            refsNextCursor: nextCursor,
            refsTotal: totalCount,
            refsFailed: false,
            refsLoadingMore: false,
          })
        : $.model,
    FailedRefs: ($, { cwd, query }) =>
      cwd === projectOf($.model, $.props, environmentFactsOf($.queries))?.workspaceRoot &&
      query === refsQueryOf($.model)
        ? $.evolve({ refsFailed: true })
        : $.model,
    // A failed lookup cannot name a base; the send goes on without one, as apps/web's.
    GaveUpInitialRefs: ($, { cwd }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      return cwd === project?.workspaceRoot && listedRefsOf($.model, project) === null
        ? $.evolve({
            refs: [],
            refsCwd: cwd,
            refsQuery: refsQueryOf($.model),
            refsNextCursor: null,
            refsTotal: null,
          })
        : $.model;
    },
    // apps/web BranchPicker's onEndReached: the next page of the checkout's refs.
    ReachedRefsEnd: ($) => {
      const cwd = $.model.refsCwd;
      const cursor = $.model.refsNextCursor;
      if (cwd === null || cursor === null || $.model.refsLoadingMore) return $.model;
      const query = $.model.refsQuery ?? "";
      return $.evolve({ refsLoadingMore: true }).run(
        LoadMoreDraftRefs.make({ cwd, cursor, query }).pipe(
          Command.map((page) => NewThreadMessage.LoadedMoreRefs({ cwd, query, page })),
        ),
      );
    },
    LoadedMoreRefs: ($, { cwd, query, page }) => {
      if (cwd !== $.model.refsCwd || query !== ($.model.refsQuery ?? "")) return $.model;
      // A failed page leaves the rest unlisted, and says so; scrolling back to the end asks again.
      if (page === null) return $.evolve({ refsLoadingMore: false, refsFailed: true });
      const listed = new Set($.model.refs.map((ref) => ref.name));
      return $.evolve({
        refs: [...$.model.refs, ...page.refs.filter((ref) => !listed.has(ref.name))],
        refsNextCursor: page.nextCursor,
        refsTotal: page.totalCount,
        refsFailed: false,
        refsLoadingMore: false,
      });
    },
    LoadedSelectedRef: ($, { cwd, ref }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      if (cwd !== project?.workspaceRoot) return $.model;
      const refs = $.model.refsCwd === cwd ? $.model.refs : [];
      return refs.some((listed) => listed.name === ref.name)
        ? $.model
        : $.evolve({ refs: [...refs, ref], refsCwd: cwd });
    },
    SubmittedComposerPrompt: (
      $,
      { text, attachments, modelOptions, extraModelOptions, threadMentions, background },
    ) => {
      const submission = {
        text,
        attachments,
        modelOptions,
        extraModelOptions,
        threadMentions,
        background,
      };
      const sending =
        $.model.draftId === null
          ? $
          : $.send(Toast.Owner, Toast.close(draftNotSentToastId($.model.draftId)));
      const facts = environmentFactsOf($.queries);
      const balancing = loadBalancingOf($.queries);
      const unbalanced = needsLoadBalancingOf(
        $.model,
        $.props,
        facts,
        balancing,
        attachments.length > 0 || $.model.composerHasAttachments === true,
      );
      // apps/web's automaticEnvironment: attachments keep an unbalanced draft where it is.
      if (
        $.model.heldSend === null &&
        automaticEnvironmentOf($.model, $.props, facts, balancing) &&
        (attachments.length === 0 || !unbalanced)
      ) {
        const threads = mentionedEnvironments($.model, threadMentions);
        const m = messagesFor($.reads.i18n.locale);
        const handBack = (pending: boolean, unreadableThreads: boolean) =>
          sending.evolve(promptHandedBack($.model, text, attachments)).send(
            Toast.Owner,
            Toast.add({
              id: "load-balancing-send",
              variant: "warning",
              ...loadBalancingSendWarning(m, pending, unreadableThreads),
            }),
          );
        // apps/web's needsLoadBalancing: no machine is picked yet, so nothing is sent.
        const linked = Option.getOrElse(AsyncResult.value($.queries.draftLinks), () => []);
        const readers = (candidates: ReadonlyArray<EnvironmentId>) =>
          machinesReadingEveryThread(candidates, threads, $.model.selectedEnvironmentId, linked);
        if (unbalanced) {
          const machines = projectEnvironments($.props, projectOf($.model, $.props, facts), false);
          return handBack(
            $.model.machineCheck === "checking",
            threads.length > 0 && readers(machines.map((env) => env.environmentId)).length === 0,
          );
        }
        // apps/web's refreshBeforeSend: the machines that can read every attached thread are
        // checked again first. Attachments stay on the machine they were uploaded to.
        const args = machineCheckArgs($.model, $.props, facts, balancing, $.reads.now, true);
        if (args !== null && attachments.length === 0) {
          const reading = readers(args.candidates.map((candidate) => candidate.environmentId));
          const candidates = args.candidates.filter((candidate) =>
            reading.includes(candidate.environmentId),
          );
          if (candidates.length === 0) return handBack(false, threads.length > 0);
          return sending
            .evolve({ heldSend: { submission, moving: false }, error: null })
            .run(CheckMachines.make({ ...args, candidates }));
        }
      }
      const step = launchStep(
        $.model,
        $.props,
        $.queries,
        $.reads.now,
        submission,
        $.reads.i18n.locale,
      );
      return sending.evolve(step.patch).run(...step.commands);
    },
    SucceededLaunchThread: ($, { threadId, background, started: launched }) => {
      const thread = { environmentId: $.model.selectedEnvironmentId, threadId };
      const checkout = $.model.checkoutPullRequest;
      const emitted = $.evolve({ checkoutPullRequest: null })
        .emit(NewThreadEvents.StartedThread({ thread }))
        .run(
          ...(launched === undefined
            ? []
            : [
                CarryDraftPicks.make({
                  key: threadKey(thread),
                  ...($.model.draftId === null ? {} : { from: draftComposerKey($.model.draftId) }),
                  model: {
                    provider: launched.provider,
                    model: launched.model,
                    ...(launched.modelOptions.length === 0
                      ? {}
                      : { options: launched.modelOptions }),
                    // A draft that followed the default keeps it as a seeded pick, as apps/web's.
                    ...($.model.pickedModel === null ? { seeded: true } : {}),
                  },
                  runtimeMode: launched.runtimeMode,
                  interactionMode: $.model.interactionMode,
                }),
              ]),
        );
      const started =
        checkout !== null && checkout.branch === $.model.selectedBranch
          ? emitted.run(LinkCheckoutPullRequest.make({ ...thread, url: checkout.url }))
          : emitted;
      const draftId = $.model.draftId;
      // The launched draft is done; its pickers carry over only to a background send's next draft.
      const cleared = draftId === null ? started : started.run(draftSessionStore(draftId).clear());
      if (!background) {
        return cleared.run(Router.push(AppRoute, threadRoute(thread)).pipe(Command.asNoop));
      }
      return $.props.draftRouting === true
        ? cleared.run(MintDraft.make({ session: sessionOf($.model) }))
        : cleared;
    },
    FailedLaunchThread: ($, { message, threadIdTaken }) =>
      threadIdTaken === true
        ? $.evolve({ error: message }).run(MintDraftThread.make({}))
        : $.evolve({ error: message }),
    MintedDraft: ($, { draftId }) =>
      $.run(Router.replace(AppRoute, AppRoute.Draft({ params: { draftId } })).pipe(Command.asNoop)),
    MintedDraftThread: ($, { threadId }) => $.evolve({ draftThreadId: threadId }),
    ReportedThread: ($, { thread }) => $.emit(NewThreadEvents.ChangedThread({ thread })),
    ReceivedOperateAccess: ($, { environmentId, granted }) =>
      $.evolve({ operateGranted: { environmentId, granted } }),
    PressedToggleTerminal: ($) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const write = terminalWrite(draftPanelKeyOf($.model, project), $.reads);
      return write === null ? $.model : $.run(write);
    },
    RequestedAddToComposer: ($, { handoff }) =>
      $.model.draftId === null
        ? $.model
        : $.run(AddHandoff.make({ key: draftComposerKey($.model.draftId), handoff })),
    RequestedOpenTerminal: ($) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const write = terminalWrite(draftPanelKeyOf($.model, project), $.reads, true);
      return write === null ? $.model : $.run(write);
    },
    PressedToggleRightPanel: ($) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const toggle = toggleRightPanel($, draftPanelKeyOf($.model, project));
      return toggle === null ? $.model : $.evolve(toggle.patch).run(toggle.write);
    },
    PressedPanelShortcut: ($, { command }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const key = draftPanelKeyOf($.model, project);
      if (command === "terminal.toggle") {
        const write = terminalWrite(key, $.reads);
        return write === null ? $.model : $.run(write);
      }
      const toggle = toggleRightPanel($, key);
      return toggle === null ? $.model : $.evolve(toggle.patch).run(toggle.write);
    },
    RequestedComposerOpenFile: ($, { path }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const asked = askDraftPanel(
        $,
        draftPanelKeyOf($.model, project),
        PanelAsk.OpenFile({ path, line: 1 }),
      );
      if (asked === null) return $.model;
      const step = $.evolve(asked.patch);
      return asked.write === null ? step : step.run(asked.write);
    },
    RequestedComposerOpenChangeRequest: ($, { url }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const threadId = $.model.draftThreadId;
      if (threadId === null) return $.run(OpenExternal.make({ url }));
      return $.run(
        ResolveChangeRequestLink.make({
          url,
          environmentId: $.model.selectedEnvironmentId,
          threadId,
          pullRequestsInApp: Option.match(AsyncResult.value($.queries.clientSettings), {
            onNone: () => true,
            onSome: (settings) => settings.pullRequestLinksOpenInApp,
          }),
          issuesSupported: Option.exists(
            AsyncResult.value($.queries.config),
            (config) => config.environment.capabilities.issues === true,
          ),
          ...(project === undefined ? {} : { projectId: project.id }),
        }).pipe(
          Command.map((resolution) =>
            NewThreadMessage.ResolvedComposerChangeRequest({ resolution }),
          ),
        ),
      );
    },
    // A draft has no commits of its own to look up: a commit link opens its pull request, else
    // the browser.
    ResolvedComposerChangeRequest: ($, { resolution }) => {
      const ask =
        resolution._tag === "Ask"
          ? resolution.ask
          : resolution._tag === "Commit"
            ? resolution.fallback
            : null;
      if (ask === null) {
        return resolution._tag === "Commit"
          ? $.run(OpenExternal.make({ url: resolution.url }))
          : $.model;
      }
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      const asked = askDraftPanel($, draftPanelKeyOf($.model, project), ask);
      if (asked === null) return $.model;
      const step = $.evolve(asked.patch);
      return asked.write === null ? step : step.run(asked.write);
    },
    HandledPanelRequest: ($, { seq }) =>
      $.model.panelRequest?.seq === seq ? $.evolve({ panelRequest: null }) : $.model,
    RightClickedBranch: ($, { branch, x, y }) => $.evolve({ branchMenu: { branch, x, y } }),
    DismissedBranchMenu: ($) => $.evolve({ branchMenu: null }),
    PickedCopyBranchName: ($, { branch }) =>
      $.evolve({ branchMenu: null }).run(CopyText.make({ text: branch })),
    PressedStartWithoutProject: ($) =>
      $.evolve({
        scratch: true,
        selectedProjectId: null,
        refs: [],
        refsCwd: null,
        refsNextCursor: null,
        refsTotal: null,
        refsFailed: false,
        selectedBranch: null,
        previousWorktree: null,
        worktreePath: null,
        worktreeRepositories: null,
        envMode: "local",
        picker: "none",
        error: null,
      }).run(EnsureScratch.make({})),
    // apps/web moves focus to the picker, which now names the scratch draft's project.
    SucceededEnsureScratch: ($, { projectId }) =>
      $.model.scratch
        ? $.evolve({ selectedProjectId: projectId }).run(
            HtmlCommand.focus(ProjectTriggerRef, () => Component.noop),
          )
        : $.model,
    ReceivedPreviousWorktree: ($, { projectId, seed }) =>
      projectId !== projectOf($.model, $.props, environmentFactsOf($.queries))?.id
        ? $.model
        : $.evolve({
            previousWorktree: seed,
            envMode: (mode) => (mode === "previous" && seed === null ? "local" : mode),
          }),
    UpdatedProjectQuery: ($, { query }) =>
      $.evolve({ projectQuery: query, pinHighlight: null, projectScrollKey: null }),
    PressedAddProject: ($) =>
      $.evolve({ picker: "none", projectQuery: "" }).emit(
        NewThreadEvents.RequestedAddProject($.model.group == null ? {} : { group: $.model.group }),
      ),
    PressedNewThreadInProject: ($, { project }) =>
      $.emit(
        NewThreadEvents.RequestedNewThreadInProject({
          project,
          ...($.model.group == null ? {} : { group: $.model.group }),
        }),
      ),
    PressedToggleDetails: ($) =>
      $.model.detailsFits && $.model.detailsTall
        ? $.evolve({ detailsOpen: (open) => !open })
        : $.evolve({ detailsPopoverOpen: (open) => !open }),
    ChangedCanvasFit: ($, { fits, tall }) =>
      $.model.detailsFits === fits && $.model.detailsTall === tall
        ? $.model
        : $.evolve({
            detailsFits: fits,
            detailsTall: tall,
            detailsPopoverOpen: false,
            // apps/web: an open popover that turns out to fit inline moves there.
            ...(fits && tall && $.model.detailsPopoverOpen ? { detailsOpen: true } : {}),
          }),
    DismissedDetailsPopover: ($) => $.evolve({ detailsPopoverOpen: false }),
    PressedPinProject: ($, { project, members, pinned, held }) =>
      held === true
        ? $.model
        : $.run(
            PinProjectGroup.make({
              operation: SidebarOperation.PinProject({ project, members: [...members], pinned }),
            }),
          ),
    FailedPinProject: ($, { message }) => $.evolve({ error: message }),
    PressedPinEnvironment: ($, { environmentId, pinned }) =>
      $.run(
        setEnvironmentPinned(environmentId, pinned, (error) =>
          NewThreadMessage.CompletedPinEnvironment({ pinned, error }),
        ),
      ),
    CompletedPinEnvironment: ($, { pinned, error }) =>
      error === null
        ? $.model
        : $.send(
            Toast.Owner,
            environmentPinFailedToast(pinned, error, messagesFor($.reads.i18n.locale)),
          ),
    PressedCreateRef: ($, { name }) => {
      const project = projectOf($.model, $.props, environmentFactsOf($.queries));
      return project === undefined
        ? $.model
        : $.evolve({ picker: "none", branchQuery: "", error: null }).run(
            CreateRef.make({ cwd: project.workspaceRoot, name }),
          );
    },
    // The new ref is checked out, so it is the checkout's current one.
    SucceededCreateRef: ($, { cwd, name }) =>
      cwd !== $.model.refsCwd
        ? $.model
        : $.evolve({
            refs: [
              { name, current: true, isRemote: false, isDefault: false, worktreePath: null },
              ...$.model.refs.map((ref) => ({ ...ref, current: false })),
            ],
            selectedBranch: name,
          }),
    FailedCreateRef: ($, { message }) => $.evolve({ error: message }),
    PressedCheckoutPullRequest: ($, { reference }) =>
      $.evolve({
        picker: "none",
        branchQuery: "",
        pullRequestDialog: { reference, seq: ($.model.pullRequestDialog?.seq ?? 0) + 1 },
      }),
    ClosedPullRequestDialog: ($) => $.evolve({ pullRequestDialog: null }),
    // apps/web's handlePreparedPullRequestThread: the draft starts on the checked-out branch, in
    // its worktree when it has one, and carries the pull request until its first send links it.
    PreparedPullRequestThread: ($, { branch, worktreePath, pullRequestUrl }) =>
      $.model.pullRequestDialog === null
        ? $
        : $.evolve({
            pullRequestDialog: null,
            envMode: "local",
            selectedBranch: branch,
            worktreePath,
            environmentSelection: "manual",
            checkoutPullRequest: { url: pullRequestUrl, branch },
            error: null,
          }),
    ReceivedFavicons: ($, { favicons }) => $.evolve({ favicons }),
    // The composer's chords for the draft's strip, as apps/web's composerShortcutCommands.
    PressedComposerCommand: ($, { command }) => {
      const facts = environmentFactsOf($.queries);
      const project = projectOf($.model, $.props, facts);
      const workspaces = offersWorkspaceModes(
        $.model,
        project,
        $.queries,
        repositoriesOf($.queries.repositories).tracksGitRepositories,
      );
      const environments = draftEnvironmentsOf($.model, $.props, facts);
      switch (command) {
        case "composer.workspace":
          return workspaces && extraModelsOf($.model, facts).length === 0
            ? $.evolve({ picker: "workspace" })
            : $.model;
        case "composer.branch":
          return workspaces && isRepoOf($.queries)
            ? $.evolve({ picker: "branch", branchQuery: "" })
            : $.model;
        case "composer.previousWorktree":
          return $.model.previousWorktree === null || !workspaces
            ? $.model
            : $.evolve({ envMode: "previous", picker: "none" });
        case "composer.host": {
          // As the Run on button: a project on one machine still opens it when another can clone it.
          const canPick =
            $.model.composerHasSavedKeys !== true &&
            (environments.length > 1 ||
              addProjectTargetsOf(
                $.props,
                project,
                environments,
                Option.getOrElse(AsyncResult.value($.queries.cloneAccess), () => []),
              ).length > 0);
          return canPick ? $.evolve({ picker: "environment" }) : $.model;
        }
        case "composer.cycleHost": {
          if (environments.length < 2) return $.model;
          const index = environments.findIndex(
            (env) => env.environmentId === $.model.selectedEnvironmentId,
          );
          const next = environments[(index + 1) % environments.length];
          return next === undefined
            ? $.model
            : $.evolve({
                ...retarget($.model, {
                  environmentId: next.environmentId,
                  projectId: next.projectId,
                }),
                environmentSelection: "manual",
                loadBalancedEnvironmentId: null,
              });
        }
        default:
          return $.model;
      }
    },
  },
  subscriptions: ({ model, props, queries }) => {
    const facts = environmentFactsOf(queries);
    const project = projectOf(model, props, facts);
    const balancing = loadBalancingOf(queries);
    const balances = needsLoadBalancingOf(model, props, facts, balancing);
    const held = model.heldSend;
    const draftId = model.draftId;
    const thread =
      model.draftThreadId === null
        ? null
        : { environmentId: model.selectedEnvironmentId, threadId: model.draftThreadId };
    const workspace = withWorkspaceDefault(model, props, queries);
    const selectedRefLookup = selectedRefLookupOf(workspace, project, queries);
    const needsDefaultBase = needsDefaultWorktreeBase(workspace, project, facts, queries);
    return [
      // Leaving stops a waiting send, so the prompt goes back into the draft first.
      held !== null &&
        draftId !== null &&
        Router.blocked(`held-send:${draftId}`, (attempt) =>
          NewThreadMessage.TriedLeavingWithHeldSend({ attempt }),
        ),
      Subscription.make("thread", thread === null ? "" : scopedThreadKey(thread), () =>
        Stream.succeed(NewThreadMessage.ReportedThread({ thread })),
      ),
      Subscription.make("operate-access", model.selectedEnvironmentId, (environmentId) =>
        Stream.fromEffect(
          Environments.sessionGrantsScopeOnceConnected(
            environmentId,
            AuthOrchestrationOperateScope,
          ).pipe(
            Effect.map((granted) =>
              NewThreadMessage.ReceivedOperateAccess({ environmentId, granted }),
            ),
          ),
        ).pipe(Stream.catchCause(() => Stream.empty)),
      ),
      // apps/web's useWorktreeRepositoryChoices: while no tracked folder offers a worktree, the
      // folders are read again when the user comes back, as one may have become a repository or
      // had its first commit; that can offer New worktree to a draft not yet in it.
      project !== undefined &&
        (repositoriesOf(queries.repositories).choices ?? []).length === 0 &&
        HtmlSubscription.onWindow("focus", () => NewThreadMessage.FocusedWindow()),
      // apps/web's useLoadBalancedEnvironment: while no machine is picked, the machines are checked
      // now and again whenever their last report ages out of its freshness window.
      balances &&
        Subscription.make(
          "machine-check",
          JSON.stringify([
            projectEnvironments(props, project, false).map((env) => env.environmentId),
            balancing?.weights ?? {},
          ]),
          () =>
            Stream.tick("15 seconds").pipe(
              Stream.map(() => NewThreadMessage.ElapsedMachineCheckInterval()),
            ),
        ),
      // A held send goes once its machine has what a send reads.
      held !== null &&
        held.moving &&
        project !== undefined &&
        facts.config !== null &&
        facts.catalog !== null &&
        checkoutStatusSettled(queries) &&
        queries.repositories !== undefined &&
        !AsyncResult.isInitial(queries.repositories) &&
        !(needsDefaultBase && listedRefsOf(model, project) === null) &&
        (model.envMode !== null || workspaceDefaultOf(model, props, queries).settled) &&
        Subscription.make("held-send", `${model.selectedEnvironmentId}:${project.id}`, () =>
          Stream.succeed(NewThreadMessage.LoadedHeldSendMachine()),
        ),
      // App leaves the panel toggles to a draft, whose panels are kept under its own thread.
      draftPanelKeyOf(model, project) !== null &&
        HtmlSubscription.onDocument(
          "keydown",
          (press) => {
            if (press.defaultPrevented || press.composing || press.repeat) return undefined;
            const command = resolveHandledCommand(press, DRAFT_PANEL_SHORTCUTS, {
              keybindings: appKeybindingsOf(
                model.selectedEnvironmentId,
                props.homeEnvironmentId,
                queries,
              ),
            });
            return command === null
              ? undefined
              : NewThreadMessage.PressedPanelShortcut({ command });
          },
          { preventDefault: true },
        ),
      // apps/web's needsRemoteBranchCheck: a New worktree from remote names its base's kind.
      selectedRefLookup !== null &&
        Subscription.make("selected-ref", [selectedRefLookup.cwd, selectedRefLookup.name], () =>
          Stream.fromEffect(
            Effect.flatMap(ComposerApi.ComposerApi, (api) =>
              api.listDraftRefs(selectedRefLookup.cwd, selectedRefLookup.name),
            ),
          ).pipe(
            Stream.flatMap((refs) => {
              const found = refs.find((ref) => ref.name === selectedRefLookup.name);
              return found === undefined
                ? Stream.empty
                : Stream.succeed(
                    NewThreadMessage.LoadedSelectedRef({ cwd: selectedRefLookup.cwd, ref: found }),
                  );
            }),
          ),
        ),
      // apps/web lists the checkout's refs while the branch menu is open, and for a New worktree's
      // default base; opening the menu lists them again.
      project !== undefined &&
        (model.picker === "branch" || needsDefaultBase) &&
        Subscription.make(
          "refs",
          [project.workspaceRoot, model.picker === "branch", refsQueryOf(model)],
          ([cwd, , query]) => refsStream(cwd, query, null),
        ),
      // apps/web's readInitialBranchRefs: a first send waits out a failed lookup for 5 s at most.
      held !== null &&
        held.moving &&
        project !== undefined &&
        needsDefaultBase &&
        listedRefsOf(model, project) === null &&
        Subscription.make("initial-refs-wait", project.workspaceRoot, (cwd) =>
          Stream.fromEffect(
            Effect.as(Effect.sleep("5 seconds"), NewThreadMessage.GaveUpInitialRefs({ cwd })),
          ),
        ),
      // This device's last choice of the project's repositories and base branch.
      project !== undefined &&
        Subscription.make("worktree-choice", worktreeChoiceKey(project), (key) =>
          Stream.fromEffect(
            worktreeChoicesStore.get.pipe(
              Effect.map((stored) =>
                NewThreadMessage.RecalledWorktreeChoice({
                  key,
                  choice: rememberedChoiceOf(Option.getOrUndefined(stored), key),
                }),
              ),
            ),
          ),
        ),
      project !== undefined &&
        Subscription.make("previous-worktree", [model.selectedEnvironmentId, project.id], () => {
          const projectId = project.id;
          return Stream.unwrap(
            Effect.map(ComposerApi.ComposerApi, (api) =>
              api
                .previousWorktree(projectId)
                .pipe(
                  Stream.map((seed) =>
                    NewThreadMessage.ReceivedPreviousWorktree({ projectId, seed }),
                  ),
                ),
            ),
          );
        }),
      // Project icons for the picker rows and the heading.
      Subscription.make(
        "favicons",
        props.projects.map((p) => `${p.environmentId}:${p.id}:${p.workspaceRoot}`),
        () =>
          Stream.unwrap(
            // Optional: hosts without the favicon service (play tests) show monograms.
            Effect.map(Effect.serviceOption(ProjectFavicons.ProjectFavicons), (service) =>
              Option.match(service, {
                onNone: () => Stream.empty,
                onSome: (favicons) =>
                  favicons
                    .stream(
                      props.projects.map((p) => ({
                        id: projectKey(projectRefOf(p)),
                        environmentId: p.environmentId,
                        cwd: p.workspaceRoot,
                        faviconPath: p.faviconPath ?? null,
                      })),
                    )
                    .pipe(
                      Stream.map((found) => NewThreadMessage.ReceivedFavicons({ favicons: found })),
                    ),
              }),
            ),
          ),
      ),
      // A draft session keeps its pickers: each change is written under its id.
      model.draftId !== null &&
        Subscription.make(`session:${model.draftId}`, JSON.stringify(sessionOf(model)), () => {
          const draftId = model.draftId;
          const session = sessionOf(model);
          return draftId === null
            ? Stream.empty
            : Stream.fromEffect(draftSessionStore(draftId).set(session)).pipe(Stream.drain);
        }),
    ];
  },
  view: (h, draft) => {
    const model = withWorkspaceDefault(draft, h.props, h.queries);
    const draftThreadId = model.draftThreadId;
    const m = messagesFor(h.reads.i18n.locale);
    const facts = environmentFactsOf(h.queries);
    const keybindings = appKeybindingsOf(
      model.selectedEnvironmentId,
      h.props.homeEnvironmentId,
      h.queries,
    );
    const shortcut = (command: KeybindingCommand) =>
      shortcutLabelForCommand(command, { keybindings });
    // apps/web's control tooltips: the control's name, then its shortcut.
    const withShortcut = (label: string, command: KeybindingCommand) => {
      const keys = shortcut(command);
      return keys === null ? label : `${label} · ${keys}`;
    };
    const project = projectOf(model, h.props, facts);
    const scratchDraft = isScratchDraft(model, project, facts);
    const clientSettings = Option.getOrNull(AsyncResult.value(h.queries.clientSettings));
    // apps/web DraftHeroHeadline: a checkout added after its group was renamed shows the rename.
    const projectTitle =
      project === undefined
        ? undefined
        : projectDisplayTitle(
            project,
            h.props.projects,
            clientSettings === null
              ? DEFAULT_PROJECT_GROUPING
              : selectProjectGroupingSettings(clientSettings),
          );
    const modelOptions = modelOptionsOf(model, h.props, facts);
    const extraModels = extraModelsOf(model, facts);
    const environments = labelledEnvironments(h.props.environments ?? []);
    const environment = environments.find(
      (env) => env.environmentId === model.selectedEnvironmentId,
    );
    const pickerOpen = model.picker === "environment" || model.picker === "run-context";
    const environmentOptions = keepOrderWhileOpen(
      projectEnvironments(h.props, project, scratchDraft),
      pickerOpen ? model.environmentOrder : null,
    );
    const activeOption = environmentOptions.find(
      (env) => env.environmentId === model.selectedEnvironmentId,
    );
    const balancing = loadBalancingOf(h.queries);
    const autoOffered = offersAutoBalance(model, h.props, facts, balancing);
    // apps/web's autoEnvironmentLabel: shown in place of the machine while balancing picks it.
    const rebalancing = needsLoadBalancingOf(model, h.props, facts, balancing);
    const autoLabel = !automaticEnvironmentOf(model, h.props, facts, balancing)
      ? null
      : rebalancing && model.machineCheck === "checking"
        ? m(msg("Checking machines…"))
        : rebalancing && model.machineCheck === "failed"
          ? m(msg("Auto balance unavailable"))
          : m(msg("Auto balance"));
    const addTargets = addProjectTargetsOf(
      h.props,
      project,
      environmentOptions,
      Option.getOrElse(AsyncResult.value(h.queries.cloneAccess), () => []),
    );
    // A project on one machine still gets the picker when it can be added to another. Saved keys'
    // files keep the draft on its machine (apps/web's machineLocked).
    const canPickEnvironment =
      model.composerHasSavedKeys !== true &&
      (environmentOptions.length > 1 || addTargets.length > 0);
    // apps/web's shouldShowEnvironmentIndicator: a choice, or a machine other than this one.
    const showEnvironmentIndicator =
      canPickEnvironment || (activeOption !== undefined && !activeOption.isPrimary);
    const resolved = resolveModel(model, h.props, facts, h.reads.now);
    // With no model to offer, the composer still needs a provider; nothing can be sent.
    const provider = resolved?.provider ?? DEV_REPLAY_PROVIDER;
    const modelSlug = resolved?.model ?? "";
    const primaryKey = modelKey(provider, modelSlug);
    const runtimeModes = runtimeModesOf(facts, resolved === null ? [] : [resolved, ...extraModels]);
    const runtimeMode = compatibleRuntimeMode(runtimeModeOf(model, facts, project), runtimeModes);
    // Reading and approving the worktree commands is part of the send, so it shows as sending.
    const launching =
      h.isRunning(LaunchThreads) || model.pendingLaunch !== null || model.heldSend !== null;
    const fileCopy = h.reads.fileCopy;
    const copyingFiles = fileCopy !== null && fileCopy.failures === null;
    const fileCopyFailure =
      fileCopy?.failures == null
        ? null
        : { failures: fileCopy.failures, targetLabel: fileCopy.targetLabel };
    const isRepo = isRepoOf(h.queries);
    const repositories = repositoriesOf(h.queries.repositories);
    const workspaces = offersWorkspaceModes(
      model,
      project,
      h.queries,
      repositories.tracksGitRepositories,
    );
    const envMode = extraModels.length > 0 ? "worktree" : model.envMode;
    const startsNewWorktree = envMode === "worktree" && model.worktreePath === null;
    const previous = model.previousWorktree;
    const branch =
      envMode === "previous"
        ? (model.selectedBranch ?? previous?.branch ?? null)
        : (model.selectedBranch ??
          (needsDefaultWorktreeBase(model, project, facts, h.queries)
            ? defaultWorktreeBaseOf(model, project)
            : null) ??
          currentRef(h.queries));
    const branchQuery = model.branchQuery.trim();
    const sanitizedBranchQuery = sanitizeNewRefName(branchQuery);
    const refsLoading = project !== undefined && listedRefsOf(model, project) === null;
    const refsTotal = model.refsTotal;
    const refsStatus = model.refsLoadingMore
      ? m(msg("Loading more refs..."))
      : model.refsFailed
        ? m(msg("Could not load refs."))
        : !refsLoading && model.refsNextCursor !== null && refsTotal !== null
          ? m(
              msg`${plural({ total: refsTotal }, { one: part`Showing ${{ shown: model.refs.length }} of ${{ total: refsTotal }} refs`, other: part`Showing ${{ shown: model.refs.length }} of ${{ total: refsTotal }} refs` })}`,
            )
          : null;
    const branchMatches =
      branchQuery.length === 0
        ? model.refs
        : model.refs.filter(
            (ref) =>
              refSearchMatches(ref.name, branchQuery) ||
              (sanitizedBranchQuery.length > 0 && refSearchMatches(ref.name, sanitizedBranchQuery)),
          );
    // apps/web offers a new ref while picking the checkout's branch, not a worktree's base.
    const newRefName = sanitizeNewRefName(branchQuery);
    const offersNewRef =
      envMode === "local" &&
      branchQuery.length > 0 &&
      newRefName.length > 0 &&
      !model.refs.some((ref) => ref.name === newRefName);
    const selectedRef = model.refs.find((ref) => ref.name === branch);
    const sourceControlProvider = checkoutStatusOf(h.queries)?.sourceControlProvider ?? null;
    // apps/web's checkoutPullRequestItemValue: a pull request reference typed into the search.
    const pullRequestReference =
      h.queries.sourceControlWrite !== undefined &&
      (Option.getOrNull(AsyncResult.value(h.queries.sourceControlWrite))?.includes(
        model.selectedEnvironmentId,
      ) ??
        false)
        ? parsePullRequestReference(branchQuery)
        : null;
    const pickerEvents = (picker: typeof model.picker) => ({
      onOpen: () => NewThreadMessage.RequestedOpenPicker({ picker }),
      onClose: () => NewThreadMessage.RequestedClosePicker(),
    });

    const rows = pickableProjects(h.props.projects, {
      scratchRootFor: (environmentId) =>
        environmentId === model.selectedEnvironmentId ? facts.scratchRoot : null,
      preferred: project ?? null,
    });
    // Rows keep the order they opened with, so a pinned row stays under the pointer.
    const rank = (row: PickableProject) => {
      const index = model.projectOrder.indexOf(row.key);
      return index === -1 ? model.projectOrder.length : index;
    };
    const orderedRows =
      model.picker === "project" ? [...rows].sort((a, b) => rank(a) - rank(b)) : rows;
    const showProjectEnvironments =
      new Set(rows.flatMap((row) => row.members.map((member) => member.environmentId))).size > 1;
    const projectQuery = model.projectQuery.trim();
    const rowMatches = orderedRows.filter((row) => comboboxContains(row.label, projectQuery));
    // apps/web's autoHighlight: the first row is highlighted until the arrows or the pointer move it.
    const pickerKeys = [
      ...rowMatches.map((row) => row.key),
      ...(projectQuery.length === 0 ? [ADD_PROJECT_ROW] : []),
    ];
    const highlightedKey =
      model.pinHighlight !== null && pickerKeys.includes(model.pinHighlight)
        ? model.pinHighlight
        : (pickerKeys[0] ?? null);
    const highlightedRow = rowMatches.find((row) => row.key === highlightedKey);
    const projectSearchKey = (press: Html.KeyPayload) => {
      // apps/web: the thread pin shortcut pins the highlighted project.
      if (highlightedRow !== undefined && isPinShortcut(press, keybindings)) {
        return NewThreadMessage.PressedPinProject({
          project: projectRefOf(highlightedRow.target),
          members: highlightedRow.members.map(projectRefOf),
          pinned: !highlightedRow.pinned,
          held: press.repeat,
        });
      }
      if (press.key === "ArrowDown" || press.key === "ArrowUp") {
        if (pickerKeys.length === 0) return undefined;
        const at = highlightedKey === null ? -1 : pickerKeys.indexOf(highlightedKey);
        const step = press.key === "ArrowDown" ? 1 : -1;
        const next = pickerKeys[(at + step + pickerKeys.length) % pickerKeys.length];
        return next === undefined
          ? undefined
          : NewThreadMessage.MovedProjectHighlight({ key: next });
      }
      if (press.key !== "Enter" || press.composing) return undefined;
      if (highlightedKey === ADD_PROJECT_ROW) return NewThreadMessage.PressedAddProject();
      return highlightedRow === undefined
        ? undefined
        : NewThreadMessage.SelectedProject({ project: projectRefOf(highlightedRow.target) });
    };
    const avatar = (target: ProjectItem) =>
      ProjectAvatar(h, {
        title: target.title,
        icon: target.icon ?? null,
        faviconUrl: model.favicons[projectKey(projectRefOf(target))] ?? null,
      });
    const machineOf = (environmentId: EnvironmentId) =>
      environments.find((env) => env.environmentId === environmentId)?.machine ?? "server";

    // apps/web's ProjectEnvironmentBadge: the other machines a row's repository is on.
    const environmentBadge = (row: PickableProject) => {
      const remote = row.members
        .filter((member) => !isPrimaryEnvironment(h.props, member.environmentId))
        .map((member) => ({
          environmentId: member.environmentId,
          label:
            member.environmentLabel ??
            environments.find((env) => env.environmentId === member.environmentId)?.label ??
            m(msg({ context: "machine location" })`Remote`),
        }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const first = remote[0];
      if (first === undefined) return null;
      const labels = [...new Set(remote.map((entry) => entry.label))].join(", ");
      const description =
        remote.length < row.members.length
          ? m(msg`Also on ${{ labels }}`)
          : m(msg`On ${{ labels }}`);
      return Tooltip.Trigger(h, {
        key: `environments:${row.key}`,
        label: description,
        clickThrough: true,
        render: (trigger) =>
          trigger(h.button.attr("type", "button"))
            .attr("tabindex", "-1")
            .attr("aria-label", description)
            .class("inline-flex shrink-0 cursor-default items-center text-muted-foreground")
            .children(MachineIcon(h, machineOf(first.environmentId), 14)),
      });
    };

    // apps/web's ProjectPinButton: a pinned row always shows its pin, others while hovered.
    const pinButton = (row: PickableProject) => {
      const action = row.pinned
        ? m(msg`Unpin ${{ name: row.label }}`)
        : m(msg`Pin ${{ name: row.label }}`);
      const keys = shortcut("thread.pin");
      return Button(h, {
        // apps/web's pin buttons take no focus from a press, which would leave the menu.
        element: h.button.on("mousedown", () => undefined, { preventDefault: "always" }),
        variant: "ghost-muted",
        size: "icon-xs",
        onPress: NewThreadMessage.PressedPinProject({
          project: projectRefOf(row.target),
          members: row.members.map(projectRefOf),
          pinned: !row.pinned,
        }),
      })
        .attr("tabindex", "-1")
        .attr("aria-hidden", "true")
        .attr("title", keys === null ? action : m(msg`${{ action }} (${{ shortcut: keys }})`))
        .class(
          "group/pin shrink-0",
          row.pinned ? "" : "opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100",
        )
        .children(
          row.pinned
            ? [
                h.span
                  .key("pin")
                  .class("inline-flex group-hover/pin:hidden")
                  .children(LucideIcon(h, Pin, { size: 14 })),
                h.span
                  .key("unpin")
                  .class("hidden group-hover/pin:inline-flex")
                  .children(LucideIcon(h, PinOff, { size: 14 })),
              ]
            : LucideIcon(h, Pin, { size: 14 }),
        );
    };

    const environmentPinButton = (env: EnvironmentOption) => {
      const action = env.pinned
        ? m(msg`Unpin ${{ name: env.label }}`)
        : m(msg`Pin ${{ name: env.label }}`);
      const keys = shortcut("thread.pin");
      return Button(h, {
        // apps/web's pin buttons take no focus from a press, which would leave the menu.
        element: h.button.on("mousedown", () => undefined, { preventDefault: "always" }),
        variant: "ghost-muted",
        size: "icon-xs",
        onPress: NewThreadMessage.PressedPinEnvironment({
          environmentId: env.environmentId,
          pinned: !env.pinned,
        }),
      })
        .attr("tabindex", "-1")
        .attr("aria-label", action)
        .attr("title", keys === null ? action : m(msg`${{ action }} (${{ shortcut: keys }})`))
        .class(
          "group/pin shrink-0",
          env.pinned ? "" : "opacity-0 group-hover/row:opacity-100 pointer-coarse:opacity-100",
        )
        .children(
          env.pinned
            ? [
                h.span
                  .key("pin")
                  .class("inline-flex group-hover/pin:hidden")
                  .children(LucideIcon(h, Pin, { size: 14 })),
                h.span
                  .key("unpin")
                  .class("hidden group-hover/pin:inline-flex")
                  .children(LucideIcon(h, PinOff, { size: 14 })),
              ]
            : LucideIcon(h, Pin, { size: 14 }),
        );
    };

    const projectRow = (row: PickableProject) => {
      const selected =
        project !== undefined &&
        row.members.some(
          (member) => member.environmentId === project.environmentId && member.id === project.id,
        );
      const highlighted = row.key === highlightedKey;
      return (
        h.div
          .key(row.key)
          .attr("role", "none")
          .attr("data-highlighted", highlighted ? "" : undefined)
          .class(
            "group/row flex w-full min-w-0 items-center gap-1 rounded-sm pe-1",
            highlighted ? "bg-accent" : "",
          )
          .on("pointerenter", () => NewThreadMessage.HighlightedPickerRow({ value: row.key }))
          // The focused row is the highlighted one: the thread pin shortcut pins it.
          .on(
            "keydown",
            (press) =>
              isPinShortcut(press, keybindings)
                ? NewThreadMessage.PressedPinProject({
                    project: projectRefOf(row.target),
                    members: row.members.map(projectRefOf),
                    pinned: !row.pinned,
                    held: press.repeat,
                  })
                : undefined,
            { preventDefault: true },
          )
          .children(
            Button(h, {
              variant: "ghost",
              size: "sm",
              align: "start",
              gap: "md",
              weight: "normal",
              onPress: NewThreadMessage.SelectedProject({
                project: projectRefOf(row.target),
              }),
            })
              .attr("id", projectRowId(row.key))
              .attr("role", "option")
              .attr("aria-selected", selected ? "true" : "false")
              .attr("aria-label", row.label)
              .class("min-w-0 flex-1")
              .children(avatar(row.target), h.span.class("truncate").children(row.label)),
            pinButton(row),
            showProjectEnvironments && environmentBadge(row),
          )
      );
    };
    const addProjectRow = () =>
      Button(h, {
        variant: "ghost",
        size: "sm",
        align: "start",
        gap: "md",
        weight: "normal",
        onPress: NewThreadMessage.PressedAddProject(),
      })
        .key("add-project")
        .attr("id", projectRowId(ADD_PROJECT_ROW))
        .attr("role", "option")
        .attr("data-highlighted", highlightedKey === ADD_PROJECT_ROW ? "" : undefined)
        .class("w-full", highlightedKey === ADD_PROJECT_ROW ? "bg-accent" : "")
        .on("pointerenter", () => NewThreadMessage.HighlightedPickerRow({ value: ADD_PROJECT_ROW }))
        .children(LucideIcon(h, FolderPlus, { size: 14 }), h.span.children(m(msg("Add project"))));
    const highlightedIndex = highlightedKey === null ? -1 : pickerKeys.indexOf(highlightedKey);
    const projectTriggerLabel = scratchDraft
      ? m(msg("No project"))
      : (projectTitle ?? m(msg("Choose a project")));
    const projectPicker = Popover.Root(h, {
      key: "project",
      props: { open: model.picker === "project", side: "bottom", align: "center" },
      onEmit: Popover.events(h, pickerEvents("project")),
      view: (popover) => {
        const trigger = popover
          .trigger({ element: h.button.attr("type", "button") })
          .ref(ProjectTriggerRef)
          .attr("data-draft-project-trigger", "")
          .class(
            inlineButtonClass({ tone: "picker" }),
            "pointer-events-auto min-w-0 max-w-full align-baseline",
          )
          .children(
            h.span
              .attr("aria-label", projectTriggerLabel)
              .attr("dir", textDirection(projectTriggerLabel))
              .class("block min-w-0 truncate text-left")
              .children(projectTriggerLabel),
          );
        return h.span.class("inline-flex min-w-0 max-w-full").children(
          project !== undefined && !scratchDraft
            ? Tooltip.Trigger(h, {
                key: "project-name",
                label: h.span
                  .attr("dir", textDirection(projectTitle ?? project.title))
                  .children(projectTitle ?? project.title),
                side: "top",
                render: (tooltip) => tooltip(trigger),
              })
            : trigger,
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "w-72",
            children: [
              h.div.class("border-b border-border p-1.5").children(
                Input(h, {
                  value: model.projectQuery,
                  size: "sm",
                  onUpdate: (query) => NewThreadMessage.UpdatedProjectQuery({ query }),
                })
                  .attr("type", "search")
                  .attr("role", "combobox")
                  .attr("aria-expanded", "true")
                  .attr(
                    "aria-activedescendant",
                    highlightedKey === null ? undefined : projectRowId(highlightedKey),
                  )
                  .attr("aria-label", m(msg("Search projects")))
                  .attr("placeholder", m(msg("Search projects...")))
                  .attr("autofocus", "")
                  .on("keydown", projectSearchKey, { preventDefault: true }),
              ),
              rowMatches.length === 0 && projectQuery.length > 0
                ? h.div
                    .class("px-3 py-2.5 text-xs text-muted-foreground")
                    .children(m(msg("No matching projects.")))
                : null,
              // As apps/web's VirtualizedComboboxList: only the rows near the visible ones render,
              // so a key press with a thousand projects redraws a screenful.
              VirtualList.Root(h, {
                key: "project-rows",
                props: {
                  keys: pickerKeys,
                  itemSize: 32,
                  initialCount: 12,
                  overscan: 6,
                  ...(highlightedIndex >= 0
                    ? { keepRange: [highlightedIndex, highlightedIndex + 1] }
                    : {}),
                  scrollTo:
                    model.projectScrollKey !== null && pickerKeys.includes(model.projectScrollKey)
                      ? {
                          target: VirtualList.ScrollTarget.Key({ key: model.projectScrollKey }),
                          align: "nearest",
                          id: model.projectScrollKey,
                        }
                      : {
                          target: VirtualList.ScrollTarget.Offset({ offset: 0 }),
                          id: `query:${projectQuery}`,
                        },
                },
                view: (virtualList) =>
                  VirtualList.Viewport(h, virtualList)
                    .class("max-h-64 p-1")
                    .children(
                      VirtualList.List(h, virtualList)
                        .attr("role", "listbox")
                        .attr("aria-label", m(msg("Projects")))
                        .children(
                          virtualList.items.map((index) => {
                            const row = rowMatches[index];
                            return virtualList.item({
                              element:
                                row === undefined
                                  ? h.div
                                      .key(ADD_PROJECT_ROW)
                                      .attr("role", "none")
                                      .children(addProjectRow())
                                  : projectRow(row),
                              index,
                            });
                          }),
                        ),
                    ),
              }),
            ],
          }),
        );
      },
    });

    // apps/web's ComposerContextLabel: once the labels stop fitting, the strip
    // (`CollapseContextStripLabels`) keeps only its controls' icons.
    const stripLabel = (text: string, dir?: TextDirection) =>
      h.span
        .attr("data-composer-label", "")
        .class("min-w-0 max-w-[240px] group-data-[compact]/composer-context:max-w-0")
        .children(
          h.span
            .attr("data-composer-label-motion", "")
            .class(
              "block w-full min-w-0 max-w-[240px] truncate transition-opacity duration-180 ease-drawer motion-reduce:transition-none group-data-[compact]/composer-context:opacity-0",
            )
            .attr("dir", dir)
            .children(text),
        );

    // apps/web's locked strip rows: not a picker, but still named in a tooltip.
    const lockedRow = (
      key: string,
      tip: string,
      icon: View.Content<NewThreadMessage>,
      label: string,
    ) =>
      Tooltip.Trigger(h, {
        key,
        label: tip,
        render: (tooltip) =>
          tooltip(h.button.attr("type", "button"))
            .class(LOCKED_ROW)
            .children(icon, stripLabel(label)),
      });

    const environmentLabel =
      autoLabel ?? activeOption?.label ?? environment?.label ?? m(msg("Run on"));
    const machineLabel =
      autoLabel === null ? (activeOption?.label ?? environment?.label) : undefined;
    const environmentDir = machineLabel === undefined ? undefined : textDirection(machineLabel);
    const environmentIcon =
      autoLabel === null
        ? MachineIcon(h, activeOption?.machine ?? "server", 12)
        : LucideIcon(h, Scale, { size: 12 }).attr("aria-hidden", "true");
    // Action values can't collide with server-minted environment ids.
    const AUTO_VALUE = "action:auto";
    const ADD_MACHINE_VALUE = "action:add-machine";
    const autoItem = (menu: Parameters<typeof Menu.RadioItem>[1]) =>
      Menu.RadioItem(h, menu, { value: AUTO_VALUE, closeOnClick: true })
        .key(AUTO_VALUE)
        .attr("aria-label", autoLabel ?? m(msg("Auto balance")))
        .children(
          h.span
            .class("col-start-2 flex min-w-0 items-center gap-1.5")
            .children(
              LucideIcon(h, Scale, { size: 12 }).attr("aria-hidden", "true"),
              h.span.class("min-w-0 truncate").children(autoLabel ?? m(msg("Auto balance"))),
            ),
        );
    const machineItems = [
      ...(autoOffered
        ? [
            {
              value: AUTO_VALUE,
              label: autoLabel ?? m(msg("Auto balance")),
              checked: autoLabel !== null,
            },
          ]
        : []),
      ...environmentOptions.map((env) => ({
        value: env.environmentId,
        label: env.label,
        checked: autoLabel === null && env.environmentId === model.selectedEnvironmentId,
      })),
    ];
    const pickedMachine = (value: string): NewThreadMessage | undefined => {
      if (value === AUTO_VALUE) return NewThreadMessage.PickedAutoEnvironment();
      if (value === ADD_MACHINE_VALUE) {
        return NewThreadMessage.PickedAddToMachine({ targetEnvironmentId: null });
      }
      const picked = environmentOptions.find((env) => env.environmentId === value);
      return picked === undefined
        ? undefined
        : NewThreadMessage.SelectedEnvironment({ environmentId: picked.environmentId });
    };
    // apps/web's handleHighlightedPinKeyDown: the thread pin shortcut pins the highlighted machine.
    const pinHighlightedMachine = PinShortcutPressed({ keybindings }).pipe(
      Mount.map(() => {
        const env = environmentOptions.find(
          (option) => option.environmentId === model.pinHighlight,
        );
        return env === undefined
          ? Component.noop
          : NewThreadMessage.PressedPinEnvironment({
              environmentId: env.environmentId,
              pinned: !env.pinned,
            });
      }),
    );
    // apps/web's RunContextSelector rows: pinned machines first, a separator, and a pin per row.
    // The pin sits beside the item, so pressing it does not pick the machine.
    const machineRows = (
      menu: Parameters<typeof Menu.RadioItem>[1] & Parameters<typeof Menu.Separator>[1],
    ) =>
      environmentOptions.map((env, index) =>
        h.div
          .key(env.environmentId)
          .attr("role", "none")
          .class("group/row flex min-w-0 flex-col")
          .children(
            isPinnedSectionBoundary(environmentOptions, index, (option) => option.pinned)
              ? Menu.Separator(h, menu)
              : null,
            h.div
              .attr("role", "none")
              .class("flex min-w-0 items-center gap-1")
              .children(
                Menu.RadioItem(h, menu, { value: env.environmentId, closeOnClick: true })
                  .attr("aria-label", env.label)
                  .class("min-w-0 flex-1")
                  .children(
                    h.span
                      .class("col-start-2 flex min-w-0 items-center gap-1.5")
                      .children(
                        MachineIcon(h, env.machine, 12),
                        h.span
                          .class("min-w-0 flex-1 truncate")
                          .attr("dir", textDirection(env.label))
                          .children(env.label),
                      ),
                  ),
                environmentPinButton(env),
              ),
          ),
      );
    const environmentControl = canPickEnvironment
      ? Menu.Root(h, {
          key: "environment",
          props: {
            open: model.picker === "environment",
            side: "top",
            align: "start",
            items: [
              ...machineItems,
              ...(addTargets.length > 0
                ? [{ value: ADD_MACHINE_VALUE, label: m(msg("Add to another machine")) }]
                : []),
            ],
          },
          onEmit: Menu.events(h, {
            ...pickerEvents("environment"),
            onPick: pickedMachine,
            onHighlight: (value) => NewThreadMessage.HighlightedPickerRow({ value }),
          }),
          view: (menu) =>
            h.span.class("inline-flex min-w-0 max-w-full").children(
              Tooltip.Trigger(h, {
                key: "environment-tip",
                label: withShortcut(environmentLabel, "composer.host"),
                control: menu
                  .trigger({ element: h.button.attr("type", "button") })
                  .attr("aria-label", m(msg("Run on")))
                  .class(STRIP_CONTROL, "min-w-0 max-w-full")
                  .children(environmentIcon, stripLabel(environmentLabel, environmentDir)),
              }),
              Menu.Popup(h, menu)
                .attr("aria-label", m(msg("Run on")))
                .children(
                  menu
                    .group({ element: h.div, group: "run-on" })
                    .onMount(pinHighlightedMachine)
                    .children(
                      Menu.GroupLabel(h, menu, { group: "run-on" }).children(m(msg("Run on"))),
                      menu
                        .radioGroup(h.div)
                        .children(autoOffered && autoItem(menu), machineRows(menu)),
                      addTargets.length > 0 &&
                        Menu.Item(h, menu, { value: ADD_MACHINE_VALUE, closeOnClick: true })
                          .key(ADD_MACHINE_VALUE)
                          .children(
                            h.span
                              .class(ADD_TO_MACHINE_LABEL)
                              .children(
                                LucideIcon(h, Plus, { size: 12 }).attr("aria-hidden", "true"),
                                m(msg("Add to another machine")),
                              ),
                          ),
                    ),
                ),
            ),
        })
      : lockedRow("environment-locked", environmentLabel, environmentIcon, environmentLabel);

    const workspaceModes: ReadonlyArray<EnvMode> =
      previous === null ? ["local", "worktree"] : ["local", "worktree", "previous"];
    const workspaceIcon = (mode: EnvMode) =>
      LucideIcon(h, mode === "worktree" ? FolderGit2 : mode === "previous" ? FolderGit : Folder, {
        size: 12,
      });
    // The previous worktree is the draft's checkout once chosen, as apps/web names it.
    const workspaceLabel = (mode: EnvMode) =>
      m(
        mode === "worktree"
          ? NEW_WORKTREE
          : mode === "previous" || model.worktreePath !== null
            ? CURRENT_WORKTREE
            : CURRENT_CHECKOUT,
      );
    const workspaceControl =
      extraModels.length > 0
        ? lockedRow(
            "workspace-locked",
            m(msg("Each model starts in its own worktree.")),
            LucideIcon(h, FolderGit2, { size: 12 }),
            m(NEW_WORKTREE),
          )
        : Menu.Root(h, {
            key: "workspace",
            props: {
              open: model.picker === "workspace",
              side: "top",
              align: "start",
              items: workspaceModes.map((mode) => ({
                value: mode,
                label:
                  mode === "previous" && previous !== null
                    ? previous.branch
                      ? m(msg`Previous worktree (${{ branch: previous.branch }})`)
                      : m(msg("Previous worktree"))
                    : workspaceLabel(mode),
                checked: envMode === mode,
              })),
            },
            onEmit: Menu.events(h, {
              ...pickerEvents("workspace"),
              onPick: (value) =>
                NewThreadMessage.SelectedEnvMode({
                  envMode: value === "worktree" || value === "previous" ? value : "local",
                }),
            }),
            view: (menu) =>
              h.span.class("inline-flex min-w-0 shrink").children(
                Tooltip.Trigger(h, {
                  key: "workspace-tip",
                  label: withShortcut(workspaceLabel(envMode), "composer.workspace"),
                  control: menu
                    .trigger({ element: h.button.attr("type", "button") })
                    .attr("aria-label", m(msg("Workspace")))
                    .class(STRIP_CONTROL, "min-w-0 shrink")
                    .children(workspaceIcon(envMode), stripLabel(workspaceLabel(envMode))),
                }),
                Menu.Popup(h, menu)
                  .attr("aria-label", m(msg("Workspace")))
                  .class(previous === null ? "" : "w-[min(21rem,calc(100vw-2rem))]")
                  .children(
                    menu.group({ element: h.div, group: "workspace" }).children(
                      Menu.GroupLabel(h, menu, { group: "workspace" }).children(
                        m(msg("Workspace")),
                      ),
                      menu.radioGroup(h.div).children(
                        workspaceModes.map((mode) =>
                          mode === "previous" && previous !== null
                            ? Menu.RadioItem(h, menu, { value: mode, closeOnClick: true })
                                .key(mode)
                                .attr("aria-label", m(msg("Previous worktree")))
                                .children(
                                  // apps/web's PreviousWorktreeItemContent.
                                  h.span
                                    .class("col-start-2 flex min-w-0 items-start gap-1.5")
                                    .children(
                                      h.span
                                        .class("mt-1 inline-flex")
                                        .children(LucideIcon(h, History, { size: 12 })),
                                      h.span
                                        .class("flex min-w-0 flex-col")
                                        .children(
                                          h.span.children(m(msg("Previous worktree"))),
                                          previous.branch &&
                                            h.span
                                              .class("truncate text-xs text-muted-foreground")
                                              .children(previous.branch),
                                        ),
                                    ),
                                )
                            : Menu.RadioItem(h, menu, { value: mode, closeOnClick: true })
                                .key(mode)
                                .attr("aria-label", workspaceLabel(mode))
                                .children(
                                  h.span
                                    .class("col-start-2 flex min-w-0 items-center gap-1.5")
                                    .children(
                                      workspaceIcon(mode === "previous" ? "local" : mode),
                                      h.span
                                        .class("min-w-0 truncate")
                                        .children(workspaceLabel(mode)),
                                    ),
                                ),
                        ),
                      ),
                    ),
                  ),
              ),
          });

    // apps/web's RunContextSelector: below @xl the machine and workspace pickers are one menu.
    const forcedWorktree = extraModels.length > 0;
    const runContextLabel = showEnvironmentIndicator
      ? environmentLabel
      : m(forcedWorktree ? NEW_WORKTREE : workspaceLabel(envMode));
    const runContextControl = Menu.Root(h, {
      key: "run-context",
      props: {
        open: model.picker === "run-context" || model.picker === "add-machine",
        side: "top",
        align: "start",
        items: [
          ...(canPickEnvironment ? machineItems : []),
          ...(addTargets.length > 0
            ? [{ value: ADD_MACHINE_VALUE, label: m(msg("Add to another machine")) }]
            : []),
          ...workspaceModes.map((mode) => ({
            value: mode,
            label: mode === "previous" ? m(msg("Previous worktree")) : workspaceLabel(mode),
            checked: envMode === mode,
            ...(mode === "local" && forcedWorktree ? { disabled: true } : {}),
          })),
        ],
      },
      onEmit: Menu.events(h, {
        ...pickerEvents("run-context"),
        onHighlight: (value) => NewThreadMessage.HighlightedPickerRow({ value }),
        onPick: (value) => {
          if (value === ADD_MACHINE_VALUE) return undefined;
          const machine = pickedMachine(value);
          if (machine !== undefined) return machine;
          return NewThreadMessage.SelectedEnvMode({
            envMode: value === "worktree" || value === "previous" ? value : "local",
          });
        },
      }),
      view: (menu) =>
        h.span.class("inline-flex min-w-0 max-w-[48%] flex-initial").children(
          Tooltip.Trigger(h, {
            key: "run-context-tip",
            label: runContextLabel,
            control: menu
              .trigger({ element: h.button.attr("type", "button") })
              .class(STRIP_CONTROL, "min-w-0 max-w-full justify-start")
              .children(
                showEnvironmentIndicator
                  ? environmentIcon
                  : workspaceIcon(forcedWorktree ? "worktree" : envMode),
                stripLabel(runContextLabel),
              ),
          }),
          Menu.Popup(h, menu)
            .class(previous === null ? "" : "w-[min(21rem,calc(100vw-2rem))]")
            .children(
              canPickEnvironment &&
                menu
                  .group({ element: h.div, group: "run-context-machine" })
                  .onMount(pinHighlightedMachine)
                  .children(
                    Menu.GroupLabel(h, menu, { group: "run-context-machine" }).children(
                      m(msg("Run on")),
                    ),
                    menu
                      .radioGroup(h.div)
                      .children(autoOffered && autoItem(menu), machineRows(menu)),
                    // apps/web's "Add to another machine" submenu, one item per machine.
                    addTargets.length > 0 &&
                      Menu.Root(h, {
                        key: "add-machine-submenu",
                        props: {
                          open: model.picker === "add-machine",
                          items: addTargets.map((target) => ({
                            value: target.environmentId,
                            label: target.label,
                          })),
                          parentItem: ADD_MACHINE_VALUE,
                        },
                        onEmit: Menu.events(h, {
                          onOpen: () =>
                            NewThreadMessage.RequestedOpenPicker({ picker: "add-machine" }),
                          onClose: () =>
                            NewThreadMessage.RequestedOpenPicker({ picker: "run-context" }),
                          onPick: (value) => {
                            const target = addTargets.find(
                              (entry) => entry.environmentId === value,
                            );
                            return target === undefined
                              ? undefined
                              : NewThreadMessage.PickedAddToMachine({
                                  targetEnvironmentId: target.environmentId,
                                });
                          },
                        }),
                        view: (submenu) =>
                          h.div.class("contents").children(
                            Menu.SubmenuTrigger(h, menu, submenu, {
                              value: ADD_MACHINE_VALUE,
                              onOpen: NewThreadMessage.RequestedOpenPicker({
                                picker: "add-machine",
                              }),
                            }).children(
                              h.span
                                .class(ADD_TO_MACHINE_LABEL)
                                .children(
                                  LucideIcon(h, Plus, { size: 12 }).attr("aria-hidden", "true"),
                                  h.span
                                    .class("min-w-0 truncate")
                                    .children(m(msg("Add to another machine"))),
                                ),
                              Menu.SubmenuChevron(h),
                            ),
                            Menu.Popup(h, submenu).children(
                              addTargets.map((target) =>
                                Menu.Item(h, submenu, { value: target.environmentId })
                                  .key(target.environmentId)
                                  .children(
                                    h.span
                                      .class("flex min-w-0 items-center gap-1.5")
                                      .children(
                                        MachineIcon(h, target.machine, 12),
                                        h.span.class("min-w-0 truncate").children(target.label),
                                      ),
                                  ),
                              ),
                            ),
                          ),
                      }),
                  ),
              canPickEnvironment && Menu.Separator(h, menu),
              menu.group({ element: h.div, group: "run-context-workspace" }).children(
                Menu.GroupLabel(h, menu, { group: "run-context-workspace" }).children(
                  m(msg("Workspace")),
                ),
                menu.radioGroup(h.div).children(
                  workspaceModes.map((mode) =>
                    Menu.RadioItem(h, menu, { value: mode, closeOnClick: true })
                      .key(mode)
                      .attr(
                        "aria-label",
                        mode === "previous" ? m(msg("Previous worktree")) : workspaceLabel(mode),
                      )
                      .children(
                        mode === "previous" && previous !== null
                          ? h.span
                              .class("col-start-2 flex min-w-0 items-start gap-1.5")
                              .children(
                                h.span
                                  .class("mt-1 inline-flex")
                                  .children(LucideIcon(h, History, { size: 12 })),
                                h.span
                                  .class("flex min-w-0 flex-col")
                                  .children(
                                    h.span.children(m(msg("Previous worktree"))),
                                    previous.branch &&
                                      h.span
                                        .class("truncate text-xs text-muted-foreground")
                                        .children(previous.branch),
                                  ),
                              )
                          : h.span
                              .class("col-start-2 flex min-w-0 items-center gap-1.5")
                              .children(
                                workspaceIcon(mode === "previous" ? "local" : mode),
                                h.span.class("min-w-0 truncate").children(workspaceLabel(mode)),
                              ),
                      ),
                  ),
                ),
              ),
            ),
        ),
    });

    // apps/web's branch context menu, on the trigger and each listed ref.
    const branchContextMenu =
      (name: string | null) =>
      ({ x, y }: { readonly x: number; readonly y: number }) =>
        name === null ? undefined : NewThreadMessage.RightClickedBranch({ branch: name, x, y });
    const branchMenu =
      model.branchMenu !== null &&
      Menu.Root(h, {
        key: "branch-menu",
        props: {
          open: true,
          items: [{ value: "copy-branch-name", label: m(msg("Copy branch name")) }],
          anchor: { x: model.branchMenu.x, y: model.branchMenu.y, width: 0, height: 0 },
          sideOffset: 0,
          side: "bottom",
          align: "start",
        },
        onEmit: Menu.events(h, {
          onClose: () => NewThreadMessage.DismissedBranchMenu(),
          onPick: () =>
            model.branchMenu === null
              ? undefined
              : NewThreadMessage.PickedCopyBranchName({ branch: model.branchMenu.branch }),
        }),
        view: (menu) =>
          ContextMenu.Popup(h, menu).children(
            Menu.Item(h, menu, { value: "copy-branch-name" }).children(
              LucideIcon(h, Copy, { size: 16 }),
              m(msg("Copy branch name")),
            ),
          ),
      });

    // apps/web's resolveBranchTriggerLabel.
    const branchLabel =
      branch === null
        ? m(msg("Select ref"))
        : !startsNewWorktree
          ? branch
          : model.startFromOrigin && selectedRef?.isRemote === false
            ? m(msg`From ${{ branch }} (remote)`)
            : m(msg`From ${{ branch }}`);
    const branchPicker = Popover.Root(h, {
      key: "branch",
      props: { open: model.picker === "branch", side: "top", align: "end" },
      onEmit: Popover.events(h, pickerEvents("branch")),
      view: (popover) =>
        h.span.class("inline-flex min-w-0").children(
          popover
            .trigger({ element: h.button.attr("type", "button") })
            .attr("aria-label", m(msg`Branch: ${{ branch: branchLabel }}`))
            .attr("disabled", h.isRunning(CreateRef) ? "" : undefined)
            .on("contextmenu", branchContextMenu(branch), { preventDefault: true })
            .class(STRIP_CONTROL, "min-w-0")
            .children(LucideIcon(h, GitBranch, { size: 12 }), stripLabel(branchLabel)),
          Popover.Content(h, popover, {
            padding: "none",
            popupClass: "flex w-80 flex-col",
            children: [
              h.div.class("flex items-center gap-2 border-b border-border p-1.5").children(
                Input(h, {
                  value: model.branchQuery,
                  size: "sm",
                  onUpdate: (query) => NewThreadMessage.UpdatedBranchQuery({ query }),
                })
                  .attr("type", "search")
                  .attr("dir", "ltr")
                  .attr("aria-label", m(msg("Search refs...")))
                  .attr("placeholder", m(msg("Search refs...")))
                  .attr("autofocus", ""),
                (refsLoading || model.refsLoadingMore) &&
                  Spinner(h, { size: 14, tone: "muted", resolve: m }),
              ),
              h.div
                .class("scrollbar-gutter-stable flex max-h-56 flex-col overflow-y-auto p-1")
                .children(
                  pullRequestReference !== null &&
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      align: "start",
                      weight: "normal",
                      onPress: NewThreadMessage.PressedCheckoutPullRequest({
                        reference: pullRequestReference,
                      }),
                    })
                      .key("checkout-pull-request")
                      .class("my-1 h-auto w-full py-1")
                      .children(
                        h.span
                          .class("inline-flex size-3.5 shrink-0 items-center justify-center")
                          .children(
                            SourceControlIconImage(h, {
                              kind: sourceControlClients.get(sourceControlProvider?.kind).kind,
                              isProvider: true,
                            }),
                          ),
                        h.span.class("flex min-w-0 flex-col items-start").children(
                          h.span.class("truncate font-medium").children(
                            m(
                              msg`Checkout ${select(
                                { term: changeRequestTerm(sourceControlProvider?.kind) },
                                {
                                  mr: "merge request",
                                  cr: "change request",
                                  other: "pull request",
                                },
                              )}`,
                            ),
                          ),
                          h.span
                            .class("truncate text-xs text-muted-foreground")
                            .children(pullRequestReference),
                        ),
                      ),
                  branchMatches.length === 0 && !offersNewRef && pullRequestReference === null
                    ? h.div
                        .class("px-2 py-1.5 text-xs text-muted-foreground")
                        .children(
                          refsLoading ? m(msg("Loading refs...")) : m(msg("No refs found.")),
                        )
                    : branchMatches.map((ref) =>
                        Button(h, {
                          variant: "ghost",
                          size: "sm",
                          align: "start",
                          weight: "normal",
                          onPress: NewThreadMessage.PickedBranch({ branch: ref.name }),
                        })
                          .key(ref.name)
                          .on("contextmenu", branchContextMenu(ref.name), {
                            preventDefault: true,
                          })
                          .class("w-full", ref.name === branch ? "bg-accent" : "")
                          .children(
                            h.span.class("truncate").children(ref.name),
                            (() => {
                              // apps/web's BranchPicker badge.
                              const badge = ref.current
                                ? m(
                                    msg({
                                      context: "git ref badge, the checked-out branch",
                                    })`current`,
                                  )
                                : ref.worktreePath !== null &&
                                    ref.worktreePath !== project?.workspaceRoot
                                  ? m(
                                      msg({
                                        context: "git ref badge, checked out in another worktree",
                                      })`worktree`,
                                    )
                                  : ref.isRemote
                                    ? m(msg({ context: "git ref badge, a remote branch" })`remote`)
                                    : ref.isDefault
                                      ? m(
                                          msg({
                                            context: "git ref badge, the default branch",
                                          })`default`,
                                        )
                                      : null;
                              return (
                                badge !== null &&
                                h.span
                                  .class("ms-auto text-xs text-muted-foreground")
                                  .children(badge)
                              );
                            })(),
                          ),
                      ),
                  offersNewRef &&
                    Button(h, {
                      variant: "ghost",
                      size: "sm",
                      align: "start",
                      weight: "normal",
                      onPress: NewThreadMessage.PressedCreateRef({ name: newRefName }),
                    })
                      .key("create-ref")
                      .class("w-full")
                      .children(
                        h.span
                          .class("truncate")
                          .children(m(msg`Create new ref "${{ name: newRefName }}"`)),
                      ),
                  model.refsNextCursor !== null &&
                    !model.refsLoadingMore &&
                    !refsLoading &&
                    h.div
                      .key("refs-end")
                      .attr("aria-hidden", "true")
                      .class("h-px shrink-0")
                      .onMount(
                        ObserveRefsEnd({}).pipe(Mount.map(() => NewThreadMessage.ReachedRefsEnd())),
                      ),
                ),
              // apps/web's branch picker status: loading more, a failed page, or how many show.
              refsStatus !== null &&
                h.div
                  .attr("role", "status")
                  .class("px-3 pb-2 text-xs text-muted-foreground")
                  .children(refsStatus),
              startsNewWorktree &&
                h.label
                  .class(
                    "flex cursor-pointer items-center justify-between gap-3 border-t border-border/60 px-3 py-2 text-xs",
                  )
                  .children(
                    h.span
                      .class("flex min-w-0 items-center gap-1.5 font-medium text-muted-foreground")
                      .children(
                        LucideIcon(h, RefreshCw, { size: 12 }).attr("class", "size-3 shrink-0"),
                        h.span.class("truncate").children(m(msg("Start from remote"))),
                      ),
                    Tooltip.Trigger(h, {
                      key: "start-from-remote-tip",
                      label: m(
                        msg(
                          "Uses the latest commit of the base branch’s tracked remote branch, even if its name differs. Otherwise uses the same-named branch on origin. Uses your local branch if that remote branch is missing.",
                        ),
                      ),
                      popupClass: "max-w-72",
                      render: (trigger) =>
                        Switch(h, {
                          checked: model.startFromOrigin,
                          size: "sm",
                          label: m(msg("Start worktree from remote")),
                          onCheckedChange: (startFromOrigin) =>
                            NewThreadMessage.ToggledStartFromOrigin({ startFromOrigin }),
                          element: trigger(h.button),
                        }),
                    }),
                  ),
            ],
          }),
        ),
    });

    const repositorySelectionNow = repositorySelection(model, project, repositories, m);
    const repositoryChoices = repositories.choices;
    const repositoriesControl =
      project !== undefined &&
      startsNewWorktree &&
      repositoryChoices !== null &&
      repositoryChoices.length > 0 &&
      WorktreeRepositoriesControl(h, {
        m,
        triggerClass: STRIP_CONTROL,
        open: model.picker === "repositories",
        choices: repositoryChoices,
        selection: repositorySelectionNow,
        chosen:
          (model.worktreeRepositories ?? rememberedFor(model, project).repositories) !== undefined,
        filter: model.repositoryFilter,
        baseBranch: isRepo ? null : rememberedFor(model, project).baseBranch,
        onOpen: NewThreadMessage.RequestedOpenPicker({ picker: "repositories" }),
        onClose: NewThreadMessage.RequestedClosePicker(),
        onFilter: (filter) => NewThreadMessage.UpdatedRepositoryFilter({ filter }),
        onChoose: (paths) =>
          NewThreadMessage.ChoseWorktreeRepositories({ repositories: [...paths] }),
        onBaseBranch: (branch) => NewThreadMessage.UpdatedWorktreeBaseBranch({ branch }),
      });
    const plainBaseBranch = rememberedFor(model, project).baseBranch;

    const runtimeLabel = m(RUNTIME_MODE_CONFIG[runtimeMode].label);
    const permissionsMenu = Menu.Root(h, {
      key: "permissions",
      props: {
        open: model.picker === "permissions",
        side: "top",
        align: "end",
        items: permissionItems(m, runtimeModes, runtimeMode),
      },
      onEmit: Menu.events(h, {
        ...pickerEvents("permissions"),
        onPick: (value) =>
          isRuntimeModeValue(value)
            ? NewThreadMessage.SelectedComposerRuntimeMode({ runtimeMode: value })
            : undefined,
      }),
      view: (menu) =>
        h.span.class("ms-auto inline-flex min-w-0 shrink-0").children(
          Tooltip.Trigger(h, {
            key: "permissions-tip",
            label: withShortcut(m(msg("Permissions")), "composer.mode"),
            control: menu
              .trigger({ element: h.button.attr("type", "button") })
              .attr("aria-label", m(msg`Permissions: ${{ label: runtimeLabel }}`))
              .class(STRIP_CONTROL)
              .children(RuntimeModeIcon(h, runtimeMode, 12), stripLabel(runtimeLabel)),
          }),
          Menu.Popup(h, menu).children(
            PermissionsSection(h, menu, { m, mode: runtimeMode, modes: runtimeModes }),
          ),
        ),
    });

    const noProjectShortcut = shortcut("chat.newWithoutProject");
    const startWithoutProject =
      noProjectShortcut === null
        ? InlineButton(h, {
            tone: "muted",
            onPress: NewThreadMessage.PressedStartWithoutProject(),
          })
            .class("pointer-events-auto")
            .children(m(msg("or start without a project")))
        : Tooltip.Trigger(h, {
            key: "no-project-tip",
            label: noProjectShortcut,
            side: "bottom",
            render: (tooltip) =>
              tooltip(
                InlineButton(h, {
                  tone: "muted",
                  onPress: NewThreadMessage.PressedStartWithoutProject(),
                }),
              )
                .class("pointer-events-auto")
                .children(m(msg("or start without a project"))),
          });

    // apps/web's DraftHeroProjectHeading: one sentence on a wide composer; narrower, the question
    // above a smaller picker; a very short window keeps only the picker.
    const projectHeading = () => {
      const [before = "", after = ""] = m(
        msg`What should we build in ${{ project: PROJECT_SLOT }}?`,
      ).split(PROJECT_SLOT);
      return h.div
        .class("group/draft-hero relative w-full")
        .onMount(FitDraftHeroInline({}))
        .children(
          // The full one-line heading, measured against the container to pick the layout.
          h.span
            .attr("aria-hidden", "true")
            .class("pointer-events-none invisible absolute inset-x-0 top-0 h-0 overflow-hidden")
            .children(
              h.span
                .attr("data-draft-hero-inline", "")
                .class(
                  "flex w-max items-baseline gap-2 whitespace-nowrap text-3xl font-normal tracking-tight",
                )
                .children(
                  h.span.children(before.trim()),
                  h.span.children(
                    h.span.class("font-medium").children(projectTitle ?? ""),
                    after.trimEnd(),
                  ),
                ),
            ),
          h.h1
            .class(
              "flex w-full flex-col items-center justify-center gap-2 text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl lg:group-data-[inline=true]/draft-hero:flex-row lg:group-data-[inline=true]/draft-hero:items-baseline",
            )
            .children(
              h.span
                .class(
                  "max-w-full lg:group-data-[inline=true]/draft-hero:shrink-0 [@media(max-height:28rem)]:sr-only",
                )
                .children(
                  h.span
                    .class("lg:group-data-[inline=true]/draft-hero:hidden")
                    .children(m(msg("What should we build?"))),
                  h.span
                    .class("hidden lg:group-data-[inline=true]/draft-hero:inline")
                    .children(before.trim()),
                ),
              h.span
                .class(
                  "flex min-w-0 max-w-full items-baseline justify-center text-base tracking-normal lg:group-data-[inline=true]/draft-hero:text-3xl lg:group-data-[inline=true]/draft-hero:tracking-tight",
                )
                .children(
                  h.span.class("min-w-0").children(projectPicker),
                  h.span
                    .class(
                      "hidden shrink-0 whitespace-pre lg:group-data-[inline=true]/draft-hero:inline [@media(max-height:28rem)]:hidden!",
                    )
                    .children(after.trimEnd()),
                ),
            ),
        );
    };
    const HEADLINE =
      "w-full text-center text-2xl font-normal tracking-tight text-foreground sm:text-3xl";
    const chooseHeading = () => {
      const [before = "", after = ""] = m(msg`${{ project: PROJECT_SLOT }} to start`).split(
        PROJECT_SLOT,
      );
      return h.h1
        .class(HEADLINE)
        .children(before.length > 0 && before, projectPicker, after.length > 0 && after);
    };
    const headline = scratchDraft
      ? h.h1.class(HEADLINE).children(m(msg("What should we work on?")))
      : project !== undefined
        ? projectHeading()
        : rows.length > 0
          ? chooseHeading()
          : h.h1.class(HEADLINE).children(m(msg("Add a project to start")));

    const detailsAvailable = project !== undefined && !scratchDraft;
    const inlineMode = model.detailsFits && model.detailsTall;
    const detailsInline = detailsAvailable && inlineMode && model.detailsOpen;
    const detailsPopover = detailsAvailable && !inlineMode && model.detailsPopoverOpen;
    const detailsOpen = inlineMode ? model.detailsOpen : model.detailsPopoverOpen;
    const panelKey = draftPanelKeyOf(model, project);
    const stores = panelStoresOf(h.reads);
    const terminalOpen = panelKey !== null && terminalOpenIn(stores, panelKey);
    const rightPanelOpen = panelKey !== null && rightPanelOpenIn(stores, panelKey);
    // apps/web's PanelLayoutControls: each toggle's tooltip below it, with its shortcut.
    const panelToggle = (
      pressed: boolean,
      label: string,
      tip: string,
      message: NewThreadMessage,
      node: Parameters<typeof LucideIcon>[1],
      disabled = false,
    ) =>
      Tooltip.Trigger(h, {
        key: label,
        label: tip,
        side: "bottom",
        render: (tooltip) =>
          Toggle(h, {
            pressed,
            disabled,
            variant: "ghost",
            size: "sm",
            onPressedChange: () => message,
            element: tooltip(h.button),
          })
            .attr("aria-label", label)
            .children(
              LucideIcon(h, node, { size: 16 }).attr("class", "size-4 shrink-0 opacity-80"),
            ),
      });
    const toggleTip = (
      command: KeybindingCommand,
      plain: string,
      withKeys: (keys: string) => string,
    ) => {
      const keys = shortcut(command);
      return keys === null ? plain : withKeys(keys);
    };
    const newThreadTitle = m(msg("New thread"));
    // apps/web's ChatHeader on a draft: the project crumb, "New thread", and the panel toggles.
    const header = h.header
      .key("header")
      .attr("data-chat-header", "true")
      .class(
        "workspace-titlebar relative flex h-[52px] min-h-[52px] shrink-0 items-center gap-3 bg-background ps-5 pe-[13px]",
      )
      .children(
        h.nav
          .attr("aria-label", m(msg("Thread breadcrumb")))
          .class("min-w-0 flex-1 overflow-clip")
          .children(
            h.ol
              .class("m-0 flex min-w-0 list-none items-center gap-2 p-0 text-sm sm:gap-3")
              .children(
                project !== undefined &&
                  h.li
                    .key("project")
                    .class("flex min-w-0 shrink items-center font-medium text-muted-foreground")
                    .children(
                      Tooltip.Trigger(h, {
                        key: "project-crumb",
                        label: m(msg`New thread in ${{ project: project.title }}`),
                        render: (tooltip) =>
                          tooltip(h.button.attr("type", "button"))
                            .attr("aria-label", m(msg`New thread in ${{ project: project.title }}`))
                            .on("click", () =>
                              NewThreadMessage.PressedNewThreadInProject({
                                project: projectRefOf(project),
                              }),
                            )
                            .class(
                              "inline-flex min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            )
                            .children(
                              ProjectAvatar(
                                h,
                                {
                                  title: project.title,
                                  icon: project.icon ?? null,
                                  faviconUrl:
                                    model.favicons[projectKey(projectRefOf(project))] ?? null,
                                },
                                14,
                              ),
                              h.span.class("min-w-0 truncate").children(project.title),
                            ),
                      }),
                    ),
                project !== undefined &&
                  h.li
                    .key("separator")
                    .attr("aria-hidden", "true")
                    .class("flex shrink-0 items-center text-muted-foreground/60")
                    .children(h.span.class("block py-1.5").children("/")),
                h.li
                  .key("title")
                  .attr("aria-current", "page")
                  .class("flex min-w-10 flex-1 items-center font-medium text-foreground")
                  .children(
                    h.h2
                      .attr("title", newThreadTitle)
                      .class("min-w-0 flex-1 truncate")
                      .children(newThreadTitle),
                  ),
              ),
          ),
        Tooltip.Provider(h, {
          key: "panel-layout-tips",
          props: {},
          view: () =>
            h.div
              .attr("data-panel-layout-controls", "true")
              .class("flex h-full shrink-0 items-center gap-1")
              .children(
                panelToggle(
                  detailsOpen,
                  m(msg("Toggle thread details panel")),
                  toggleTip("threadPanel.toggle", m(msg("Toggle thread details")), (keys) =>
                    m(msg`Toggle thread details (${{ shortcut: keys }})`),
                  ),
                  NewThreadMessage.PressedToggleDetails(),
                  SquareMenu,
                ),
                // With the right panel open, the panel draws these two, as apps/web does.
                !rightPanelOpen &&
                  panelToggle(
                    terminalOpen,
                    m(msg("Toggle terminal drawer")),
                    panelKey === null
                      ? m(msg("Terminal drawer is unavailable"))
                      : toggleTip("terminal.toggle", m(msg("Toggle terminal drawer")), (keys) =>
                          m(msg`Toggle terminal drawer (${{ shortcut: keys }})`),
                        ),
                    NewThreadMessage.PressedToggleTerminal(),
                    PanelBottom,
                    panelKey === null,
                  ),
                !rightPanelOpen &&
                  panelToggle(
                    rightPanelOpen,
                    m(msg("Toggle right panel")),
                    panelKey === null
                      ? m(msg("Right panel is unavailable"))
                      : toggleTip("rightPanel.toggle", m(msg("Toggle right panel")), (keys) =>
                          m(msg`Toggle right panel (${{ shortcut: keys }})`),
                        ),
                    NewThreadMessage.PressedToggleRightPanel(),
                    PanelRight,
                    panelKey === null,
                  ),
              ),
        }),
      );

    const section = h.section
      .class("relative flex min-h-0 min-w-0 flex-1 flex-col bg-background text-foreground")
      .children(
        header,
        branchMenu,
        // apps/web shows the draft's details card: the folder's workspace, git and scripts.
        (detailsInline || detailsPopover) &&
          project !== undefined &&
          (detailsPopover
            ? h.div
                .key("details-popover")
                .onMount(
                  DismissDetailsPopover({}).pipe(
                    Mount.map(() => NewThreadMessage.DismissedDetailsPopover()),
                  ),
                )
            : h.div.key("details")
          ).children(
            ThreadDetailsCard(h, {
              key: `details:${model.selectedEnvironmentId}:${project.workspaceRoot}`,
              props: {
                threadId: null,
                environmentId: model.selectedEnvironmentId,
                cwd: project.workspaceRoot,
                environmentLabel:
                  environment?.label ?? m(msg({ context: "machine location" })`Local`),
                scripts: project.scripts ?? [],
                belowFind: false,
                ...(detailsPopover ? { popover: true } : {}),
                branch: model.selectedBranch,
                worktreePath: model.worktreePath,
                projectId: project.id,
                ...(startsNewWorktree ? { branchLabel } : {}),
                draftPicksBranch: true,
                ...(startsNewWorktree || extraModels.length > 0 ? { awaitsNewWorktree: true } : {}),
              },
              onEmit: (event) =>
                event._tag === "PickedDraftBranch"
                  ? NewThreadMessage.PickedBranch({ branch: event.branch })
                  : undefined,
            }),
          ),
        h.div
          .key("body")
          .attr("data-chat-canvas", "")
          .attr("data-details-inline", detailsInline ? "" : undefined)
          .attr(
            "data-details-open",
            detailsAvailable && model.detailsOpen && model.detailsTall ? "" : undefined,
          )
          .onMount(
            TrackChatCanvas({}).pipe(Mount.map((fit) => NewThreadMessage.ChangedCanvasFit(fit))),
          )
          .dropTarget({ accepts: ["Files"], dropEffect: "copy" })
          .on("drop", ({ files }) => NewThreadMessage.DroppedFiles({ files: [...files] }))
          .on("dragenter", NewThreadMessage.EnteredFileDrop())
          .on("dragleave", NewThreadMessage.LeftFileDrop())
          .class(
            "relative",
            // apps/web's draft hero: the composer starts 5rem above the canvas middle (less the
            // composer's own pt-2), lower in short windows, in the chat lane beside the details
            // card. The lane's padding holds the composer's own inset (1.25rem, 0.75rem on phones).
            "flex min-h-0 flex-1 flex-col items-center ps-[max(0px,var(--chat-lane-pad)-1.25rem+var(--chat-lane-inset-start))] pe-[max(0px,var(--chat-lane-pad)-1.25rem+var(--chat-lane-inset-end))] before:basis-[max(0px,calc(50%-5.5rem))] *:shrink-0 [@media(max-height:34rem)]:before:basis-[max(0px,calc(100%-12.5rem))]",
          )
          .children(
            model.fileDragActive && FileDropOverlay(h, m),
            h.div
              .key("lane")
              .class("group/draft-lane relative w-full max-w-[calc(46rem+2.5rem)]")
              .children(
                h.div.class("absolute inset-x-0 bottom-full px-3 sm:px-5").children(
                  // apps/web: the dictation level pill floats in the same spot, so the headline
                  // steps up for it.
                  h.div
                    .class("pb-2 group-has-data-[chat-composer-dictation-pill]/draft-lane:pb-14")
                    .children(
                      h.div.class("mx-auto flex w-full max-w-5xl flex-col items-center").children(
                        headline,
                        // apps/web's DraftHeroHeadline: a group draft names the group it joins.
                        model.group != null &&
                          h.p
                            .class(
                              "mt-2 flex max-w-full items-center justify-center gap-1.5 text-sm text-muted-foreground",
                            )
                            .children(
                              LucideIcon(h, ListTree, { size: 16 }).attr(
                                "class",
                                "size-4 shrink-0",
                              ),
                              h.span
                                .class("min-w-0 truncate")
                                .children(m(msg`In group ${{ name: model.group.name }}`)),
                            ),
                        // apps/web's DraftHeroHeadline: the scratch draft names its picker below the
                        // heading; a project draft offers to start without one.
                        facts.scratchRoot !== null &&
                          h.p
                            .class("mt-2 flex h-6 w-full items-center justify-center text-sm")
                            .children(
                              scratchDraft
                                ? projectPicker
                                : (project !== undefined || rows.length > 0) && startWithoutProject,
                            ),
                      ),
                    ),
                ),
                h.div.class("relative").children(
                  Composer(h, {
                    key:
                      model.draftId === null
                        ? `new:${model.selectedEnvironmentId}:${project?.id ?? "none"}`
                        : draftComposerKey(model.draftId),
                    props: {
                      parentTakesFileDrops: true,
                      ...(h.props.homeEnvironmentId === undefined
                        ? {}
                        : { homeEnvironmentId: h.props.homeEnvironmentId }),
                      cwd: project?.workspaceRoot ?? "",
                      isRunning: false,
                      isSending: launching,
                      provider,
                      model: modelSlug,
                      interactionMode: model.interactionMode,
                      runtimeMode,
                      permissionsInStrip: true,
                      modelOptions,
                      ...(facts.multipleModelsSupported && workspaces
                        ? { selectedModels: [primaryKey, ...extraModels.map(choiceKey)] }
                        : {}),
                      environmentId: model.selectedEnvironmentId,
                      // apps/web's draft route keeps the hero composer expanded on a phone.
                      forceExpandedOnMobile: true,
                      draftKey:
                        model.draftId === null
                          ? `new:${project ? projectKey(projectRefOf(project)) : "none"}`
                          : draftComposerKey(model.draftId),
                      autoFocus: true,
                      request: model.composerRequest,
                      // apps/web's getShortcutContext on a draft route, shared with its right panel.
                      ...(model.draftThreadId === null
                        ? {}
                        : { shortcutScope: model.draftThreadId }),
                      chatShortcuts: {
                        terminalOpen,
                        rightPanelOpen,
                        turnRunning: false,
                        draftThreadRoute: true,
                      },
                      ...(model.draftThreadId === null
                        ? {}
                        : {
                            previewFiles: previewFilesOf(
                              model.draftThreadId,
                              model.operateGranted?.environmentId === model.selectedEnvironmentId &&
                                model.operateGranted.granted,
                              h.queries.config,
                              true,
                            ),
                            storesPastedSecrets: storesPastedSecretsOf(h.queries.config),
                          }),
                      modelFallback: modelFallbackOf(model, h.props, facts, h.reads.now),
                      ...draftAutoUpdateEnvironments(model, h.props, h.queries),
                      ...(project ? { projectId: project.id } : {}),
                      ...(project
                        ? copyingFiles
                          ? { sendDisabledReason: msg("Copying files") }
                          : {}
                        : {
                            sendDisabledReason: msg("Choose a project above to start a thread"),
                            placeholder: msg("Choose a project above to start a thread"),
                          }),
                    },
                    onEmit: (event) => {
                      switch (event._tag) {
                        case "SubmittedPrompt":
                          return NewThreadMessage.SubmittedComposerPrompt({
                            text: event.text,
                            attachments: [...(event.attachments ?? [])],
                            modelOptions: [...(event.modelOptions ?? [])],
                            extraModelOptions: event.selectedModelOptions ?? {},
                            threadMentions: [...(event.threadMentions ?? [])],
                            background: event.background === true,
                          });
                        case "PressedCommand":
                          return NewThreadMessage.PressedComposerCommand({
                            command: event.command,
                          });
                        case "SelectedModel":
                          return NewThreadMessage.SelectedComposerModel({
                            provider: event.provider,
                            model: event.model,
                          });
                        case "ToggledModelSelection":
                          return NewThreadMessage.ToggledComposerModel({
                            provider: event.provider,
                            model: event.model,
                          });
                        case "SelectedInteractionMode":
                          return NewThreadMessage.SelectedComposerInteractionMode({
                            interactionMode: event.interactionMode,
                          });
                        case "SelectedRuntimeMode":
                          return NewThreadMessage.SelectedComposerRuntimeMode({
                            runtimeMode: event.runtimeMode,
                          });
                        case "HandledRequest":
                          return NewThreadMessage.HandledComposerRequest({ seq: event.seq });
                        case "EditedPrompt":
                          return NewThreadMessage.EditedComposerPrompt();
                        case "ChangedAttachments":
                          return NewThreadMessage.ChangedComposerAttachments({
                            present: event.present,
                          });
                        case "ChangedSavedKeys":
                          return NewThreadMessage.ChangedComposerSavedKeys({
                            present: event.present,
                          });
                        case "RequestedStop":
                          return undefined;
                        case "RequestedOpenFile":
                          return NewThreadMessage.RequestedComposerOpenFile({ path: event.path });
                        case "RequestedOpenChangeRequest":
                          return NewThreadMessage.RequestedComposerOpenChangeRequest({
                            url: event.url,
                          });
                      }
                    },
                  }),
                  // apps/web's BranchToolbar strip: a new thread always names its permissions.
                  project &&
                    h.div.class("@container/composer-surface -mt-4 px-3 sm:-mt-5 sm:px-5").children(
                      h.div
                        .attr("data-slot", "composer-context-strip")
                        .class(
                          "group/composer-context surface-glass relative flex w-full items-center gap-1 overflow-x-clip px-2 pt-2 text-xs font-normal text-muted-foreground",
                        )
                        .onMount(CollapseContextStripLabels({}))
                        .children(
                          workspaces &&
                            h.div
                              .key("run-context")
                              .class("contents @xl/composer-surface:hidden")
                              .children(runContextControl),
                          (showEnvironmentIndicator || workspaces) &&
                            h.div
                              .key("run-context-wide")
                              .class(
                                "min-h-7 min-w-10 flex-1 items-center gap-1 sm:min-h-6",
                                workspaces ? "hidden @xl/composer-surface:flex" : "flex",
                              )
                              .children(
                                showEnvironmentIndicator && environmentControl,
                                showEnvironmentIndicator &&
                                  workspaces &&
                                  Separator(h, { orientation: "vertical" }).class("mx-0.5 h-3.5!"),
                                workspaces && workspaceControl,
                                repositoriesControl,
                              ),
                          // apps/web: the branch joins Full access at the end only in a wide
                          // composer; narrower, it follows the run context.
                          workspaces &&
                            (isRepo || startsNewWorktree) &&
                            h.div
                              .class(
                                "flex min-w-0 items-center justify-end gap-1 @xl/composer-surface:ml-auto",
                              )
                              .children(
                                isRepo && branchPicker,
                                // A plain folder has no branch of its own; its repositories start from theirs.
                                !isRepo &&
                                  startsNewWorktree &&
                                  h.span
                                    .class("min-w-0 truncate px-1.75")
                                    .children(
                                      plainBaseBranch === ""
                                        ? m(
                                            msg(
                                              "Each repository starts from its own default branch",
                                            ),
                                          )
                                        : m(
                                            msg`Repositories start from ${{ branch: plainBaseBranch }} where they have it`,
                                          ),
                                    ),
                              ),
                          permissionsMenu,
                        ),
                    ),
                  // apps/web's composer banners: below the composer, out of flow so the composer never
                  // moves; short windows keep them in flow, using the space above.
                  (model.error || fileCopyFailure !== null) &&
                    h.div
                      .class(
                        "absolute inset-x-0 top-full flex flex-col gap-1 px-3 pt-4 sm:px-5 [@media(max-height:34rem)]:static",
                      )
                      .children(
                        model.error &&
                          Alert(h, { variant: "error", size: "sm" }).children(m(model.error)),
                        fileCopyFailure !== null &&
                          DraftNotice(h, {
                            id: "project-file-copy",
                            variant: "error",
                            icon: LucideIcon(h, Download, { size: 12 }),
                            title: m(
                              msg`Could not copy ${plural(
                                { count: fileCopyFailure.failures.length },
                                {
                                  one: part`${{ count: fileCopyFailure.failures.length }} file`,
                                  other: part`${{ count: fileCopyFailure.failures.length }} files`,
                                },
                              )} to ${{ target: fileCopyFailure.targetLabel }}`,
                            ),
                            description: fileCopyFailure.failures
                              .map((failure) => m(failure))
                              .join("\n"),
                            dismiss: {
                              label: m(msg("Dismiss warning")),
                              message: NewThreadMessage.DismissedFileCopyFailure(),
                            },
                          }),
                      ),
                ),
                h.div
                  .attr("aria-hidden", "true")
                  .class(
                    "h-[calc(env(safe-area-inset-bottom)+1rem)] sm:h-[calc(env(safe-area-inset-bottom)+1.25rem)]",
                  ),
              ),
          ),
        WorktreeLayoutApprovalDialog(h, {
          m,
          state: model.layoutApproval,
          onApprove: NewThreadMessage.PressedApproveWorktreeLayout(),
          onCancel: NewThreadMessage.PressedCancelWorktreeLayout(),
        }),
        model.pullRequestDialog !== null &&
          project !== undefined &&
          PullRequestThreadDialog(h, {
            key: `pull-request-checkout:${model.pullRequestDialog.seq}`,
            props: {
              environmentId: model.selectedEnvironmentId,
              threadId: model.draftThreadId,
              cwd: project.workspaceRoot,
              initialReference: model.pullRequestDialog.reference,
              sourceControlProvider: checkoutStatusOf(h.queries)?.sourceControlProvider ?? null,
              canOperate:
                model.operateGranted?.environmentId === model.selectedEnvironmentId &&
                model.operateGranted.granted,
            },
            onEmit: (event) =>
              event._tag === "Prepared"
                ? NewThreadMessage.PreparedPullRequestThread({
                    branch: event.branch,
                    worktreePath: event.worktreePath,
                    pullRequestUrl: event.pullRequestUrl,
                  })
                : NewThreadMessage.ClosedPullRequestDialog(),
          }),
        model.addToMachine !== null &&
          project !== undefined &&
          AddProjectToMachineDialog(h, {
            key: `add-to-machine:${project.environmentId}:${project.id}`,
            props: {
              project,
              sourceLabel: environment?.label ?? null,
              sourceMachine: environment?.machine ?? "server",
              targets: addTargets,
              initialTargetId: model.addToMachine.targetEnvironmentId,
            },
            // `Ready` only follows `waitUntilReady`, which a draft doesn't ask for.
            onEmit: (event) =>
              event._tag !== "StartedClone"
                ? NewThreadMessage.ClosedAddToMachine()
                : NewThreadMessage.StartedCloneToMachine({ project: event.project }),
          }),
        // apps/web's ChatTerminalDrawers on a draft: the draft's thread, in its project folder.
        terminalOpen &&
          project !== undefined &&
          draftThreadId !== null &&
          TerminalDrawer(h, {
            key: `term:${draftThreadId}`,
            props: {
              ...draftTerminalProps(model.selectedEnvironmentId, draftThreadId),
              cwd: project.workspaceRoot,
              ...(h.props.theme === undefined ? {} : { theme: h.props.theme }),
              keybindings,
            },
            onEmit: (event) =>
              event._tag === "RequestedClose"
                ? NewThreadMessage.PressedToggleTerminal()
                : undefined,
          }),
      );

    // A draft has no turns yet: its right panel opens on the project folder, as apps/web's.
    return h.div.class("flex min-h-0 min-w-0 flex-1 overflow-hidden").children(
      section,
      rightPanelOpen &&
        project !== undefined &&
        model.draftThreadId !== null &&
        DiffView(h, {
          key: `diff:${model.draftThreadId}:${project.workspaceRoot}`,
          props: {
            ...(h.props.homeEnvironmentId === undefined
              ? {}
              : { homeEnvironmentId: h.props.homeEnvironmentId }),
            cwd: project.workspaceRoot,
            files: [],
            theme: h.props.theme ?? "dark",
            threadId: model.draftThreadId,
            draft: true,
            turnCount: 0,
            projectName: project.title,
            // apps/web's readThreadProjectRef falls back to the draft's project.
            projectId: project.id,
            historyProjectKey: historyProjectKeyOf(
              project,
              clientSettings === null
                ? DEFAULT_PROJECT_GROUPING
                : selectProjectGroupingSettings(clientSettings),
            ),
            terminalOpen,
            ...(detailsAvailable ? { detailsOpen: detailsPopover } : {}),
            environmentId: model.selectedEnvironmentId,
            besideComposer: true,
            request: model.panelRequest,
            // A tab closed here reopens on this draft's page.
            ...(model.draftId === null
              ? {}
              : {
                  closedViewOwner: {
                    _tag: "Draft" as const,
                    draftId: model.draftId,
                    environmentId: model.selectedEnvironmentId,
                    threadId: model.draftThreadId,
                  },
                }),
          },
          onEmit: (event) => {
            switch (event._tag) {
              case "RequestedClose":
                return NewThreadMessage.PressedToggleRightPanel();
              case "RequestedOpenTerminal":
                return NewThreadMessage.RequestedOpenTerminal();
              case "RequestedToggleTerminal":
                return NewThreadMessage.PressedToggleTerminal();
              case "RequestedToggleDetails":
                return NewThreadMessage.PressedToggleDetails();
              case "RequestedAddToComposer":
                return NewThreadMessage.RequestedAddToComposer(event);
              case "HandledRequest":
                return NewThreadMessage.HandledPanelRequest({ seq: event.seq });
              default:
                return undefined;
            }
          },
        }),
    );
  },
});

/**
 * Commands, the composer and its pickers run against the selected environment. The queries name
 * their environment in their args, so their Layers are built where the root's services are.
 */
export const NewThreadView = Component.provide(NewThreadViewNoDeps, {
  key: (_props, model) => model.selectedEnvironmentId,
  layer: (environmentId: EnvironmentId) =>
    Layer.mergeAll(
      LaunchThreads.layer,
      EnsureScratch.layer,
      MintDraft.layer,
      KeepHeldDraft.layer,
      CreateRef.layer,
      CreateWorktreeAhead.layer,
      CheckWorktreeLayout.layer,
      ApproveWorktreeLayout.layer,
      RememberWorktreeChoice.layer,
      RefreshWorktreeRepositories.layer,
      MintDraftThread.layer,
      LoadMoreDraftRefs.layer,
      LinkCheckoutPullRequest.layer,
    ).pipe(Layer.provideMerge(EnvironmentServices.environmentLayer(environmentId))),
}).pipe(
  // Pinning reaches each project's own machine, so it runs on the root's services.
  Component.provide(
    Layer.mergeAll(
      LiveServerConfig.layer,
      LiveComposerCatalog.layer,
      GetLinkedEnvironmentIds.layer,
      LiveWorktreeRepositories.layer,
      LiveVcsStatus.layer,
      GetT3ProjectFile.layer,
      LiveClientSettings.layer,
      GetSourceControlWriteAccess.layer,
      ListIgnoredFiles.layer,
      PinProjectGroup.layer,
      SetEnvironmentPinned.layer,
      // These reach other machines, and outlive a draft moving between them.
      CheckMachines.layer,
      StartCloneToMachine.layer,
      ReadDraftAttachments.layer,
      ResolveChangeRequestLink.layer,
    ),
  ),
);
