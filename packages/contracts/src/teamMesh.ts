import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";

/** Public browser landing path for a reusable team join link (`https://<hub>/join#<token>`). */
export const TEAM_JOIN_PAGE_PATH = "/join";
export const TEAM_JOIN_PREVIEW_ROUTE = "/api/t4/team/join/preview";
export const TEAM_JOIN_SUBMIT_ROUTE = "/api/t4/team/join/submit";
export const TEAM_JOIN_STATUS_ROUTE = "/api/t4/team/join/status";

/** Hub reverse-proxy prefix for reaching tailnet/tunneled team machines through one public URL. */
export const TEAM_MACHINE_PROXY_PREFIX = "/api/t4/proxy";
export const TEAM_PROXY_AUTH_HEADER = "x-t4-hub-authorization";
export const TEAM_PROXY_TICKET_PARAM = "hubTicket";
export const TEAM_PROXY_PREFIX_HEADER = "x-forwarded-prefix";

/** Machine onboarding & outbound reverse-tunnel routes for teammates sharing machines from behind NAT. */
export const TEAM_MACHINE_ONBOARD_ROUTE = "/api/t4/team/machines/onboard";
export const TEAM_MACHINE_TUNNEL_ROUTE = "/api/t4/team/tunnel";

export const TeamJoinLinkId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("TeamJoinLinkId"),
);
export type TeamJoinLinkId = typeof TeamJoinLinkId.Type;

export const TeamJoinRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("TeamJoinRequestId"),
);
export type TeamJoinRequestId = typeof TeamJoinRequestId.Type;

export const TeamJoinApprovalMode = Schema.Literals(["instant", "approval"]);
export type TeamJoinApprovalMode = typeof TeamJoinApprovalMode.Type;

export const TeamJoinRole = Schema.Literals(["member", "admin"]);
export type TeamJoinRole = typeof TeamJoinRole.Type;

export const TeamMachineAccessLevel = Schema.Literals([
  "none",
  "spectate",
  "collaborate",
  "operate",
  "admin",
]);
export type TeamMachineAccessLevel = typeof TeamMachineAccessLevel.Type;

/** Per-machine resource and capability guardrails for a teammate or role. */
export const TeamMachineResourceQuota = Schema.Struct({
  /** Max simultaneously active runs started by this teammate on this machine; null = unlimited. */
  maxConcurrentThreads: Schema.NullOr(PositiveInt),
  /** Ceiling on provider runtime mode for this teammate on this machine; null = machine default. */
  maxRuntimeMode: Schema.NullOr(RuntimeMode),
  /** Whether the teammate can open/use shell terminals on this machine. */
  allowTerminal: Schema.Boolean,
  /** Restrict to specific project IDs on this machine; null = all projects. */
  allowedProjectIds: Schema.NullOr(Schema.Array(TrimmedNonEmptyString)),
  /** Restrict to specific provider drivers on this machine; null = all providers. */
  allowedProviders: Schema.NullOr(Schema.Array(TrimmedNonEmptyString)),
  /** Daily token budget across this machine's shared keys; null = unlimited. */
  dailyTokenBudget: Schema.NullOr(PositiveInt),
  /** Whether this teammate may attach and run with their own provider subscription/API keys. */
  allowBringOwnSubscription: Schema.Boolean,
});
export type TeamMachineResourceQuota = typeof TeamMachineResourceQuota.Type;

export const DEFAULT_TEAM_MACHINE_QUOTA: TeamMachineResourceQuota = {
  maxConcurrentThreads: 3,
  maxRuntimeMode: null,
  allowTerminal: true,
  allowedProjectIds: null,
  allowedProviders: null,
  dailyTokenBudget: null,
  allowBringOwnSubscription: true,
};

