import type { ServerSettings } from "@t3tools/contracts/settings";
import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import type { ScheduledTaskWebhookDeliveryId } from "@t3tools/contracts/scheduledTask";
import type { DeviceHostConfig } from "@t3tools/contracts/device";
import type { CloudSpeechProvider } from "@t3tools/contracts/speech";
import type { ScheduledTaskTemplate } from "@t3tools/client-runtime/scheduled-task-templates";
import type { IssueCandidatesTarget } from "@t3tools/client-runtime/state/issues";
import type { TextSettingKey } from "@t3tools/client-runtime/settings-text";
import type { DefaultBranchConfirmableAction } from "@t3tools/client-runtime/state/vcs";
import type { AssetResource } from "@t3tools/contracts/assets";
import type {
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  PullRequestActor,
  PullRequestListEntry,
  PullRequestReviewPosition,
  PullRequestSummary,
} from "@t3tools/contracts/pullRequest";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";

/** The root stack: just the tabs. `Tabs` params open a screen in a tab's stack. */
export type RootRoutes = {
  Tabs:
    | {
        readonly screen: keyof TabRoutes;
        readonly params?: {
          readonly screen: keyof TabStackRoutes | keyof SettingsRoutes;
          readonly params?: object;
          /** `false` keeps the tab's root screen under `screen` when the tab first mounts. */
          readonly initial?: boolean;
        };
      }
    | undefined;
};

/** apps/mobile's Add project flow; the Chats and Settings stacks both hold it. */
export type AddProjectRoutes = {
  AddProject: { readonly environmentId?: EnvironmentId } | undefined;
  /** `source` is a forge kind or "url". */
  AddProjectRepository: { readonly environmentId: EnvironmentId; readonly source: string };
  AddProjectDestination: {
    readonly environmentId: EnvironmentId;
    readonly remoteUrl: string;
    readonly repositoryTitle: string;
    readonly repositoryName: string;
    /** Present when cloning to complete a thread handoff to this environment. */
    readonly handoff?: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId;
    };
    /** Prompt from a prompt-prefill link, carried into the new chat once the clone starts. */
    readonly prompt?: string;
    /** Folder below the repository root the cloned project opens at. */
    readonly subdirectory?: string;
  };
  AddProjectLocal: { readonly environmentId: EnvironmentId };
  AddProjectImport: { readonly environmentId: EnvironmentId };
  AddProjectNew: { readonly environmentId?: EnvironmentId } | undefined;
};

