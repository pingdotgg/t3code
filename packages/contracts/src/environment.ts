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
  issues: Schema.optionalKey(Schema.Boolean),
  /** Side chats: hidden `lineage.sideChat` forks. Older servers ignore the fork flag. */
  sideChats: Schema.optionalKey(Schema.Boolean),
  vcsBranchStatus: Schema.optionalKey(Schema.Boolean),
  /** Every protocol-2 server sends this; older mobile builds still read it. */
  inlineMessageContext: Schema.optionalKey(Schema.Boolean),
  requiredWorktreeBootstrap: Schema.optionalKey(Schema.Boolean),
  worktreeLaunchWithoutBaseRef: Schema.optionalKey(Schema.Boolean),
  threadSettlement: Schema.optionalKey(Schema.Boolean),
  threadAutoSettlement: Schema.optionalKey(Schema.Boolean),
  storageCleanup: Schema.optionalKey(Schema.Boolean),
  storageCleanupRun: Schema.optionalKey(Schema.Boolean),
  /** Honors the deleteOldToolCalls setting. */
  deleteOldToolCalls: Schema.optionalKey(Schema.Boolean),
  databaseStorage: Schema.optionalKey(Schema.Boolean),
  otlpEndpointCheck: Schema.optionalKey(Schema.Boolean),
  /** Settings patches take `{ update }` text generator entries; older servers reject them. */
  textGeneratorUpdates: Schema.optionalKey(Schema.Boolean),
  agentMcpServerUpdates: Schema.optionalKey(Schema.Boolean),
  /** Settings patches take `setProjectMcpServer`; older servers drop it. */
  projectMcpServerEdits: Schema.optionalKey(Schema.Boolean),
  /** Serves `server.checkSecretSource`; hide the secret check where it is absent. */
  secretSourceCheck: Schema.optionalKey(Schema.Boolean),
  projectWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  settledWorktreeCleanup: Schema.optionalKey(Schema.Boolean),
  worktreesDirectory: Schema.optionalKey(Schema.Boolean),
  /** Sent by servers that honor the fastWorktreeCheckout setting. */
  fastWorktreeCheckout: Schema.optionalKey(Schema.Boolean),
  createWorktreeAhead: Schema.optionalKey(Schema.Boolean),
  threadAutoSettlementScope: Schema.optionalKey(Schema.Boolean),
  threadRestartContinuation: Schema.optionalKey(Schema.Boolean),
  projectSettingsOverrides: Schema.optionalKey(Schema.Boolean),
  /** Hide the switch when absent; older servers silently drop per-project provider patches. */
  projectProviderInstanceOverrides: Schema.optionalKey(Schema.Boolean),
  threadSnooze: Schema.optionalKey(Schema.Boolean),
  /** Serves `orchestration.forceStopThread`; hide Force stop where it is absent. */
  threadForceStop: Schema.optionalKey(Schema.Boolean),
  /** Sends `hostPressureUpdated` to config subscribers that ask for it. */
  hostPressure: Schema.optionalKey(Schema.Boolean),
  /** Every protocol-2 server sends this; older mobile builds still read it. */
  environmentThemes: Schema.optionalKey(Schema.Boolean),
  usageLimitSources: Schema.optionalKey(Schema.Boolean),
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
  /** Absent on older servers and on Windows hosts, which cannot stop a discovered server. */
  localServerStop: Schema.optionalKey(Schema.Boolean),
  /** Honors `enablePreviewTunnel`; hide the switch where absent, since the tunnel stays on there. */
  previewTunnelSetting: Schema.optionalKey(Schema.Boolean),
  threadPullRequests: Schema.optionalKey(Schema.Boolean),
  threadPullRequestWatch: Schema.optionalKey(Schema.Boolean),
  pullRequestStackActions: Schema.optionalKey(Schema.Boolean),
  serverSelfUpdate: Schema.optionalKey(ServerSelfUpdateCapability),
  /** Server answers server.getNpmRelease using its configured npm registry. */
  npmReleaseLookup: Schema.optionalKey(Schema.Boolean),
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
  /** projects.readFile and projects.writeFile honor `encoding`. Older servers ignore it. */
  base64FileTransfer: Schema.optionalKey(Schema.Boolean),
  /** Opens Windows drive paths (`C:/x`): on Windows, and on Linux under WSL. Older servers omit it. */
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
  /** Thread shells carry `handoffBlocked`. Older servers hide held runs from the shell and never
      send it, so its absence there does not mean a move would be accepted. */
  threadHandoffBlocked: Schema.optionalKey(Schema.Boolean),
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
  /** `t3_thread_wait` with `untilDelegatedWorkSettled` names the waited run's own answer as
      `resultRun`, never a run another send started or its restart. */
  runScopedThreadWait: Schema.optionalKey(Schema.Boolean),
  /** Accepts `t3_thread_import`, for threads handed off here from a linked environment. */
  threadImport: Schema.optionalKey(Schema.Boolean),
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
  /** Both modes forward AAC to compatible providers. Decode also supports local STT and WAV-only providers. */
  voiceM4a: Schema.optionalKey(Schema.Literals(["passthrough", "decode"])),
  /**
   * The server config's flags of the same names. A server that names them here lets a client
   * load the shell snapshot before the socket opens, and answers its `resumeFrom`.
   */
  shellThreadFamilies: Schema.optionalKey(Schema.Boolean),
  shellOlderSettled: Schema.optionalKey(Schema.Boolean),
  /** Answers `server.getWrappedHistory`. */
  wrappedHistory: Schema.optionalKey(Schema.Boolean),
  htmlPreviewTheme: Schema.optionalKey(Schema.Boolean),
  /** Publishes a pull request refresh when linked-thread answers change; older servers need polling. */
  linkedThreadRefreshes: Schema.optionalKey(Schema.Boolean),
  /** Honors the `agentFeedback` setting; older servers drop it, so hide its switch where absent. */
  agentFeedback: Schema.optionalKey(Schema.Boolean),
  /** Honors the saved `telemetryTier` and serves `server.setTelemetryTier`. */
  telemetryTiers: Schema.optionalKey(Schema.Boolean),
  /** Answers `issues.linkedThreads`, the threads an issue is linked to. */
  issueLinkedThreads: Schema.optionalKey(Schema.Boolean),
  /** Answers `guestShare.list`, the threads shared through a guest link. */
  guestShareList: Schema.optionalKey(Schema.Boolean),
  /** `review.getDiffPreview` answers a group of `files`; older servers ignore the list. */
  reviewFileGroups: Schema.optionalKey(Schema.Boolean),
  /** Reads linked GitLab issues through `issues.summaries`. */
  gitLabIssueSummaries: Schema.optionalKey(Schema.Boolean),
  /** Keeps more than one account per standalone issue tracker; older servers keep one. */
  issueTrackerAccounts: Schema.optionalKey(Schema.Boolean),
  /** Follows the relay's signed mint key manifests; older servers trust only the key pinned at link. */
  cloudMintKeyManifests: Schema.optionalKey(Schema.Boolean),
  /** Max count-windowed stream chunks a single WebSocket Ack releases when `?ackWindow=<n>` is set. */
  wsAckWindow: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