export const TeamMachineAccessGrant = Schema.Struct({
  companyProjectId: ProjectId,
  environmentId: EnvironmentId,
  /** `"everyone"`, `"role:member"`, `"role:admin"`, or `"member:<id>"`. */
  subject: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  accessLevel: TeamMachineAccessLevel,
  quota: TeamMachineResourceQuota,
  updatedAt: IsoDateTime,
});
export type TeamMachineAccessGrant = typeof TeamMachineAccessGrant.Type;

export const TeamMachineAccessListInput = Schema.Struct({
  companyProjectId: ProjectId,
  environmentId: Schema.optionalKey(EnvironmentId),
});
export type TeamMachineAccessListInput = typeof TeamMachineAccessListInput.Type;

export const TeamMachineAccessListResult = Schema.Struct({
  grants: Schema.Array(TeamMachineAccessGrant),
});
export type TeamMachineAccessListResult = typeof TeamMachineAccessListResult.Type;

export const TeamMachineAccessSetInput = Schema.Struct({
  companyProjectId: ProjectId,
  environmentId: EnvironmentId,
  subject: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  accessLevel: TeamMachineAccessLevel,
  quota: Schema.optionalKey(TeamMachineResourceQuota),
});
export type TeamMachineAccessSetInput = typeof TeamMachineAccessSetInput.Type;

export const TeamMachineAccessDeleteInput = Schema.Struct({
  companyProjectId: ProjectId,
  environmentId: EnvironmentId,
  subject: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type TeamMachineAccessDeleteInput = typeof TeamMachineAccessDeleteInput.Type;

export const TeamMachineAccessDeleteResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type TeamMachineAccessDeleteResult = typeof TeamMachineAccessDeleteResult.Type;

/** Metadata for a reusable team join link (the secret token is only returned once at creation). */
export const TeamJoinLink = Schema.Struct({
  id: TeamJoinLinkId,
  companyProjectId: ProjectId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  defaultRole: TeamJoinRole,
  approvalMode: TeamJoinApprovalMode,
  defaultMachineIds: Schema.Array(EnvironmentId),
  defaultAccessLevel: TeamMachineAccessLevel,
  defaultQuota: TeamMachineResourceQuota,
  maxUses: Schema.NullOr(PositiveInt),
  useCount: NonNegativeInt,
  createdAt: IsoDateTime,
  expiresAt: Schema.NullOr(IsoDateTime),
  revokedAt: Schema.NullOr(IsoDateTime),
});
export type TeamJoinLink = typeof TeamJoinLink.Type;

export const TeamJoinLinkCreateInput = Schema.Struct({
  companyProjectId: ProjectId,
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  defaultRole: Schema.optionalKey(TeamJoinRole),
  approvalMode: Schema.optionalKey(TeamJoinApprovalMode),
  defaultMachineIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
  defaultAccessLevel: Schema.optionalKey(TeamMachineAccessLevel),
  defaultQuota: Schema.optionalKey(TeamMachineResourceQuota),
  maxUses: Schema.optionalKey(Schema.NullOr(PositiveInt)),
  ttlHours: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 24 * 365 })),
  ),
});
export type TeamJoinLinkCreateInput = typeof TeamJoinLinkCreateInput.Type;

export const TeamJoinLinkCreateResult = Schema.Struct({
  link: TeamJoinLink,
  /** Full shareable URL (`https://<hub>/join#<token>`). Shown once on creation. */
  url: TrimmedNonEmptyString,
  isPublicTailscale: Schema.Boolean,
  publicHostNotice: Schema.optionalKey(Schema.String),
});
export type TeamJoinLinkCreateResult = typeof TeamJoinLinkCreateResult.Type;

export const TeamJoinLinkListInput = Schema.Struct({
  companyProjectId: ProjectId,
});
export type TeamJoinLinkListInput = typeof TeamJoinLinkListInput.Type;

export const TeamJoinLinkListResult = Schema.Struct({
  links: Schema.Array(TeamJoinLink),
});
export type TeamJoinLinkListResult = typeof TeamJoinLinkListResult.Type;

