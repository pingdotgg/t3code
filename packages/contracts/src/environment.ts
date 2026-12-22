import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  ForwardCompatibleOptional,
  GitRefName,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { SourceControlProviderKind } from "./sourceControl.ts";

export const ORCHESTRATION_PROTOCOL_VERSION = 2;
export const ORCHESTRATION_PROTOCOL_VERSION_TEXT = "2";
export const ORCHESTRATION_PROTOCOL_QUERY_PARAM = "orchestrationProtocol";
export const ORCHESTRATION_PROTOCOL_HEADER = "x-t3-orchestration-protocol";

/** Wire shapes a client understands, comma-separated; a client that omits one gets the older shape. */
export const CLIENT_CAPABILITIES_QUERY_PARAM = "clientCapabilities";
/** Secret fields may hold a secret provider reference instead of a string. */
export const SETTINGS_SECRET_REFERENCES_CAPABILITY = "settingsSecretReferences";
export const PROMPT_SUGGESTION_SETTINGS_CAPABILITY = "promptSuggestionSettings";
/** Usage limit sources may be of kind "http", not only "cliproxy". */
export const HTTP_USAGE_LIMIT_SOURCES_CAPABILITY = "httpUsageLimitSources";

export const ExecutionEnvironmentPlatformOs = Schema.Literals([
  "darwin",
  "linux",
  "windows",
  "unknown",
]);
export type ExecutionEnvironmentPlatformOs = typeof ExecutionEnvironmentPlatformOs.Type;

export const ExecutionEnvironmentPlatformArch = Schema.Literals(["arm64", "x64", "other"]);
export type ExecutionEnvironmentPlatformArch = typeof ExecutionEnvironmentPlatformArch.Type;

export const ENVIRONMENT_MACHINE_KINDS = [
  "server",
  "cloud",
  "linux",
  "desktop",
  "laptop",
  "mac-mini",
  "mac-studio",
] as const;
export const EnvironmentMachineKind = Schema.Literals(ENVIRONMENT_MACHINE_KINDS);
export type EnvironmentMachineKind = typeof EnvironmentMachineKind.Type;
export const isEnvironmentMachineKind = Schema.is(EnvironmentMachineKind);

export const ENVIRONMENT_NAME_MAX_LENGTH = 64;
/** The name a server gives itself in settings; empty means its machine name. */
export const EnvironmentName = TrimmedString.check(Schema.isMaxLength(ENVIRONMENT_NAME_MAX_LENGTH));

export const ExecutionEnvironmentPlatform = Schema.Struct({
  os: ExecutionEnvironmentPlatformOs,
  arch: ExecutionEnvironmentPlatformArch,
  machine: ForwardCompatibleOptional(EnvironmentMachineKind),
});

// Kept outside settings.ts to avoid an orchestration import cycle.
export const ThreadEnvMode = Schema.Literals(["local", "worktree"]);
export type ThreadEnvMode = typeof ThreadEnvMode.Type;

export const WorktreeSubmodules = Schema.Literals(["recursive", "top-level", "none"]);
export type WorktreeSubmodules = typeof WorktreeSubmodules.Type;
export type ExecutionEnvironmentPlatform = typeof ExecutionEnvironmentPlatform.Type;

export const ServerSelfUpdateMethod = Schema.Literals(["boot-service", "respawn", "desktop-app"]);
export type ServerSelfUpdateMethod = typeof ServerSelfUpdateMethod.Type;

// Not trimmed: a path that differs from the installed one would update the wrong home.
const InstalledPath = Schema.String.check(Schema.isNonEmpty());

export const ServerInstallation = Schema.Union([
  Schema.Struct({ kind: Schema.Literals(["npx", "pnpm-dlx", "bunx"]) }),
  Schema.Struct({ kind: Schema.Literal("npm-global"), prefix: TrimmedNonEmptyString }),
  // A launcher (script, or a legacy symlink) into a downloaded runtime, as the install script and `t3 update` leave.
  Schema.Struct({
    kind: Schema.Literal("t3-launcher"),
    launcher: InstalledPath,
    baseDir: InstalledPath,
  }),
]);
export type ServerInstallation = typeof ServerInstallation.Type;