/** Screens a tab pushes onto its own stack, so the tab bar stays (in the iPhone Duo's rail). */
export type DetailRoutes = AddProjectRoutes & {
  /** A new-thread draft (`state/newChat.ts`); its first message creates the thread. */
  NewChat: undefined;
  /** The draft's pickers: branch, the worktree's repository checklist, project and environment. */
  NewChatBranch: undefined;
  NewChatRepositories: undefined;
  NewChatProject: undefined;
  NewChatEnvironment: undefined;
  Thread: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly subtitle: string;
  };
  PullRequest: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly fromLinkedList?: true;
    readonly host?: string;
    readonly repository: string;
    readonly number: number;
    readonly title: string;
    readonly initialSummary?: PullRequestListEntry | PullRequestSummary;
  };
  /** A pull request's changed files; `PullRequestDiff` shows them, opened at `path`. */
  PullRequestFiles: DetailRoutes["PullRequest"];
  PullRequestDiff: DetailRoutes["PullRequest"] & {
    readonly path?: string;
    /** A draft line comment written on an older head; the next line pressed moves it there. */
    readonly replacingDraftId?: string;
    /** Lines of `path` drawn selected, as a review guide excerpt opens them. */
    readonly focus?: {
      readonly side: "old" | "new";
      readonly start: number;
      readonly end: number;
    };
  };
  /** One stop of the pull request's review guide, from the guide it was opened in. */
  PullRequestGuideStop: DetailRoutes["PullRequest"] & {
    readonly position: number;
    readonly guideHeadSha: string;
    readonly guideGeneratedAt: string;
  };
  /** A draft line comment of the pending review: new on `position`, or `draftId` edited. */
  PullRequestInlineComment: DetailRoutes["PullRequest"] & {
    readonly draftId?: string;
    readonly path: string;
    readonly oldPath?: string;
    readonly position: PullRequestReviewPosition;
    readonly headSha: string;
    readonly code: string;
  };
  /** apps/mobile's review sheet: a verdict and summary, or one conversation comment. */
  PullRequestReview: DetailRoutes["PullRequest"] & {
    readonly mode: "review" | "comment";
    /** The head the opening screen showed; this screen's own read can run ahead of it. */
    readonly reviewedHeadSha?: string;
  };
  /** One review thread: its comments, a reply box, and resolve. */
  PullRequestDiscussion: DetailRoutes["PullRequest"] & { readonly discussionId: string };
  PullRequestEdit: DetailRoutes["PullRequest"] &
    (
      | { readonly field: "title" | "body" }
      | {
          readonly field: "comment";
          readonly comment: {
            readonly id: string;
            readonly body: string;
            readonly kind: "issue-comment" | "review-comment";
            readonly author: PullRequestActor | null;
            readonly canEdit?: boolean;
          };
        }
    );
  PullRequestLabels: DetailRoutes["PullRequest"];
  PullRequestReviewers: DetailRoutes["PullRequest"];
  /** A shell of the thread's workspace; without `terminalId`, its running one or the default. */
  ThreadTerminal: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly terminalId?: string;
  };
  /** apps/mobile's TerminalContextSheet: picks lines of captured output to attach to the draft. */
  ThreadTerminalOutput: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly terminalId: string;
    readonly terminalLabel: string;
    readonly text: string;
  };
  /** The thread's working tree and branch changes, like apps/mobile's ReviewSheet. */
  ThreadReview: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    /** A turn's diff to open on, at its changed file `path`, from a chat file link's Open diff. */
    readonly turnCount?: number;
    readonly path?: string;
  };
  /** An agent's HTML render full screen. */
  HtmlRender: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly attachmentId: string;
    readonly title: string;
  };
  /** An MCP app full screen; the app itself is read from the stored tool call. */
  McpApp: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly conversationThreadId?: ThreadId;
    readonly itemId: TurnItemId;
    readonly revision?: string;
    /** The app's server, for the title before the call loads. */
    readonly title: string;
  };
  /** The thread's server browser tabs, streamed; `tabId` picks one, else the latest. */
  ThreadBrowserPreview: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly tabId?: string;
  };
  /** The thread's interactive iOS Simulator / Android Emulator streams. */
  ThreadDevicePreview: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly deviceKey?: string;
  };
  /** An environment's localhost page in this device's webview, through its preview tunnel. */
  ThreadLocalPreview: { readonly environmentId: EnvironmentId; readonly url: string };
  /** apps/mobile's review comment sheet for the line selection the review screen holds. */
  ThreadReviewComment: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  /** A folder of the thread's workspace; `directory` is relative to it, the root when absent. */
  ThreadFiles: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly directory?: string;
  };
  /** A file of the thread's workspace, relative to it or absolute. */
  ThreadFile: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly path: string;
    /** A 1-based line the source opens at, selected, as a markdown file link names it. */
    readonly line?: number;
  };
  /** A file attached to one of the thread's messages. */
  ThreadAttachment: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly attachment: {
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    } & (
      | { readonly id: string }
      | { readonly messageId: MessageId; readonly recordingIndex: number }
    );
  };
  VideoPreview: { readonly url: string; readonly name: string; readonly mimeType: string };
  /** One image or a multi-image swipe gallery full screen, like apps/mobile's image preview. */
  ImagePreview: {
    readonly environmentId: EnvironmentId;
    readonly title: string;
  } & (
    | { readonly resource: AssetResource }
    /** A web image, such as one a message embeds. */
    | { readonly url: string }
    /** A multi-image swipeable pinch-to-zoom gallery. */
    | {
        readonly items: ReadonlyArray<
          { readonly title: string } & (
            | { readonly url: string }
            | { readonly resource: AssetResource }
          )
        >;
        readonly initialIndex?: number;
      }
  );
  /** apps/mobile's git overview sheet for the thread's checkout. */
  GitOverview: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  GitCommit: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  GitBranches: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  /** apps/mobile's GitConfirmSheet: `confirmAction` was asked for on the default branch. */
  GitConfirm: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly confirmAction: DefaultBranchConfirmableAction;
  };
  /** apps/mobile's thread sheets, pushed: this turn's agents, background work, linked PRs, guest link. */
  ThreadAgents: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadBackgroundWork: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadPullRequests: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadGuestShare: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadHandoff: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadWorkspace: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly mode: "project" | "scratch";
  };
  ThreadWorkspaceFolder: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly mode: "directory" | "project-directory";
  };
  NativeChildWork: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
  ThreadGroupEdit: ThreadGroup;
  ThreadArrangement: undefined;
  /** apps/mobile's composer `/usage`: the limits behind the thread's current provider. */
  /** A linked environment's thread, read-only through `viaEnvironmentId`'s link. */
  LinkedThread: {
    readonly viaEnvironmentId: EnvironmentId;
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly label: string;
    readonly title?: string;
  };
  Issue: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
    readonly tracker: string;
    readonly host?: string;
    readonly scope: string;
    readonly issueKey: string;
    readonly title: string;
    /** The issue on its host, for Open and Share when the detail fails to load. */
    readonly url?: string;
  };
  IssueEdit: Omit<DetailRoutes["Issue"], "title"> & { readonly field: "title" | "body" };
  IssueLabels: Omit<DetailRoutes["Issue"], "title">;
  IssueAssignees: Omit<DetailRoutes["Issue"], "title">;
  /** Searches the listed scopes' labels or people for the issue list's filter. */
  IssueFilterSearch: {
    readonly kind: "labels" | "assignee";
    readonly scopes: ReadonlyArray<IssueCandidatesTarget>;
  };
  /** Standalone Workflows runs list across connected environments. */
  Workflows: undefined;
  /** apps/mobile's WorkflowRun: one workflow run; `title` names it until the run loads. */
  WorkflowRun: {
    readonly environmentId: EnvironmentId;
    readonly runId: string;
    readonly title: string;
  };
  /** apps/mobile's WorkflowStep sheet: one step of a run, named by `title`. */
  WorkflowStep: {
    readonly environmentId: EnvironmentId;
    readonly runId: string;
    readonly step: string;
    readonly title: string;
  };
  /** Picks a label or author for the PR list by searching the hosts its environments reach. */
  PullRequestFilterSearch: {
    readonly kind: "labels" | "authors";
    /** The list controls' scope: the environment the list is narrowed to, or every one. */
    readonly environmentId: string | null;
    readonly environmentIds: readonly string[];
    readonly suggestions: readonly string[];
    readonly labelColors: Readonly<Record<string, string>>;
  };
};