export const TeamJoinLinkRevokeInput = Schema.Struct({
  linkId: TeamJoinLinkId,
});
export type TeamJoinLinkRevokeInput = typeof TeamJoinLinkRevokeInput.Type;

export const TeamJoinLinkRevokeResult = Schema.Struct({
  revoked: Schema.Boolean,
});
export type TeamJoinLinkRevokeResult = typeof TeamJoinLinkRevokeResult.Type;

export const TeamJoinRequestStatus = Schema.Literals(["pending", "approved", "declined"]);
export type TeamJoinRequestStatus = typeof TeamJoinRequestStatus.Type;

export const TeamJoinRequest = Schema.Struct({
  id: TeamJoinRequestId,
  linkId: TeamJoinLinkId,
  companyProjectId: ProjectId,
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  email: Schema.NullOr(Schema.String),
  requestedRole: TeamJoinRole,
  status: TeamJoinRequestStatus,
  memberId: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
  resolvedBy: Schema.NullOr(Schema.String),
});
export type TeamJoinRequest = typeof TeamJoinRequest.Type;

export const TeamJoinRequestListInput = Schema.Struct({
  companyProjectId: Schema.optionalKey(ProjectId),
});
export type TeamJoinRequestListInput = typeof TeamJoinRequestListInput.Type;

export const TeamJoinRequestListResult = Schema.Struct({
  requests: Schema.Array(TeamJoinRequest),
});
export type TeamJoinRequestListResult = typeof TeamJoinRequestListResult.Type;

export const TeamJoinRequestResolveInput = Schema.Struct({
  requestId: TeamJoinRequestId,
  decision: Schema.Literals(["approve", "decline"]),
  role: Schema.optionalKey(TeamJoinRole),
  machineIds: Schema.optionalKey(Schema.Array(EnvironmentId)),
});
export type TeamJoinRequestResolveInput = typeof TeamJoinRequestResolveInput.Type;

/** Unauthenticated HTTP preview request for a public join link. */
export const TeamJoinPreviewRequest = Schema.Struct({
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type TeamJoinPreviewRequest = typeof TeamJoinPreviewRequest.Type;

export const TeamJoinPublicPreview = Schema.Struct({
  companyName: Schema.String,
  hubLabel: Schema.String,
  approvalMode: TeamJoinApprovalMode,
  defaultRole: TeamJoinRole,
  machineCount: NonNegativeInt,
});
export type TeamJoinPublicPreview = typeof TeamJoinPublicPreview.Type;

export const TeamJoinSubmitRequest = Schema.Struct({
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  name: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  email: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(160))),
});
export type TeamJoinSubmitRequest = typeof TeamJoinSubmitRequest.Type;

export const TeamJoinSubmitResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("joined"),
    memberId: TrimmedNonEmptyString,
    credential: TrimmedNonEmptyString,
    expiresAt: IsoDateTime,
    companyProjectId: ProjectId,
  }),
  Schema.Struct({
    status: Schema.Literal("pending"),
    requestId: TeamJoinRequestId,
    /** One-time claim secret kept in the waiting browser to collect the credential once approved. */
    claimSecret: TrimmedNonEmptyString,
  }),
]);
export type TeamJoinSubmitResult = typeof TeamJoinSubmitResult.Type;

export const TeamJoinStatusRequest = Schema.Struct({
  requestId: TeamJoinRequestId,
  claimSecret: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
});
export type TeamJoinStatusRequest = typeof TeamJoinStatusRequest.Type;

export const TeamJoinStatusResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("pending") }),
  Schema.Struct({ status: Schema.Literal("declined") }),
  Schema.Struct({
    status: Schema.Literal("approved"),
    memberId: TrimmedNonEmptyString,
    credential: TrimmedNonEmptyString,
    expiresAt: IsoDateTime,
    companyProjectId: ProjectId,
  }),
]);
export type TeamJoinStatusResult = typeof TeamJoinStatusResult.Type;