export type ExecutionEnvironmentCapabilities = typeof ExecutionEnvironmentCapabilities.Type;

export const ExecutionEnvironmentDescriptor = Schema.Struct({
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString,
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

export const RepositoryIdentity = Schema.Struct({
  canonicalKey: TrimmedNonEmptyString,
  locator: RepositoryIdentityLocator,
  webUrl: Schema.optionalKey(TrimmedNonEmptyString),
  /** Work tree root, or the git dir for a bare repository. */
  rootPath: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  /**
   * The path the server is mounted below, `gitlab` for `https://host/gitlab/team/app`. Repository
   * names from web addresses start with it; the server's own name for the repository, which an SSH
   * remote has, does not.
   */
  serverPath: Schema.optionalKey(TrimmedNonEmptyString),
  provider: Schema.optionalKey(SourceControlProviderKind),
  owner: Schema.optionalKey(TrimmedNonEmptyString),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  origin: Schema.optionalKey(RepositoryOrigin),
});
export type RepositoryIdentity = typeof RepositoryIdentity.Type;

export function repositoryGroupingKeyOf(identity: RepositoryIdentity): string {
  return identity.origin?.canonicalKey ?? identity.canonicalKey;
}

/**
 * A `repository` named as its web address does, as its server names it and people read it: without
 * the path that starts the address. Keys and links keep it whole.
 */
export function repositoryLabel(repository: string, serverPath: string | undefined): string {
  if (!serverPath || !repository.toLowerCase().startsWith(`${serverPath.toLowerCase()}/`)) {
    return repository;
  }
  const name = repository.slice(serverPath.length + 1);
  // A group can be called like the path, but a web address has a group and a project after it.
  return name.includes("/") ? name : repository;
}

const WEB_REMOTE = /^https?:/iu;

/** Whether `identity` is named by its SSH remote: the server's own name, which has no path. */
function hasServerNativeName(identity: RepositoryIdentity): boolean {
  return !WEB_REMOTE.test(identity.locator.remoteUrl);
}

/**
 * The names on `identity`'s server that its SSH remotes give: its own, and that of a fork's origin,
 * whose issues are filed under it.
 */
export function serverNativeNames(identity: RepositoryIdentity): ReadonlyArray<string> {
  const names: Array<string> = [];
  if (identity.displayName && hasServerNativeName(identity)) names.push(identity.displayName);
  const { origin } = identity;
  const [originHost, ...originPath] = origin?.canonicalKey.split("/") ?? [];
  if (
    origin?.remoteUrl !== undefined &&
    !WEB_REMOTE.test(origin.remoteUrl) &&
    originHost === identity.canonicalKey.split("/")[0]
  ) {
    names.push(origin.displayName ?? originPath.join("/"));
  }
  return names;
}

/** The repository's own name for people. */
export function repositoryIdentityLabel(identity: RepositoryIdentity): string | undefined {
  const { displayName, serverPath } = identity;
  return displayName && !hasServerNativeName(identity)
    ? repositoryLabel(displayName, serverPath)
    : displayName;
}

export function repositoryGroupingDisplayNameOf(identity: RepositoryIdentity): string | undefined {
  const { origin } = identity;
  if (origin === undefined) return repositoryIdentityLabel(identity);
  const name = origin.displayName ?? origin.canonicalKey;
  // Only a web address on the same server contains the path. Elsewhere, and in an SSH remote, a
  // first part called like it is a group.
  const containsPath =
    WEB_REMOTE.test(origin.remoteUrl ?? "") &&
    origin.canonicalKey.split("/")[0] === identity.canonicalKey.split("/")[0];
  return containsPath ? repositoryLabel(name, identity.serverPath) : name;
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