export type ServerSettingsPage = "threads" | "source-control" | "worktrees" | "maintenance";

export type WritingInstructions = "sourceControlWritingStyle" | "reviewGuideInstructions";

export type SettingsRoutes = {
  Settings: undefined;
  Environments: undefined;
  Environment: { readonly environmentId: EnvironmentId };
  Access: undefined;
  AccessPermissions: undefined;
  /** One client, by its row's key; `everywhere` shows it past the Settings filter. */
  AccessClient: { readonly clientKey: string; readonly everywhere?: boolean };
  PairingLink: { readonly environmentId: EnvironmentId };
  LinkEnvironment: { readonly environmentId: EnvironmentId };
  /** `pairingUrl` (from a pairing link) fills in the address and code. */
  AddEnvironment: { readonly pairingUrl?: string; readonly mode?: "direct" } | undefined;
  Notifications: undefined;
  General: undefined;
  Language: undefined;
  Appearance: undefined;
  ThreadRows: undefined;
  NavigationTabs: undefined;
  Chat: undefined;
  Keyboard: undefined;
  KeyboardShortcuts: undefined;
  Voice: undefined;
  VoiceAdvanced: undefined;
  /** Words dictation should know: this phone's, or those shared in the Settings filter's scope. */
  VoiceDictionary: { readonly shared: boolean };
  VoiceWord: { readonly shared: boolean; readonly term: string };
  VoiceModels: { readonly environmentId: EnvironmentId };
  CloudVoice: { readonly environmentId: EnvironmentId };
  Secrets: undefined;
  /** The form of one secret provider, by the id its references name. Null adds one. */
  SecretProvider: { readonly id: SecretProviderId | null };
  /** One provider's key; `enable` also starts to use the provider once the key is saved. */
  CloudVoiceKey: {
    readonly environmentId: EnvironmentId;
    readonly provider: CloudSpeechProvider;
    readonly enable: boolean;
  };
  Providers: undefined;
  /** One provider account on several environments, by the keys of its row. */
  ProviderEnvironments: { readonly accountKeys: ReadonlyArray<string> };
  Provider: { readonly environmentId: EnvironmentId; readonly instanceId: ProviderInstanceId };
  ProviderModels: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
  };
  /** The custom model form and its pages, on the draft `startCustomModel` made. */
  CustomModel: undefined;
  CustomModelOption: { readonly optionKey: string };
  CustomModelChoice: { readonly optionKey: string; readonly choiceKey: string };
  CustomModelCopy: undefined;
  /** Forms over the Provider page, which holds the instance they save to. */
  ProviderSessions: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly projectId?: ProjectId;
  };
  ProviderSecret: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly settingId: string;
  };
  ProviderVariable: {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    /** Null adds one. */
    readonly name: string | null;
  };
  /** One place quotas are read from, by its row's key. */
  UsageSource: { readonly sourceKey: string };
  AddUsageSource: undefined;
  TextGenerator: { readonly generatorKey: string };
  TextGeneratorForm: undefined;
  TextGeneratorModels: { readonly generatorKey: string };
  /** The Add provider sheet and its pages, on the form `startAddProvider` made. */
  AddProvider: undefined;
  AddProviderEnvironments: undefined;
  AddProviderAgent: undefined;
  AddProviderDetails: undefined;
  AddProviderSecret: { readonly settingId: string };
  AddProviderVariable: { readonly variableId: number };
  AddProviderSignIn: undefined;
  ServerSettings: { readonly page: ServerSettingsPage };
  /** A text setting's form; `draft` is unsaved text it opens with. */
  TextSetting: { readonly setting: TextSettingKey; readonly draft?: string };
  /** A long text of the Source control page, for everything the Settings filter selects. */
  WritingInstructions: { readonly setting: WritingInstructions };
  /** Where the values of a server settings page come from, or all about one of them. */
  SettingSources: {
    readonly page: ServerSettingsPage;
    readonly setting?: keyof ServerSettings;
  };
  Diffs: undefined;
  /** One forge for every environment the Settings filter selects. */
  SourceControlHost: { readonly kind: SourceControlProviderKind };
  SourceControlProvider: {
    readonly environmentId: EnvironmentId;
    readonly kind: SourceControlProviderKind;
  };
  /** One of a forge's tokens or fields, over its page. Null adds a token. */
  SourceControlCredential: {
    readonly environmentId: EnvironmentId;
    readonly kind: SourceControlProviderKind;
    readonly credentialId: string | null;
  };
  /** One tracker for every environment the Settings filter selects. */
  IssueTrackerOverview: { readonly tracker: string; readonly name: string };
  IssueTracker: {
    readonly environmentId: EnvironmentId;
    readonly tracker: string;
    readonly accountId?: string;
  };
  ScheduledTasks: undefined;
  Tools: undefined;
  Devices: undefined;
  /** One device source, or a new one of `kind`; `environmentId` when it differs between them. */
  DeviceSource: {
    readonly kind: "local" | DeviceHostConfig["kind"];
    readonly hostId: string;
    readonly environmentId?: EnvironmentId;
    readonly isNew?: boolean;
  };
  ServerDiagnostics: undefined;
  /** One process of an environment; its pid is used again once it exits, its start time isn't. */
  ServerProcess: {
    readonly environmentId: EnvironmentId;
    readonly pid: number;
    readonly startTimeMs: number;
    readonly title: string;
  };
  ServerResources: { readonly environmentId: EnvironmentId; readonly title: string };
  ServerTraces: undefined;
  TelemetryExport: undefined;
  /** One MCP server, by its row's key; `everywhere` shows it past the Settings filter. */
  ToolsServer: { readonly serverKey: string; readonly everywhere?: boolean };
  /** The MCP server form, on the draft `startMcpServerEditor` made. */
  McpServer: undefined;
  McpServerVariable: { readonly variableId: number };
  /** Creates or edits a theme, on the draft `startThemeEditor` made. */
  ThemeEditor: undefined;
  HomeWidgets: undefined;
  ScheduledTask: {
    readonly environmentId: EnvironmentId;
    readonly taskId: string | null;
    /** A new task prefilled from this example. */
    readonly templateId?: ScheduledTaskTemplate["id"];
  };
  /** Recent requests to a webhook task's URL. */
  ScheduledTaskDeliveries: {
    readonly environmentId: EnvironmentId;
    readonly taskId: ScheduledTaskId;
  };
  ScheduledTaskDelivery: {
    readonly environmentId: EnvironmentId;
    readonly taskId: ScheduledTaskId;
    readonly deliveryId: ScheduledTaskWebhookDeliveryId;
  };
  ScheduledTaskBranch: undefined;
  ScheduledTaskThread: undefined;
  /** The signature check of the webhook task being edited. */
  ScheduledTaskSignature: undefined;
  Projects: undefined;
  Project: { readonly groupKey: string };
  /** `rowKey` names a saved action; null adds one. */
  ProjectAction: { readonly groupKey: string; readonly rowKey: string | null };
  /** Adds a folder to one checkout. */
  ProjectFolder: {
    readonly groupKey: string;
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  };
  ProjectIcon: { readonly groupKey: string };
  ProjectIconFile: { readonly groupKey: string };
  About: undefined;
  ClientStorage: undefined;
  Diagnostics: undefined;
  Licenses: undefined;
  LicenseDetail: { readonly entryKey: string };
  Legal: undefined;
  Labs: undefined;
  Archive: undefined;
  /** apps/mobile's ConnectOnboarding: the account's environments, after a T3 Connect sign-in. */
  ConnectOnboarding: undefined;
  /** Overflow navigation tabs opened from the top of Settings when not pinned to the tab bar. */
  OverflowChats: undefined;
  OverflowPullRequests: undefined;
  OverflowIssues: undefined;
  OverflowUsage: undefined;
};

export type UsageRoutes = {
  Usage: undefined;
  UsageAccount: {
    readonly accountKey: string;
    readonly windowId: string;
    readonly windowKind: "session" | "weekly" | "monthly" | "other";
    readonly environmentIds: readonly string[] | null;
  };
};

/** The Chats, PRs, and Issues tabs' stacks: their root screen, then the details they push. */
export type TabStackRoutes = {
  Chats: undefined;
  PullRequestList: undefined;
  IssueList: undefined;
} & DetailRoutes;

export type TabRoutes = {
  Chats: undefined;
  PullRequests: undefined;
  IssuesTab: undefined;
  UsageTab: undefined;
  SettingsTab: undefined;
};