/** Brokered access for a teammate's client to connect to a company machine via the Hub proxy. */
export const TeamMachineBrokerInput = Schema.Struct({
  companyProjectId: ProjectId,
  environmentId: EnvironmentId,
});
export type TeamMachineBrokerInput = typeof TeamMachineBrokerInput.Type;

export const TeamMachineBrokerResult = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("ready"),
    environmentId: EnvironmentId,
    label: Schema.String,
    credential: TrimmedNonEmptyString,
    expiresAt: IsoDateTime,
    /** Relative proxy path on the Hub origin (`/api/t4/proxy/<environmentId>`). */
    proxyBasePath: TrimmedNonEmptyString,
    /** Direct/tailnet URLs the client may optionally try when on the same tailnet. */
    directUrls: Schema.Array(TrimmedNonEmptyString),
    /** Short-lived bearer ticket authorizing the Hub proxy hop for non-cookie clients. */
    hubProxyTicket: TrimmedNonEmptyString,
    accessLevel: TeamMachineAccessLevel,
    quota: TeamMachineResourceQuota,
  }),
  Schema.Struct({
    type: Schema.Literal("unavailable"),
    environmentId: EnvironmentId,
    label: Schema.String,
    reason: Schema.Literals([
      "denied",
      "not_linked",
      "link_access",
      "unreachable",
      "version",
      "refused",
    ]),
    message: Schema.String,
  }),
]);
export type TeamMachineBrokerResult = typeof TeamMachineBrokerResult.Type;

export const TeamProxyTicketResult = Schema.Struct({
  ticket: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type TeamProxyTicketResult = typeof TeamProxyTicketResult.Type;

/** Live status of machines connected to the Hub mesh (Tailscale peer-link or outbound tunnel). */
export const TeamMeshMachineStatus = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  transport: Schema.Literals(["home", "peer_link", "outbound_tunnel", "unlinked"]),
  online: Schema.Boolean,
  proxyBasePath: Schema.NullOr(TrimmedNonEmptyString),
  ownerMemberId: Schema.NullOr(Schema.String),
  myAccessLevel: TeamMachineAccessLevel,
  myQuota: TeamMachineResourceQuota,
});
export type TeamMeshMachineStatus = typeof TeamMeshMachineStatus.Type;

export const TeamMeshMachinesInput = Schema.Struct({
  companyProjectId: ProjectId,
});
export type TeamMeshMachinesInput = typeof TeamMeshMachinesInput.Type;

export const TeamMeshMachinesResult = Schema.Struct({
  machines: Schema.Array(TeamMeshMachineStatus),
});
export type TeamMeshMachinesResult = typeof TeamMeshMachinesResult.Type;

/** One-time token for onboarding a teammate's machine into the Hub mesh (Tailscale or NAT tunnel). */
export const TeamMachineOnboardTokenCreateInput = Schema.Struct({
  companyProjectId: ProjectId,
  label: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(120))),
  shareWithTeam: Schema.optionalKey(Schema.Boolean),
  defaultAccessLevel: Schema.optionalKey(TeamMachineAccessLevel),
});
export type TeamMachineOnboardTokenCreateInput = typeof TeamMachineOnboardTokenCreateInput.Type;

export const TeamMachineOnboardTokenResult = Schema.Struct({
  token: TrimmedNonEmptyString,
  hubUrl: TrimmedNonEmptyString,
  command: TrimmedNonEmptyString,
  expiresAt: IsoDateTime,
});
export type TeamMachineOnboardTokenResult = typeof TeamMachineOnboardTokenResult.Type;

export const TeamMachineOnboardRequest = Schema.Struct({
  token: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  environmentId: EnvironmentId,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  urls: Schema.Array(TrimmedNonEmptyString),
  /** Pairing code minted on the joining machine so the Hub can link to it over Tailscale/HTTPS. */
  peerPairingCode: Schema.optionalKey(TrimmedNonEmptyString),
  /** True when the machine sits behind NAT and wants an outbound reverse tunnel credential. */
  requestTunnel: Schema.optionalKey(Schema.Boolean),
});
export type TeamMachineOnboardRequest = typeof TeamMachineOnboardRequest.Type;