export const ServerSelfUpdateCapability = Schema.Literals([
  "boot-service",
  "respawn",
  "desktop-managed",
]);
export type ServerSelfUpdateCapability = typeof ServerSelfUpdateCapability.Type;

export const ExecutionEnvironmentCapabilities = Schema.Struct({
  repositoryIdentity: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  connectionProbe: Schema.optionalKey(Schema.Boolean),
  /** A DPoP session from a pairing link renews at /oauth/token; pair with a bearer where absent. */
  accessTokenRenewal: Schema.optionalKey(Schema.Boolean),
  /** A pairing code can be bound to the requesting session's DPoP key (`bindToSessionKey`). */
  sessionKeyPairing: Schema.optionalKey(Schema.Boolean),
  attachmentUploads: Schema.optionalKey(Schema.Boolean),
  /** Supports batch `assets.createUrls` signing; older servers only serve `assets.createUrl`. */
  assetsBatchCreateUrls: Schema.optionalKey(Schema.Boolean),
  questionAttachments: Schema.optionalKey(Schema.Boolean),
  fileAttachments: Schema.optionalKey(
    Schema.Struct({
      maxUploadBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      /** The server sees this socket's peer at a Tailscale address, with no proxy between. */
      tailscalePeer: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
  pullRequests: Schema.optionalKey(Schema.Boolean),
  pullRequestChecks: Schema.optionalKey(Schema.Boolean),
  pullRequestWebTargets: Schema.optionalKey(Schema.Boolean),
  issues: Schema.optionalKey(Schema.Boolean),
  issueProjectSourcesCas: Schema.optionalKey(Schema.Boolean),
  githubIssueSourcePorts: Schema.optionalKey(Schema.Boolean),
  singleProjectIssueProvider: Schema.optionalKey(Schema.Boolean),
  /** Side chats: hidden `lineage.sideChat` forks. Older servers ignore the fork flag. */
  sideChats: Schema.optionalKey(Schema.Boolean),
  vcsBranchStatus: Schema.optionalKey(Schema.Boolean),
  sourceControlToolMaintenance: Schema.optionalKey(Schema.Boolean),
  meituanTools: Schema.optionalKey(Schema.Boolean),
  toolStatusFollowsSettings: Schema.optionalKey(Schema.Boolean),
  /** Every protocol-2 server sends this; older mobile builds still read it. */
  inlineMessageContext: Schema.optionalKey(Schema.Boolean),
  requiredWorktreeBootstrap: Schema.optionalKey(Schema.Boolean),
  worktreeLaunchWithoutBaseRef: Schema.optionalKey(Schema.Boolean),
  threadSettlement: Schema.optionalKey(Schema.Boolean),
  threadAutoSettlement: Schema.optionalKey(Schema.Boolean),
  storageCleanup: Schema.optionalKey(Schema.Boolean),
  storageCleanupRun: Schema.optionalKey(Schema.Boolean),
  residualWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  databaseStorage: Schema.optionalKey(Schema.Boolean),
  otlpEndpointCheck: Schema.optionalKey(Schema.Boolean),
  /** Settings patches take `{ update }` text generator entries; older servers reject them. */
  textGeneratorUpdates: Schema.optionalKey(Schema.Boolean),
  agentMcpServerUpdates: Schema.optionalKey(Schema.Boolean),
  /** Serves `server.checkSecretSource`; hide the secret check where it is absent. */
  secretSourceCheck: Schema.optionalKey(Schema.Boolean),
  projectWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  settledWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  /** Hide the subagent settled retention row when absent; older servers drop the setting patch. */
  subagentSettledWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  worktreesDirectory: Schema.optionalKey(Schema.Boolean),
  /** Sent by macOS servers, which honor the fastWorktreeCheckout setting. */
  fastWorktreeCheckout: Schema.optionalKey(Schema.Boolean),
  /** Sent by macOS servers that can manage Spotlight Search Privacy for their T3 data directory. */
  spotlightExclusion: Schema.optionalKey(Schema.Boolean),
  threadAutoSettlementScope: Schema.optionalKey(Schema.Boolean),
  threadRestartContinuation: Schema.optionalKey(Schema.Boolean),
  projectSettingsOverrides: Schema.optionalKey(Schema.Boolean),
  /** Hide the switch when absent; older servers silently drop per-project provider patches. */
  projectProviderInstanceOverrides: Schema.optionalKey(Schema.Boolean),
  providerInstanceDeletion: Schema.optionalKey(Schema.Boolean),
  providerInstanceOrder: Schema.optionalKey(Schema.Boolean),
  codexByok: Schema.optionalKey(Schema.Boolean),
  providerConnectionProfiles: Schema.optionalKey(Schema.Boolean),
  threadSnooze: Schema.optionalKey(Schema.Boolean),
  /** Serves `orchestration.forceStopThread`; hide Force stop where it is absent. */
  threadForceStop: Schema.optionalKey(Schema.Boolean),
  /** Sends `hostPressureUpdated` to config subscribers that ask for it. */
  hostPressure: Schema.optionalKey(Schema.Boolean),
  /** Every protocol-2 server sends this; older mobile builds still read it. */
  environmentThemes: Schema.optionalKey(Schema.Boolean),
  usageLimitSources: Schema.optionalKey(Schema.Boolean),
  httpQuotaAccountBindings: Schema.optionalKey(Schema.Boolean),
  /** Honors `workspaceSnapshotsOnDemand`; older servers send every snapshot and drop them in the stream. */
  providerWorkspaceSnapshotsOnDemand: Schema.optionalKey(Schema.Boolean),
  /** Honors `modelCatalogOnly`; older servers drop the field and probe every provider. */
  modelCatalogRefresh: Schema.optionalKey(Schema.Boolean),
  usagePriceOverrides: Schema.optionalKey(Schema.Boolean),
  usageModelAliases: Schema.optionalKey(Schema.Boolean),
  threadPinning: Schema.optionalKey(Schema.Boolean),
  threadPinReorder: Schema.optionalKey(Schema.Boolean),
  threadActiveReorder: Schema.optionalKey(Schema.Boolean),
  threadAutoSettleOptOut: Schema.optionalKey(Schema.Boolean),
  threadProjectFromScratch: Schema.optionalKey(Schema.Boolean),
  threadTitleRegeneration: Schema.optionalKey(Schema.Boolean),
  threadVisitedTracking: Schema.optionalKey(Schema.Boolean),
  threadPullRequestLinking: Schema.optionalKey(Schema.Boolean),
  serverResolvedCommandContext: Schema.optionalKey(Schema.Boolean),
  threadStop: Schema.optionalKey(Schema.Boolean),
  /** Settling closes every terminal; older servers require per-action stopOnSettle. */
  threadTerminalCleanup: Schema.optionalKey(Schema.Boolean),
  meituanIntegration: Schema.optionalKey(Schema.Boolean),
  meituanOidcAuth: Schema.optionalKey(Schema.Boolean),
  meituanDaxiangToggle: Schema.optionalKey(Schema.Boolean),
  daxiangApprovalMonitor: Schema.optionalKey(Schema.Boolean),
  daxiangMcmApprovalDelay: Schema.optionalKey(Schema.Boolean),
  daxiangDumboWebEnhancement: Schema.optionalKey(Schema.Boolean),
  usageLimitBrowserLogin: Schema.optionalKey(Schema.Boolean),
  /** Honors `manual` quota sign-in, which stays open until the client finishes it. */
  usageLimitManualLogin: Schema.optionalKey(Schema.Boolean),
  daxiangApprovalBrowserLogin: Schema.optionalKey(Schema.Boolean),
  /** Absent on older servers and on Windows hosts, which cannot stop a discovered server. */
  localServerStop: Schema.optionalKey(Schema.Boolean),
  /** Honors `enablePreviewTunnel`; hide the switch where absent, since the tunnel stays on there. */
  previewTunnelSetting: Schema.optionalKey(Schema.Boolean),
  threadPullRequests: Schema.optionalKey(Schema.Boolean),
  multiRepositoryWorkspaces: Schema.optionalKey(Schema.Boolean),
  projectConfigurationImport: Schema.optionalKey(Schema.Boolean),
  threadPullRequestWatch: Schema.optionalKey(Schema.Boolean),
  /** Server supports arming a pull request watch that merges when checks pass and settles the thread. */
  threadPullRequestAutoMerge: Schema.optionalKey(Schema.Boolean),
  pullRequestDefaultReviewers: Schema.optionalKey(Schema.Boolean),
  pullRequestStackActions: Schema.optionalKey(Schema.Boolean),
  serverSelfUpdate: Schema.optionalKey(ServerSelfUpdateCapability),
  /** Server answers server.getNpmRelease using its configured npm registry. */
  npmReleaseLookup: Schema.optionalKey(Schema.Boolean),
  githubReleaseLookup: Schema.optionalKey(Schema.Boolean),
  /** Manual commands must update this install, not the host's default global prefix. */
  serverInstallation: ForwardCompatibleOptional(ServerInstallation),
  serverSelfUpdateProgress: Schema.optionalKey(Schema.Boolean),
  serverUpdateStaging: Schema.optionalKey(Schema.Boolean),
  serverUpdateThreadContinuation: Schema.optionalKey(Schema.Boolean),
  /** Only explicit false skips Live Activity seeding; older servers may still publish. */
  agentActivityPublishing: Schema.optionalKey(Schema.Boolean),
  projectCloneTracking: Schema.optionalKey(Schema.Boolean),
  /** Server keeps `pinned` and `archived` from project.update. Older servers drop them. */
  projectOrganization: Schema.optionalKey(Schema.Boolean),
  threadWorkspaceMoves: Schema.optionalKey(Schema.Boolean),
  /** Server answers projects.listIgnoredFiles. */
  ignoredFileListing: Schema.optionalKey(Schema.Boolean),
  /** projects.listIgnoredFiles honors `query`. Older servers ignore it. */
  ignoredFileSearch: Schema.optionalKey(Schema.Boolean),
  /** Opens Windows drive paths (`C:/x`) on Linux under WSL. Older servers omit it. */
  windowsDrivePaths: Schema.optionalKey(Schema.Boolean),
  environmentIcon: Schema.optionalKey(Schema.Boolean),
  /** Settings accept `environmentName`, and the descriptor's label follows it live. */
  environmentName: Schema.optionalKey(Schema.Boolean),
  desktopAppUpdate: Schema.optionalKey(Schema.Boolean),
  /** The desktop app switches update tracks when a server update request names one. */
  desktopAppChannelSwitch: Schema.optionalKey(Schema.Boolean),
  /** Subscribe to command output only when advertised; older servers never send it. */
  commandOutputStreaming: Schema.optionalKey(Schema.Boolean),
  /** Hosts headless Chromium tabs streamed over /api/preview-stream for clients without a local runtime. */
  serverBrowser: Schema.optionalKey(Schema.Boolean),
  /** Server links to other environments (`PeerLink`) and its agents can work
      in them. Absent on servers from before linking, which clients must not
      offer linking for. */
  peerLinks: Schema.optionalKey(Schema.Boolean),
  /** Server has the Thread groups beta and its `threadGroupsEnabled` setting. */
  threadGroups: Schema.optionalKey(Schema.Boolean),
  /** Server's `/mcp` narrows an OAuth client's modes from `T3-Mode-Limit`, so
      a linked environment's calls keep its agent's limits. Another environment
      links to this one only when it is set. */
  mcpModeLimitHeader: Schema.optionalKey(Schema.Boolean),
  /** Work a linked environment starts here stays within its link
      (`linkOrigin`). Another environment links to this one only when it is
      set, since without it that work could change the user's own threads. */
  linkFence: Schema.optionalKey(Schema.Boolean),
  /** Serves a thread's stream, history pages and item detail to a link's session
      (`PEER_LINK_THREAD_STREAM_ROUTE`), so a client of the linking environment can read it. */
  linkThreadStream: Schema.optionalKey(Schema.Boolean),
  /** A full-access link can ask this server for a one-time pairing credential for a client
      of the linking environment. Absent on servers from before it. */
  linkClientPairing: Schema.optionalKey(Schema.Boolean),
  /** The same route also mints a pairing code for a link from another environment. */
  linkPairingForLink: Schema.optionalKey(Schema.Boolean),
  noisePeerLink: Schema.optionalKey(Schema.Boolean),
  /** Server hosts SSH environments and exposes opted-in targets via `/api/ssh-bridge/:bridgeId/*`. */
  sshBridge: Schema.optionalKey(Schema.Boolean),
  /** `t3_thread_wait` with `untilDelegatedWorkSettled` names the waited run's own answer as
      `resultRun`, never a run another send started or its restart. */
  runScopedThreadWait: Schema.optionalKey(Schema.Boolean),
  /** Accepts `t3_thread_import`, for threads handed off here from a linked environment. */
  threadImport: Schema.optionalKey(Schema.Boolean),
  threadImportProjectSubpath: Schema.optionalKey(Schema.Boolean),
  /** An imported conversation may carry attachments, uploaded first with `t3_attachment_prepare_upload`. */
  threadImportAttachments: Schema.optionalKey(Schema.Boolean),
  /** Mints pairing codes that approve one agent sign-in at a set level (`AUTO-…`). */
  mcpApprovalCodes: Schema.optionalKey(Schema.Boolean),
  peerLinkPairingCodes: Schema.optionalKey(Schema.Boolean),
  /** Agent sign-ins on its T3 Connect address are approved on the hosted app, without a code. */
  mcpHostedApproval: Schema.optionalKey(Schema.Boolean),
  /** Server answers server.prepareTriage. */
  triage: Schema.optionalKey(Schema.Boolean),
  /** Server accepts `{ type: "once" }` scheduled tasks; older servers reject them on save. */
  oneTimeSchedules: Schema.optionalKey(Schema.Boolean),
  /** Server honors `freshContext` on sends; older servers ignore it and keep the old context. */
  freshContext: Schema.optionalKey(Schema.Boolean),
  /** Server saves and runs scheduled task `threadMode`; older servers ignore it. */
  scheduledTaskThreadModes: Schema.optionalKey(Schema.Boolean),
  /** Server stores a scheduled task's `sendMode`; older servers drop it and always queue. */
  scheduledTaskSendMode: Schema.optionalKey(Schema.Boolean),
  /** Server saves and runs scheduled task `gateScript`; older servers ignore it. */
  scheduledTaskGateScripts: Schema.optionalKey(Schema.Boolean),
  /** Server can transcribe 16 kHz mono PCM audio on the environment machine. */
  voiceTranscription: Schema.optionalKey(Schema.Boolean),
  cloudVoiceTranscription: Schema.optionalKey(Schema.Boolean),
  /** Server reads 16-bit PCM voice uploads; older servers read only Float32 and reject them. */
  voicePcm16: Schema.optionalKey(Schema.Boolean),
  /**
   * The server config's flags of the same names. A server that names them here lets a client
   * load the shell snapshot before the socket opens, and answers its `resumeFrom`.
   */
  shellThreadFamilies: Schema.optionalKey(Schema.Boolean),
  shellOlderSettled: Schema.optionalKey(Schema.Boolean),
  htmlPreviewTheme: Schema.optionalKey(Schema.Boolean),
  /** Publishes a pull request refresh when linked-thread answers change; older servers need polling. */
  linkedThreadRefreshes: Schema.optionalKey(Schema.Boolean),
  /** Supports forking regular threads into isolated worktrees carrying uncommitted changes and explicit workspace source threads. */
  worktreeForkCarryChanges: Schema.optionalKey(Schema.Boolean),
  /** Answers `issues.linkedThreads`, the threads an issue is linked to. */
  issueLinkedThreads: Schema.optionalKey(Schema.Boolean),
  /** `review.getDiffPreview` answers a group of `files`; older servers ignore the list. */
  reviewFileGroups: Schema.optionalKey(Schema.Boolean),
  /** Reads linked GitLab issues through `issues.summaries`. */
  gitLabIssueSummaries: Schema.optionalKey(Schema.Boolean),
  /** Keeps more than one account per standalone issue tracker; older servers keep one. */
  issueTrackerAccounts: Schema.optionalKey(Schema.Boolean),
  /** Max count-windowed stream chunks a single WebSocket Ack releases when `?ackWindow=<n>` is set. */
  wsAckWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
  /** Retained so a client can restore the detected name after a settings-only update. */
  defaultLabel: Schema.optionalKey(TrimmedNonEmptyString),
  platform: ExecutionEnvironmentPlatform,
  serverVersion: TrimmedNonEmptyString,
  orchestrationProtocolVersion: Schema.optionalKey(Schema.Int),
  /** Highest migration this server's database holds; absent on older servers. */
  databaseMigration: Schema.optionalKey(Schema.Int),
  /**
   * Whether this machine stays online all day, measured by the server from its own uptime.
   * False marks a machine that is often offline, such as a laptop, so clients do not wait
   * for it or report it as failing. Absent on older servers and until two days are measured.
   */
  alwaysOn: Schema.optionalKey(Schema.Boolean),
  capabilities: ExecutionEnvironmentCapabilities,
});
export type ExecutionEnvironmentDescriptor = typeof ExecutionEnvironmentDescriptor.Type;

export const RepositoryIdentityLocator = Schema.Struct({
  source: Schema.Literal("git-remote"),
  remoteName: GitRefName,
  remoteUrl: TrimmedNonEmptyString,
});
export type RepositoryIdentityLocator = typeof RepositoryIdentityLocator.Type;

export const RepositoryOrigin = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  remoteUrl: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RepositoryOrigin = typeof RepositoryOrigin.Type;

const GitRepository = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  webUrl: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(SourceControlProviderKind),
});

export const RepositoryIdentity = Schema.Struct({
  ...GitRepository.fields,
  /** Work tree root, or the git dir for a bare repository. */
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  origin: Schema.optionalKey(RepositoryOrigin),
  issueRepository: Schema.optionalKey(Schema.NullOr(GitRepository)),
  hasLocalOrigin: Schema.optionalKey(Schema.Literal(true)),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

export function repositoryIssueKind(identity: RepositoryIdentity | null | undefined) {
  return identity?.issueRepository === undefined
    ? identity?.provider
    : identity.issueRepository?.provider;
}

export function repositoryGroupingKeyOf(identity: RepositoryIdentity): string {
  return identity.origin?.canonicalKey ?? identity.canonicalKey;
}

export function repositoryGroupingDisplayNameOf(identity: RepositoryIdentity): string | undefined {
  return identity.origin
    ? (identity.origin.displayName ?? identity.origin.canonicalKey)
    : identity.displayName;
}

export const ScopedProjectRef = Schema.Struct({
  environmentId: EnvironmentId,
  projectId: ProjectId,
});
export type ScopedProjectRef = typeof ScopedProjectRef.Type;

export const ScopedThreadRef = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
});
export type ScopedThreadRef = typeof ScopedThreadRef.Type;