export const TeamMachineOnboardResponse = Schema.Struct({
  linked: Schema.Boolean,
  companyProjectId: ProjectId,
  tunnelToken: Schema.optionalKey(TrimmedNonEmptyString),
  tunnelUrl: Schema.optionalKey(TrimmedNonEmptyString),
});
export type TeamMachineOnboardResponse = typeof TeamMachineOnboardResponse.Type;

export const ThreadShareMode = Schema.Literals(["private", "shared", "team"]);
export type ThreadShareMode = typeof ThreadShareMode.Type;

export const ThreadSharingState = Schema.Struct({
  threadId: ThreadId,
  mode: ThreadShareMode,
  collaboratorMemberIds: Schema.Array(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});
export type ThreadSharingState = typeof ThreadSharingState.Type;

export const ThreadSharingGetInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadSharingGetInput = typeof ThreadSharingGetInput.Type;

export const ThreadSharingSetInput = Schema.Struct({
  threadId: ThreadId,
  mode: ThreadShareMode,
  collaboratorMemberIds: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ThreadSharingSetInput = typeof ThreadSharingSetInput.Type;

export const ThreadPresenceViewer = Schema.Struct({
  sessionId: TrimmedNonEmptyString,
  memberId: Schema.NullOr(Schema.String),
  name: TrimmedNonEmptyString,
  typing: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type ThreadPresenceViewer = typeof ThreadPresenceViewer.Type;

export const ThreadPresenceUpdateInput = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  typing: Schema.optionalKey(Schema.Boolean),
});
export type ThreadPresenceUpdateInput = typeof ThreadPresenceUpdateInput.Type;

export const TeamPresenceSnapshot = Schema.Struct({
  /** Thread ID -> live viewers currently watching/typing in that thread. */
  byThread: Schema.Record(Schema.String, Schema.Array(ThreadPresenceViewer)),
  /** All currently online humans on this machine. */
  online: Schema.Array(
    Schema.Struct({
      sessionId: TrimmedNonEmptyString,
      memberId: Schema.NullOr(Schema.String),
      name: TrimmedNonEmptyString,
      activeThreadId: Schema.NullOr(ThreadId),
      updatedAt: IsoDateTime,
    }),
  ),
});
export type TeamPresenceSnapshot = typeof TeamPresenceSnapshot.Type;

export const ThreadNoteId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("ThreadNoteId"),
);
export type ThreadNoteId = typeof ThreadNoteId.Type;

export const ThreadTeamNote = Schema.Struct({
  id: ThreadNoteId,
  threadId: ThreadId,
  authorMemberId: Schema.NullOr(Schema.String),
  authorName: TrimmedNonEmptyString,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  mentions: Schema.Array(TrimmedNonEmptyString),
  createdAt: IsoDateTime,
});
export type ThreadTeamNote = typeof ThreadTeamNote.Type;

export const ThreadTeamNoteListInput = Schema.Struct({
  threadId: ThreadId,
});
export type ThreadTeamNoteListInput = typeof ThreadTeamNoteListInput.Type;

export const ThreadTeamNoteListResult = Schema.Struct({
  notes: Schema.Array(ThreadTeamNote),
});
export type ThreadTeamNoteListResult = typeof ThreadTeamNoteListResult.Type;

export const ThreadTeamNoteAddInput = Schema.Struct({
  threadId: ThreadId,
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(4000)),
  mentions: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type ThreadTeamNoteAddInput = typeof ThreadTeamNoteAddInput.Type;

export const ThreadInboxId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("ThreadInboxId"),
);
export type ThreadInboxId = typeof ThreadInboxId.Type;

export const ThreadInboxItem = Schema.Struct({
  id: ThreadInboxId,
  threadId: ThreadId,
  threadTitle: Schema.String,
  fromMemberId: Schema.NullOr(Schema.String),
  fromName: TrimmedNonEmptyString,
  /** `null` targets the machine owner. */
  toMemberId: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type ThreadInboxItem = typeof ThreadInboxItem.Type;

export const ThreadSendToTeammateInput = Schema.Struct({
  threadId: ThreadId,
  /** `null` sends to the machine owner. */
  toMemberId: Schema.NullOr(TrimmedNonEmptyString),
  note: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
  /** Also grant collaborator access on this thread if it was private (default true). */
  grantCollaborator: Schema.optionalKey(Schema.Boolean),
});
export type ThreadSendToTeammateInput = typeof ThreadSendToTeammateInput.Type;

export const ThreadInboxListResult = Schema.Struct({
  items: Schema.Array(ThreadInboxItem),
});
export type ThreadInboxListResult = typeof ThreadInboxListResult.Type;

export const ThreadInboxResolveInput = Schema.Struct({
  inboxId: ThreadInboxId,
});
export type ThreadInboxResolveInput = typeof ThreadInboxResolveInput.Type;

export const ThreadInboxResolveResult = Schema.Struct({
  resolved: Schema.Boolean,
});
export type ThreadInboxResolveResult = typeof ThreadInboxResolveResult.Type;

export const MemberProviderAccountId = TrimmedNonEmptyString.check(Schema.isMaxLength(64)).pipe(
  Schema.brand("MemberProviderAccountId"),
);
export type MemberProviderAccountId = typeof MemberProviderAccountId.Type;

export const MemberProviderAuthKind = Schema.Literals(["api_key", "oauth_token"]);
export type MemberProviderAuthKind = typeof MemberProviderAuthKind.Type;

export const MemberProviderAccount = Schema.Struct({
  id: MemberProviderAccountId,
  /** `null` for owner's personal BYOS entry; otherwise teammate's memberId. */
  memberId: Schema.NullOr(Schema.String),
  driver: ProviderDriverKind,
  displayName: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  authKind: MemberProviderAuthKind,
  envVarName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** The managed provider instance ID created on this machine for this member's subscription. */
  providerInstanceId: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MemberProviderAccount = typeof MemberProviderAccount.Type;

export const MemberProviderAccountListResult = Schema.Struct({
  accounts: Schema.Array(MemberProviderAccount),
});
export type MemberProviderAccountListResult = typeof MemberProviderAccountListResult.Type;

export const MemberProviderAccountSaveInput = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: TrimmedNonEmptyString.check(Schema.isMaxLength(80)),
  authKind: Schema.optionalKey(MemberProviderAuthKind),
  envVarName: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
  /** Secret API key or subscription token; stored only in ServerSecretStore, never returned. */
  secretValue: TrimmedNonEmptyString.check(Schema.isMaxLength(4096)),
});
export type MemberProviderAccountSaveInput = typeof MemberProviderAccountSaveInput.Type;

export const MemberProviderAccountRemoveInput = Schema.Struct({
  accountId: MemberProviderAccountId,
});
export type MemberProviderAccountRemoveInput = typeof MemberProviderAccountRemoveInput.Type;

export const MemberProviderAccountRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type MemberProviderAccountRemoveResult = typeof MemberProviderAccountRemoveResult.Type;

export const TeamMeshFailureReason = Schema.Literals([
  "invalid",
  "not_found",
  "forbidden",
  "expired",
  "exhausted",
  "conflict",
  "unavailable",
  "storage",
]);
export type TeamMeshFailureReason = typeof TeamMeshFailureReason.Type;

export class TeamMeshError extends Schema.TaggedError<TeamMeshError>()("TeamMeshError", {
  reason: TeamMeshFailureReason,
  message: Schema.String,
}) {}
