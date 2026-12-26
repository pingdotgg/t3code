import {
  AuthAccessWriteScope,
  COMPANY_ADMIN_SCOPES,
  COMPANY_MEMBER_SCOPES,
  companyMemberIdFromSubject,
  companyMemberSubject,
} from "@t3tools/contracts/auth";
import {
  type AuthSessionId,
  type EnvironmentId,
  type IsoDateTime,
  type ProjectId,
} from "@t3tools/contracts/baseSchemas";
import { CompanyBrainCollectionId } from "@t3tools/contracts/companyBrain";
import {
  ProviderInstanceEnvironmentVariableName,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_TEAM_MACHINE_QUOTA,
  MemberProviderAccountId,
  TEAM_JOIN_PAGE_PATH,
  TEAM_MACHINE_PROXY_PREFIX,
  TEAM_MACHINE_TUNNEL_ROUTE,
  TeamJoinLinkId,
  TeamJoinRequestId,
  TeamMachineAccessLevel,
  TeamMachineResourceQuota,
  TeamMeshError,
  type MemberProviderAccount,
  type MemberProviderAccountRemoveInput,
  type MemberProviderAccountSaveInput,
  type TeamJoinLink,
  type TeamJoinLinkCreateInput,
  type TeamJoinLinkCreateResult,
  type TeamJoinPublicPreview,
  type TeamJoinRequest,
  type TeamJoinRequestResolveInput,
  type TeamJoinRole,
  type TeamJoinStatusResult,
  type TeamJoinSubmitRequest,
  type TeamJoinSubmitResult,
  type TeamMachineAccessDeleteInput,
  type TeamMachineAccessGrant,
  type TeamMachineAccessSetInput,
  type TeamMachineBrokerInput,
  type TeamMachineBrokerResult,
  type TeamMachineOnboardRequest,
  type TeamMachineOnboardResponse,
  type TeamMachineOnboardTokenCreateInput,
  type TeamMachineOnboardTokenResult,
  type TeamMeshMachineStatus,
  type TeamProxyTicketResult,
} from "@t3tools/contracts/teamMesh";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import * as NetService from "@t3tools/shared/Net";
import { ensureTailscaleFunnel } from "@t3tools/tailscale";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as SqlClient from "effect/sql/SqlClient";

import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as PayloadSigner from "../../auth/PayloadSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { base64UrlEncode, timingSafeEqualBase64Url } from "../../auth/utils.ts";
import * as CompanyBrain from "../../companyBrain/CompanyBrain.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerClientPairing from "../../peer/PeerClientPairing.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as MachineTunnelHub from "./MachineTunnelHub.ts";
import {
  isAdminSession,
  resolveEffectiveMachineAccess,
  scopesForMachineAccess,
} from "./teamAccessPolicy.ts";

const PROXY_TICKET_SIGNER_NAME = "t4-team-proxy-ticket-key";
const PROXY_TICKET_TTL = Duration.hours(4);
const ONBOARD_TOKEN_TTL = Duration.hours(2);
const JOIN_CREDENTIAL_TTL = Duration.minutes(30);
const FUNNEL_TIMEOUT = Duration.seconds(10);
const MEMBERS_COLLECTION = CompanyBrainCollectionId.make("members");
const MACHINES_COLLECTION = CompanyBrainCollectionId.make("machines");

const decodeQuotaJson = Schema.decodeUnknownOption(Schema.fromJsonString(TeamMachineResourceQuota));
const encodeQuotaJson = Schema.encodeSync(Schema.fromJsonString(TeamMachineResourceQuota));
const decodeEnvIdsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const encodeEnvIdsJson = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccessLevel = Schema.decodeUnknownOption(TeamMachineAccessLevel);
const decodeEnvVarName = Schema.decodeOption(ProviderInstanceEnvironmentVariableName);

interface JoinLinkRow {
  readonly id: string;
  readonly company_project_id: string;
  readonly label: string;
  readonly token_hash: string;
  readonly default_role: string;
  readonly approval_mode: string;
  readonly default_machine_ids_json: string;
  readonly default_access_level: string;
  readonly default_quota_json: string;
  readonly max_uses: number | null;
  readonly use_count: number;
  readonly created_at: string;
  readonly expires_at: string | null;
  readonly revoked_at: string | null;
}

interface JoinRequestRow {
  readonly id: string;
  readonly link_id: string;
  readonly company_project_id: string;
  readonly name: string;
  readonly email: string | null;
  readonly requested_role: string;
  readonly claim_secret_hash: string;
  readonly status: string;
  readonly member_id: string | null;
  readonly created_at: string;
  readonly resolved_at: string | null;
  readonly resolved_by: string | null;
}

interface AccessGrantRow {
  readonly company_project_id: string;
  readonly environment_id: string;
  readonly subject: string;
  readonly access_level: string;
  readonly quota_json: string;
  readonly updated_at: string;
}

interface OnboardTokenRow {
  readonly id: string;
  readonly company_project_id: string;
  readonly label: string | null;
  readonly owner_member_id: string | null;
  readonly share_with_team: number;
  readonly default_access_level: string;
  readonly token_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly consumed_at: string | null;
}

interface TunnelRow {
  readonly environment_id: string;
  readonly company_project_id: string;
  readonly label: string;
  readonly owner_member_id: string | null;
  readonly tunnel_token_hash: string;
  readonly created_at: string;
  readonly last_connected_at: string | null;
}

interface MemberProviderRow {
  readonly id: string;
  readonly member_id: string | null;
  readonly driver: string;
  readonly display_name: string;
  readonly auth_kind: string;
  readonly env_var_name: string;
  readonly provider_instance_id: string;
  readonly created_at: string;
  readonly updated_at: string;
}

interface ApprovedJoinClaim {
  readonly memberId: string;
  readonly credential: string;
  readonly expiresAt: IsoDateTime;
  readonly companyProjectId: ProjectId;
}

const ProxyTicketPayload = Schema.Struct({
  sessionId: Schema.String,
  subject: Schema.String,
  exp: Schema.Number,
});
const encodeProxyTicketPayload = Schema.encodeSync(Schema.fromJsonString(ProxyTicketPayload));
const decodeProxyTicketPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(ProxyTicketPayload),
);

const failMesh = (reason: TeamMeshError["reason"], message: string) =>
  new TeamMeshError({ reason, message });

const mapStorageError =
  (message: string) =>
  (cause: unknown): Effect.Effect<never, TeamMeshError> =>
    Effect.logWarning(message, { cause }).pipe(
      Effect.andThen(Effect.fail(failMesh("storage", message))),
    );

const parseQuota = (raw: string): TeamMachineResourceQuota =>
  Option.getOrElse(decodeQuotaJson(raw), () => DEFAULT_TEAM_MACHINE_QUOTA);

const parseAccessLevel = (raw: string): TeamMachineAccessLevel =>
  Option.getOrElse(decodeAccessLevel(raw), () => "none" as const);

const rowToJoinLink = (row: JoinLinkRow): TeamJoinLink => ({
  id: TeamJoinLinkId.make(row.id),
  companyProjectId: row.company_project_id as ProjectId,
  label: row.label,
  defaultRole: row.default_role === "admin" ? "admin" : "member",
  approvalMode: row.approval_mode === "approval" ? "approval" : "instant",
  defaultMachineIds: Option.getOrElse(decodeEnvIdsJson(row.default_machine_ids_json), () => []).map(
    (id) => id as EnvironmentId,
  ),
  defaultAccessLevel: parseAccessLevel(row.default_access_level),
  defaultQuota: parseQuota(row.default_quota_json),
  maxUses: row.max_uses,
  useCount: row.use_count,
  createdAt: row.created_at as IsoDateTime,
  expiresAt: row.expires_at as IsoDateTime | null,
  revokedAt: row.revoked_at as IsoDateTime | null,
});

const rowToJoinRequest = (row: JoinRequestRow): TeamJoinRequest => ({
  id: TeamJoinRequestId.make(row.id),
  linkId: TeamJoinLinkId.make(row.link_id),
  companyProjectId: row.company_project_id as ProjectId,
  name: row.name,
  email: row.email,
  requestedRole: row.requested_role === "admin" ? "admin" : "member",
  status: row.status === "approved" || row.status === "declined" ? row.status : "pending",
  memberId: row.member_id,
  createdAt: row.created_at as IsoDateTime,
  resolvedAt: row.resolved_at as IsoDateTime | null,
  resolvedBy: row.resolved_by,
});

const rowToGrant = (row: AccessGrantRow): TeamMachineAccessGrant => ({
  companyProjectId: row.company_project_id as ProjectId,
  environmentId: row.environment_id as EnvironmentId,
  subject: row.subject,
  accessLevel: parseAccessLevel(row.access_level),
  quota: parseQuota(row.quota_json),
  updatedAt: row.updated_at as IsoDateTime,
});

const rowToMemberProvider = (row: MemberProviderRow): MemberProviderAccount => ({
  id: MemberProviderAccountId.make(row.id),
  memberId: row.member_id,
  driver: row.driver as MemberProviderAccount["driver"],
  displayName: row.display_name,
  authKind: row.auth_kind === "oauth_token" ? "oauth_token" : "api_key",
  envVarName: row.env_var_name,
  providerInstanceId: row.provider_instance_id,
  createdAt: row.created_at as IsoDateTime,
  updatedAt: row.updated_at as IsoDateTime,
});

export class TeamMeshService extends Context.Service<
  TeamMeshService,
  {
    readonly listJoinLinks: (
      companyProjectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<TeamJoinLink>, TeamMeshError>;
    readonly createJoinLink: (
      input: TeamJoinLinkCreateInput,
      fallbackOrigin?: string,
    ) => Effect.Effect<TeamJoinLinkCreateResult, TeamMeshError>;
    readonly revokeJoinLink: (linkId: TeamJoinLinkId) => Effect.Effect<boolean, TeamMeshError>;
    readonly previewJoinLink: (
      token: string,
    ) => Effect.Effect<TeamJoinPublicPreview, TeamMeshError>;
    readonly submitJoin: (
      input: TeamJoinSubmitRequest,
    ) => Effect.Effect<TeamJoinSubmitResult, TeamMeshError>;
    readonly pollJoinStatus: (
      requestId: TeamJoinRequestId,
      claimSecret: string,
    ) => Effect.Effect<TeamJoinStatusResult, TeamMeshError>;
    readonly listJoinRequests: (
      companyProjectId?: ProjectId,
    ) => Effect.Effect<ReadonlyArray<TeamJoinRequest>, TeamMeshError>;
    readonly resolveJoinRequest: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: TeamJoinRequestResolveInput,
    ) => Effect.Effect<TeamJoinRequest, TeamMeshError>;

    readonly listMachineAccess: (
      companyProjectId: ProjectId,
      environmentId?: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<TeamMachineAccessGrant>, TeamMeshError>;
    readonly setMachineAccess: (
      input: TeamMachineAccessSetInput,
    ) => Effect.Effect<TeamMachineAccessGrant, TeamMeshError>;
    readonly deleteMachineAccess: (
      input: TeamMachineAccessDeleteInput,
    ) => Effect.Effect<boolean, TeamMeshError>;

    readonly listMeshMachines: (
      session: EnvironmentAuth.AuthenticatedSession,
      companyProjectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<TeamMeshMachineStatus>, TeamMeshError>;
    readonly brokerMachineAccess: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: TeamMachineBrokerInput,
    ) => Effect.Effect<TeamMachineBrokerResult, TeamMeshError>;
    readonly issueProxyTicket: (
      session: EnvironmentAuth.AuthenticatedSession,
    ) => Effect.Effect<TeamProxyTicketResult, TeamMeshError>;
    readonly verifyProxyTicket: (
      ticket: string,
    ) => Effect.Effect<{ readonly sessionId: AuthSessionId; readonly subject: string } | null>;
    readonly canProxyMachine: (
      session: Pick<EnvironmentAuth.AuthenticatedSession, "subject" | "scopes">,
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean>;

    readonly createOnboardToken: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: TeamMachineOnboardTokenCreateInput,
      fallbackOrigin?: string,
    ) => Effect.Effect<TeamMachineOnboardTokenResult, TeamMeshError>;
    readonly onboardMachine: (
      input: TeamMachineOnboardRequest,
    ) => Effect.Effect<TeamMachineOnboardResponse, TeamMeshError>;
    readonly verifyTunnelToken: (
      environmentId: EnvironmentId,
      token: string,
    ) => Effect.Effect<boolean>;

    readonly listMemberProviders: (
      session: EnvironmentAuth.AuthenticatedSession,
    ) => Effect.Effect<ReadonlyArray<MemberProviderAccount>, TeamMeshError>;
    readonly saveMemberProvider: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: MemberProviderAccountSaveInput,
    ) => Effect.Effect<MemberProviderAccount, TeamMeshError>;
    readonly removeMemberProvider: (
      session: EnvironmentAuth.AuthenticatedSession,
      input: MemberProviderAccountRemoveInput,
    ) => Effect.Effect<boolean, TeamMeshError>;
  }
>()("t3/t4/team/TeamMeshService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const brain = yield* CompanyBrain.CompanyBrain;
  const projects = yield* ProjectService.ProjectService;
  const env = yield* ServerEnvironment.ServerEnvironment;
  const peerLinks = yield* PeerLinks.PeerLinks;
  const peerPairing = yield* PeerClientPairing.PeerClientPairing;
  const tunnelHub = yield* MachineTunnelHub.MachineTunnelHub;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const ticketSigner = yield* PayloadSigner.make(PROXY_TICKET_SIGNER_NAME);
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
  const net = yield* Effect.serviceOption(NetService.NetService);

  // One-time approved join claims stay in memory so credentials never land in SQLite.
  const approvedClaimsRef = yield* Ref.make(new Map<string, ApprovedJoinClaim>());

  const randomToken = (bytes = 24) =>
    random.randomBytes(bytes).pipe(Effect.orDie, Effect.map(base64UrlEncode));

  const sha256Hex = (value: string) =>
    digest.digestHex(Digest.sha256, new TextEncoder().encode(value)).pipe(Effect.orDie);

  const resolvePublicHubOrigin = Effect.fn("TeamMeshService.resolvePublicHubOrigin")(function* (
    fallbackOrigin?: string,
  ) {
    if (Option.isSome(config) && Option.isSome(spawner) && Option.isSome(net)) {
      const host = config.value.host;
      const localHost =
        host === undefined || isWildcardHost(host) || host === "::" ? "127.0.0.1" : host;
      const funnel = yield* ensureTailscaleFunnel({
        localPort: config.value.port,
        localHost,
      }).pipe(
        Effect.timeoutOption(FUNNEL_TIMEOUT),
        Effect.map((result) =>
          Option.isSome(result)
            ? ({ origin: result.value, isPublicTailscale: true } as const)
            : ({
                origin: fallbackOrigin ?? `http://${localHost}:${config.value.port}`,
                isPublicTailscale: false,
                notice:
                  "Timed out enabling a public Tailscale Funnel link; using the direct hub address instead.",
              } as const),
        ),
        Effect.catch((cause) =>
          Effect.succeed({
            origin: fallbackOrigin ?? `http://${localHost}:${config.value.port}`,
            isPublicTailscale: false,
            notice:
              cause instanceof Error && cause.message.trim().length > 0
                ? cause.message
                : "Tailscale Funnel is unavailable; using the direct hub address instead.",
          } as const),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
        Effect.provideService(NetService.NetService, net.value),
      );
      return funnel;
    }
    const localPort = Option.isSome(config) ? config.value.port : 3773;
    return {
      origin: fallbackOrigin ?? `http://127.0.0.1:${localPort}`,
      isPublicTailscale: false,
      notice: "Using the local hub address.",
    } as const;
  });

  const ensureBrainCollection = (
    projectId: ProjectId,
    collection: CompanyBrainCollectionId,
    label: string,
    description: string,
  ) =>
    brain.listCollections(projectId).pipe(
      Effect.flatMap((list) =>
        list.collections.some((c) => c.id === collection)
          ? Effect.void
          : brain.saveCollection({ projectId, collection, label, description }).pipe(Effect.asVoid),
      ),
      Effect.mapError((cause) => failMesh("storage", cause.message)),
    );

  const provisionMember = Effect.fn("TeamMeshService.provisionMember")(function* (input: {
    readonly companyProjectId: ProjectId;
    readonly name: string;
    readonly email: string | null;
    readonly role: TeamJoinRole;
    readonly defaultMachineIds: ReadonlyArray<EnvironmentId>;
    readonly defaultAccessLevel: TeamMachineAccessLevel;
    readonly defaultQuota: TeamMachineResourceQuota;
  }) {
    yield* ensureBrainCollection(
      input.companyProjectId,
      MEMBERS_COLLECTION,
      "People",
      "The people on this company. One file per teammate, with their email and role.",
    );
    const saved = yield* brain
      .saveRecord({
        projectId: input.companyProjectId,
        collection: MEMBERS_COLLECTION,
        title: input.name.trim(),
        set: {
          kind: "member",
          email: (input.email ?? "").trim(),
          role: input.role,
        },
      })
      .pipe(Effect.mapError((cause) => failMesh("storage", cause.message)));

    const memberId = saved.id;
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const subject = companyMemberSubject(memberId);
    const quotaJson = encodeQuotaJson(input.defaultQuota);
    for (const machineId of input.defaultMachineIds) {
      yield* sql`
        INSERT INTO t4_machine_access_grants (
          company_project_id, environment_id, subject, access_level, quota_json, updated_at
        ) VALUES (
          ${input.companyProjectId}, ${machineId}, ${subject}, ${input.defaultAccessLevel}, ${quotaJson}, ${nowIso}
        )
        ON CONFLICT (company_project_id, environment_id, subject)
        DO UPDATE SET
          access_level = excluded.access_level,
          quota_json = excluded.quota_json,
          updated_at = excluded.updated_at
      `.pipe(Effect.catch(mapStorageError("Could not save default machine access for teammate.")));
    }

    const scopes = input.role === "admin" ? COMPANY_ADMIN_SCOPES : COMPANY_MEMBER_SCOPES;
    const pairing = yield* auth
      .createPairingLink({
        label: input.name.trim(),
        subject,
        scopes,
        ttl: JOIN_CREDENTIAL_TTL,
      })
      .pipe(
        Effect.mapError(() =>
          failMesh("unavailable", "Could not create a pairing credential for the new teammate."),
        ),
      );
    return {
      memberId,
      credential: pairing.credential,
      expiresAt: DateTime.formatIso(pairing.expiresAt) as IsoDateTime,
    };
  });

  const findActiveJoinLinkByToken = Effect.fn("TeamMeshService.findActiveJoinLinkByToken")(
    function* (token: string) {
      const tokenHash = yield* sha256Hex(token);
      const rows = yield* sql<JoinLinkRow>`
        SELECT * FROM t4_team_join_links WHERE token_hash = ${tokenHash} LIMIT 1
      `.pipe(Effect.catch(mapStorageError("Could not look up team join link.")));
      const row = rows[0];
      if (row === undefined) {
        return yield* failMesh("not_found", "This team invite link is not valid.");
      }
      const link = rowToJoinLink(row);
      if (link.revokedAt !== null) {
        return yield* failMesh("expired", "This team invite link was revoked.");
      }
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (link.expiresAt !== null && Date.parse(link.expiresAt) <= nowMs) {
        return yield* failMesh("expired", "This team invite link has expired.");
      }
      if (link.maxUses !== null && link.useCount >= link.maxUses) {
        return yield* failMesh("exhausted", "This team invite link has reached its use limit.");
      }
      return link;
    },
  );

  const listJoinLinks: TeamMeshService["Service"]["listJoinLinks"] = Effect.fn(
    "TeamMeshService.listJoinLinks",
  )(function* (companyProjectId) {
    const rows = yield* sql<JoinLinkRow>`
      SELECT * FROM t4_team_join_links
      WHERE company_project_id = ${companyProjectId}
      ORDER BY created_at DESC
    `.pipe(Effect.catch(mapStorageError("Could not list team join links.")));
    return rows.map(rowToJoinLink);
  });

  const createJoinLink: TeamMeshService["Service"]["createJoinLink"] = Effect.fn(
    "TeamMeshService.createJoinLink",
  )(function* (input, fallbackOrigin) {
    const id = TeamJoinLinkId.make(`join_${yield* randomToken(12)}`);
    const rawToken = yield* randomToken(24);
    const tokenHash = yield* sha256Hex(rawToken);
    const now = yield* DateTime.now;
    const createdAt = DateTime.formatIso(now) as IsoDateTime;
    const expiresAt =
      input.ttlHours === undefined
        ? null
        : (DateTime.formatIso(DateTime.add(now, { hours: input.ttlHours })) as IsoDateTime);
    const label = input.label ?? "Team invite link";
    const defaultRole = input.defaultRole ?? "member";
    const approvalMode = input.approvalMode ?? "instant";
    const defaultMachineIds = input.defaultMachineIds ?? [];
    const defaultAccessLevel = input.defaultAccessLevel ?? "operate";
    const defaultQuota = input.defaultQuota ?? DEFAULT_TEAM_MACHINE_QUOTA;
    const maxUses = input.maxUses ?? null;

    yield* sql`
      INSERT INTO t4_team_join_links (
        id, company_project_id, label, token_hash, default_role, approval_mode,
        default_machine_ids_json, default_access_level, default_quota_json,
        max_uses, use_count, created_at, expires_at, revoked_at
      ) VALUES (
        ${id}, ${input.companyProjectId}, ${label}, ${tokenHash}, ${defaultRole}, ${approvalMode},
        ${encodeEnvIdsJson(defaultMachineIds)}, ${defaultAccessLevel}, ${encodeQuotaJson(defaultQuota)},
        ${maxUses}, 0, ${createdAt}, ${expiresAt}, NULL
      )
    `.pipe(Effect.catch(mapStorageError("Could not save team join link.")));

    const publicHub = yield* resolvePublicHubOrigin(fallbackOrigin);
    const url = `${publicHub.origin.replace(/\/+$/u, "")}${TEAM_JOIN_PAGE_PATH}#${rawToken}`;
    const link: TeamJoinLink = {
      id,
      companyProjectId: input.companyProjectId,
      label,
      defaultRole,
      approvalMode,
      defaultMachineIds,
      defaultAccessLevel,
      defaultQuota,
      maxUses,
      useCount: 0,
      createdAt,
      expiresAt,
      revokedAt: null,
    };
    return {
      link,
      url,
      isPublicTailscale: publicHub.isPublicTailscale,
      ...("notice" in publicHub && publicHub.notice !== undefined
        ? { publicHostNotice: publicHub.notice }
        : {}),
    };
  });

  const revokeJoinLink: TeamMeshService["Service"]["revokeJoinLink"] = Effect.fn(
    "TeamMeshService.revokeJoinLink",
  )(function* (linkId) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{ readonly id: string }>`
      UPDATE t4_team_join_links
      SET revoked_at = ${nowIso}
      WHERE id = ${linkId} AND revoked_at IS NULL
      RETURNING id
    `.pipe(Effect.catch(mapStorageError("Could not revoke team join link.")));
    return rows.length > 0;
  });

  const previewJoinLink: TeamMeshService["Service"]["previewJoinLink"] = Effect.fn(
    "TeamMeshService.previewJoinLink",
  )(function* (token) {
    const link = yield* findActiveJoinLinkByToken(token);
    const company = yield* projects
      .getById(link.companyProjectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const descriptor = yield* env.getDescriptor;
    return {
      companyName: Option.match(company, {
        onNone: () => "T4 Team",
        onSome: (project) => project.title,
      }),
      hubLabel: descriptor.label,
      approvalMode: link.approvalMode,
      defaultRole: link.defaultRole,
      machineCount: Math.max(1, link.defaultMachineIds.length),
    };
  });

  const submitJoin: TeamMeshService["Service"]["submitJoin"] = Effect.fn(
    "TeamMeshService.submitJoin",
  )(function* (input) {
    const link = yield* findActiveJoinLinkByToken(input.token);
    const nowIso = DateTime.formatIso(yield* DateTime.now);

    // Increment use count atomically, respecting max_uses.
    const updated = yield* sql<{ readonly id: string }>`
      UPDATE t4_team_join_links
      SET use_count = use_count + 1
      WHERE id = ${link.id}
        AND revoked_at IS NULL
        AND (max_uses IS NULL OR use_count < max_uses)
      RETURNING id
    `.pipe(Effect.catch(mapStorageError("Could not record join link usage.")));
    if (updated.length === 0) {
      return yield* failMesh("exhausted", "This team invite link is no longer available.");
    }

    if (link.approvalMode === "instant") {
      const provisioned = yield* provisionMember({
        companyProjectId: link.companyProjectId,
        name: input.name,
        email: input.email?.trim() || null,
        role: link.defaultRole,
        defaultMachineIds: link.defaultMachineIds,
        defaultAccessLevel: link.defaultAccessLevel,
        defaultQuota: link.defaultQuota,
      });
      return {
        status: "joined",
        memberId: provisioned.memberId,
        credential: provisioned.credential,
        expiresAt: provisioned.expiresAt,
        companyProjectId: link.companyProjectId,
      };
    }

    const requestId = TeamJoinRequestId.make(`jreq_${yield* randomToken(12)}`);
    const claimSecret = yield* randomToken(24);
    const claimSecretHash = yield* sha256Hex(claimSecret);
    yield* sql`
      INSERT INTO t4_team_join_requests (
        id, link_id, company_project_id, name, email, requested_role,
        claim_secret_hash, status, member_id, created_at, resolved_at, resolved_by
      ) VALUES (
        ${requestId}, ${link.id}, ${link.companyProjectId}, ${input.name.trim()},
        ${input.email?.trim() || null}, ${link.defaultRole},
        ${claimSecretHash}, 'pending', NULL, ${nowIso}, NULL, NULL
      )
    `.pipe(Effect.catch(mapStorageError("Could not record join request.")));

    return {
      status: "pending",
      requestId,
      claimSecret,
    };
  });

  const listJoinRequests: TeamMeshService["Service"]["listJoinRequests"] = Effect.fn(
    "TeamMeshService.listJoinRequests",
  )(function* (companyProjectId) {
    const rows =
      companyProjectId === undefined
        ? yield* sql<JoinRequestRow>`
            SELECT * FROM t4_team_join_requests ORDER BY created_at DESC LIMIT 100
          `.pipe(Effect.catch(mapStorageError("Could not list join requests.")))
        : yield* sql<JoinRequestRow>`
            SELECT * FROM t4_team_join_requests
            WHERE company_project_id = ${companyProjectId}
            ORDER BY created_at DESC LIMIT 100
          `.pipe(Effect.catch(mapStorageError("Could not list join requests.")));
    return rows.map(rowToJoinRequest);
  });

  const resolveJoinRequest: TeamMeshService["Service"]["resolveJoinRequest"] = Effect.fn(
    "TeamMeshService.resolveJoinRequest",
  )(function* (session, input) {
    const rows = yield* sql<JoinRequestRow>`
      SELECT * FROM t4_team_join_requests WHERE id = ${input.requestId} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not load join request.")));
    const row = rows[0];
    if (row === undefined) {
      return yield* failMesh("not_found", "Join request not found.");
    }
    if (row.status !== "pending") {
      return yield* failMesh("conflict", "This join request has already been resolved.");
    }
    const linkRows = yield* sql<JoinLinkRow>`
      SELECT * FROM t4_team_join_links WHERE id = ${row.link_id} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not load join link.")));
    const link = linkRows[0] !== undefined ? rowToJoinLink(linkRows[0]) : null;
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const resolver = session.clientLabel ?? companyMemberIdFromSubject(session.subject) ?? "Owner";

    if (input.decision === "decline") {
      yield* sql`
        UPDATE t4_team_join_requests
        SET status = 'declined', resolved_at = ${nowIso}, resolved_by = ${resolver}
        WHERE id = ${input.requestId}
      `.pipe(Effect.catch(mapStorageError("Could not decline join request.")));
      return {
        ...rowToJoinRequest(row),
        status: "declined",
        resolvedAt: nowIso,
        resolvedBy: resolver,
      };
    }

    const role = input.role ?? (row.requested_role === "admin" ? "admin" : "member");
    const defaultMachineIds = input.machineIds ?? link?.defaultMachineIds ?? [];
    const provisioned = yield* provisionMember({
      companyProjectId: row.company_project_id as ProjectId,
      name: row.name,
      email: row.email,
      role,
      defaultMachineIds,
      defaultAccessLevel: link?.defaultAccessLevel ?? "operate",
      defaultQuota: link?.defaultQuota ?? DEFAULT_TEAM_MACHINE_QUOTA,
    });

    yield* sql`
      UPDATE t4_team_join_requests
      SET status = 'approved', member_id = ${provisioned.memberId},
          resolved_at = ${nowIso}, resolved_by = ${resolver}
      WHERE id = ${input.requestId}
    `.pipe(Effect.catch(mapStorageError("Could not approve join request.")));

    yield* Ref.update(approvedClaimsRef, (current) => {
      const next = new Map(current);
      next.set(input.requestId, {
        memberId: provisioned.memberId,
        credential: provisioned.credential,
        expiresAt: provisioned.expiresAt,
        companyProjectId: row.company_project_id as ProjectId,
      });
      return next;
    });

    return {
      ...rowToJoinRequest(row),
      status: "approved",
      memberId: provisioned.memberId,
      resolvedAt: nowIso,
      resolvedBy: resolver,
    };
  });

  const pollJoinStatus: TeamMeshService["Service"]["pollJoinStatus"] = Effect.fn(
    "TeamMeshService.pollJoinStatus",
  )(function* (requestId, claimSecret) {
    const rows = yield* sql<JoinRequestRow>`
      SELECT * FROM t4_team_join_requests WHERE id = ${requestId} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not check join request status.")));
    const row = rows[0];
    if (row === undefined) {
      return yield* failMesh("not_found", "Join request not found.");
    }
    const presentedHash = yield* sha256Hex(claimSecret);
    if (!timingSafeEqualBase64Url(presentedHash, row.claim_secret_hash)) {
      return yield* failMesh("forbidden", "Invalid join claim secret.");
    }
    if (row.status === "pending") {
      return { status: "pending" as const };
    }
    if (row.status === "declined") {
      return { status: "declined" as const };
    }
    const claim = yield* Ref.modify(approvedClaimsRef, (current) => {
      const found = current.get(requestId);
      if (found === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(requestId);
      return [found, next] as const;
    });
    if (claim === undefined) {
      return yield* failMesh(
        "expired",
        "This approval was already claimed or expired. Ask an admin for a fresh invite.",
      );
    }
    return {
      status: "approved" as const,
      memberId: claim.memberId,
      credential: claim.credential,
      expiresAt: claim.expiresAt,
      companyProjectId: claim.companyProjectId,
    };
  });

  const listMachineAccess: TeamMeshService["Service"]["listMachineAccess"] = Effect.fn(
    "TeamMeshService.listMachineAccess",
  )(function* (companyProjectId, environmentId) {
    const rows =
      environmentId === undefined
        ? yield* sql<AccessGrantRow>`
            SELECT * FROM t4_machine_access_grants
            WHERE company_project_id = ${companyProjectId}
            ORDER BY environment_id, subject
          `.pipe(Effect.catch(mapStorageError("Could not list machine access grants.")))
        : yield* sql<AccessGrantRow>`
            SELECT * FROM t4_machine_access_grants
            WHERE company_project_id = ${companyProjectId} AND environment_id = ${environmentId}
            ORDER BY subject
          `.pipe(Effect.catch(mapStorageError("Could not list machine access grants.")));
    return rows.map(rowToGrant);
  });

  const setMachineAccess: TeamMeshService["Service"]["setMachineAccess"] = Effect.fn(
    "TeamMeshService.setMachineAccess",
  )(function* (input) {
    const quota = input.quota ?? DEFAULT_TEAM_MACHINE_QUOTA;
    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    yield* sql`
      INSERT INTO t4_machine_access_grants (
        company_project_id, environment_id, subject, access_level, quota_json, updated_at
      ) VALUES (
        ${input.companyProjectId}, ${input.environmentId}, ${input.subject},
        ${input.accessLevel}, ${encodeQuotaJson(quota)}, ${nowIso}
      )
      ON CONFLICT (company_project_id, environment_id, subject)
      DO UPDATE SET
        access_level = excluded.access_level,
        quota_json = excluded.quota_json,
        updated_at = excluded.updated_at
    `.pipe(Effect.catch(mapStorageError("Could not save machine access grant.")));

    if (input.accessLevel === "none") {
      yield* tunnelHub.revokeClientSockets({
        subject: input.subject,
        environmentId: input.environmentId,
      });
    }

    return {
      companyProjectId: input.companyProjectId,
      environmentId: input.environmentId,
      subject: input.subject,
      accessLevel: input.accessLevel,
      quota,
      updatedAt: nowIso,
    };
  });

  const deleteMachineAccess: TeamMeshService["Service"]["deleteMachineAccess"] = Effect.fn(
    "TeamMeshService.deleteMachineAccess",
  )(function* (input) {
    const rows = yield* sql<{ readonly subject: string }>`
      DELETE FROM t4_machine_access_grants
      WHERE company_project_id = ${input.companyProjectId}
        AND environment_id = ${input.environmentId}
        AND subject = ${input.subject}
      RETURNING subject
    `.pipe(Effect.catch(mapStorageError("Could not delete machine access grant.")));
    if (rows.length > 0) {
      yield* tunnelHub.revokeClientSockets({
        subject: input.subject,
        environmentId: input.environmentId,
      });
    }
    return rows.length > 0;
  });

  const listCompanyMachineRecords = (companyProjectId: ProjectId) =>
    brain.listRecords({ projectId: companyProjectId, collection: MACHINES_COLLECTION }).pipe(
      Effect.map((result) =>
        result.records.flatMap((record) => {
          const environmentId = record.fields.environmentId;
          if (typeof environmentId !== "string" || environmentId.trim() === "") return [];
          const ownerMemberId = record.fields.ownerMemberId;
          return [
            {
              environmentId: environmentId.trim() as EnvironmentId,
              label: record.title,
              ownerMemberId:
                typeof ownerMemberId === "string" && ownerMemberId.trim() !== ""
                  ? ownerMemberId.trim()
                  : null,
            },
          ];
        }),
      ),
      Effect.orElseSucceed(() => []),
    );

  const listMeshMachines: TeamMeshService["Service"]["listMeshMachines"] = Effect.fn(
    "TeamMeshService.listMeshMachines",
  )(function* (session, companyProjectId) {
    const descriptor = yield* env.getDescriptor;
    const homeId = descriptor.environmentId;
    const [records, grants, links, onlineTunnels, tunnelRows] = yield* Effect.all(
      [
        listCompanyMachineRecords(companyProjectId),
        listMachineAccess(companyProjectId),
        peerLinks.list.pipe(Effect.orElseSucceed(() => [])),
        tunnelHub.onlineEnvironmentIds,
        sql<TunnelRow>`
          SELECT * FROM t4_machine_tunnels WHERE company_project_id = ${companyProjectId}
        `.pipe(Effect.orElseSucceed(() => [])),
      ],
      { concurrency: "unbounded" },
    );

    const onlineTunnelSet = new Set<string>(onlineTunnels);
    const linkById = new Map(links.map((link) => [link.environmentId, link] as const));
    const seen = new Set<string>([homeId]);
    const machines: Array<TeamMeshMachineStatus> = [];

    const homeAccess = resolveEffectiveMachineAccess({
      session,
      environmentId: homeId,
      homeEnvironmentId: homeId,
      grants,
    });
    machines.push({
      environmentId: homeId,
      label: descriptor.label,
      transport: "home",
      online: true,
      proxyBasePath: null,
      ownerMemberId: null,
      myAccessLevel: homeAccess.accessLevel,
      myQuota: homeAccess.quota,
    });

    const merged = [
      ...records,
      ...tunnelRows.map((row) => ({
        environmentId: row.environment_id as EnvironmentId,
        label: row.label,
        ownerMemberId: row.owner_member_id,
      })),
    ];

    for (const machine of merged) {
      if (seen.has(machine.environmentId)) continue;
      seen.add(machine.environmentId);
      const isTunneled = onlineTunnelSet.has(machine.environmentId);
      const link = linkById.get(machine.environmentId);
      const transport = isTunneled
        ? ("outbound_tunnel" as const)
        : link !== undefined
          ? ("peer_link" as const)
          : ("unlinked" as const);
      const online = isTunneled || link?.status === "reachable";
      const access = resolveEffectiveMachineAccess({
        session,
        environmentId: machine.environmentId,
        homeEnvironmentId: homeId,
        grants,
        machineOwnerMemberId: machine.ownerMemberId,
      });
      machines.push({
        environmentId: machine.environmentId,
        label: machine.label,
        transport,
        online,
        proxyBasePath:
          transport === "unlinked" ? null : `${TEAM_MACHINE_PROXY_PREFIX}/${machine.environmentId}`,
        ownerMemberId: machine.ownerMemberId,
        myAccessLevel: access.accessLevel,
        myQuota: access.quota,
      });
    }
    return machines;
  });

  const issueProxyTicket: TeamMeshService["Service"]["issueProxyTicket"] = Effect.fn(
    "TeamMeshService.issueProxyTicket",
  )(function* (session) {
    const now = yield* DateTime.now;
    const expiresAt = DateTime.add(now, { milliseconds: Duration.toMillis(PROXY_TICKET_TTL) });
    const payload = base64UrlEncode(
      Buffer.from(
        encodeProxyTicketPayload({
          sessionId: session.sessionId,
          subject: session.subject,
          exp: DateTime.toEpochMillis(expiresAt),
        }),
        "utf8",
      ),
    );
    const sig = yield* ticketSigner.sign(`proxy-ticket:${payload}`).pipe(Effect.orDie);
    return {
      ticket: `${payload}.${sig}`,
      expiresAt: DateTime.formatIso(expiresAt) as IsoDateTime,
    };
  });

  const verifyProxyTicket: TeamMeshService["Service"]["verifyProxyTicket"] = Effect.fn(
    "TeamMeshService.verifyProxyTicket",
  )(function* (ticket) {
    const [payload, sig, extra] = ticket.split(".");
    if (!payload || !sig || extra !== undefined) return null;
    const expected = yield* ticketSigner.sign(`proxy-ticket:${payload}`).pipe(Effect.orDie);
    if (!timingSafeEqualBase64Url(sig, expected)) return null;
    const decoded = decodeProxyTicketPayload(Buffer.from(payload, "base64url").toString("utf8"));
    if (Option.isNone(decoded)) return null;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (decoded.value.exp <= nowMs) return null;
    return {
      sessionId: decoded.value.sessionId as AuthSessionId,
      subject: decoded.value.subject,
    };
  });

  const canProxyMachine: TeamMeshService["Service"]["canProxyMachine"] = Effect.fn(
    "TeamMeshService.canProxyMachine",
  )(function* (session, environmentId) {
    if (isAdminSession(session)) return true;
    const memberId = companyMemberIdFromSubject(session.subject);
    if (memberId === null) return true;
    const rows = yield* sql<AccessGrantRow>`
      SELECT * FROM t4_machine_access_grants WHERE environment_id = ${environmentId}
    `.pipe(Effect.orElseSucceed(() => []));
    const grants = rows.map(rowToGrant);
    // Also check if this member owns the tunneled machine.
    const tunnelRows = yield* sql<{ readonly owner_member_id: string | null }>`
      SELECT owner_member_id FROM t4_machine_tunnels WHERE environment_id = ${environmentId} LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const descriptor = yield* env.getDescriptor;
    const effective = resolveEffectiveMachineAccess({
      session,
      environmentId,
      homeEnvironmentId: descriptor.environmentId,
      grants,
      machineOwnerMemberId: tunnelRows[0]?.owner_member_id ?? null,
    });
    return effective.accessLevel !== "none";
  });

  const brokerMachineAccess: TeamMeshService["Service"]["brokerMachineAccess"] = Effect.fn(
    "TeamMeshService.brokerMachineAccess",
  )(function* (session, input) {
    const descriptor = yield* env.getDescriptor;
    const [grants, records] = yield* Effect.all([
      listMachineAccess(input.companyProjectId, input.environmentId),
      listCompanyMachineRecords(input.companyProjectId),
    ]);
    const machineRecord = records.find((m) => m.environmentId === input.environmentId);
    const label = machineRecord?.label ?? input.environmentId;
    const effective = resolveEffectiveMachineAccess({
      session,
      environmentId: input.environmentId,
      homeEnvironmentId: descriptor.environmentId,
      grants,
      machineOwnerMemberId: machineRecord?.ownerMemberId ?? null,
    });

    if (effective.accessLevel === "none") {
      return {
        type: "unavailable",
        environmentId: input.environmentId,
        label,
        reason: "denied",
        message: "You do not have access to this machine. Ask an admin in Company → Machines.",
      };
    }

    const narrowedScopes = scopesForMachineAccess(effective.accessLevel, effective.quota);
    const memberId = companyMemberIdFromSubject(session.subject) ?? undefined;
    const paired = yield* peerPairing
      .request(
        { environmentId: input.environmentId },
        {
          sessionId: session.sessionId,
          scopes: narrowedScopes,
          ...(memberId !== undefined ? { memberId } : {}),
          ...(session.clientLabel !== undefined ? { label: session.clientLabel } : {}),
        },
      )
      .pipe(
        Effect.catchTags({
          PeerLinkError: (error) =>
            Effect.succeed({
              type: "unsupported" as const,
              environmentId: input.environmentId,
              label,
              reason:
                error.reason === "unknown_link" || error.reason === "expired"
                  ? ("unreachable" as const)
                  : ("refused" as const),
              urls: [],
            }),
        }),
      );

    if (paired.type === "unsupported") {
      const reason = paired.reason;
      const message =
        reason === "link_access"
          ? `${paired.label} is linked read-only. Re-link it with full access so the hub can broker teammate sessions.`
          : reason === "version"
            ? `${paired.label} needs a newer T4 build to support automatic hub brokering.`
            : reason === "unreachable"
              ? `${paired.label} could not be reached from the hub over Tailscale.`
              : `${paired.label} refused the brokered pairing request.`;
      return {
        type: "unavailable",
        environmentId: input.environmentId,
        label: paired.label,
        reason,
        message,
      };
    }

    const proxyTicket = yield* issueProxyTicket(session);
    return {
      type: "ready",
      environmentId: input.environmentId,
      label: paired.label,
      credential: paired.credential,
      expiresAt: DateTime.formatIso(paired.expiresAt) as IsoDateTime,
      proxyBasePath: `${TEAM_MACHINE_PROXY_PREFIX}/${input.environmentId}`,
      directUrls: paired.urls,
      hubProxyTicket: proxyTicket.ticket,
      accessLevel: effective.accessLevel,
      quota: effective.quota,
    };
  });

  const createOnboardToken: TeamMeshService["Service"]["createOnboardToken"] = Effect.fn(
    "TeamMeshService.createOnboardToken",
  )(function* (session, input, fallbackOrigin) {
    const id = `onb_${yield* randomToken(10)}`;
    const rawToken = yield* randomToken(24);
    const tokenHash = yield* sha256Hex(rawToken);
    const now = yield* DateTime.now;
    const createdAt = DateTime.formatIso(now) as IsoDateTime;
    const expiresAt = DateTime.formatIso(
      DateTime.add(now, { milliseconds: Duration.toMillis(ONBOARD_TOKEN_TTL) }),
    ) as IsoDateTime;
    const ownerMemberId = companyMemberIdFromSubject(session.subject);
    const shareWithTeam = input.shareWithTeam ?? ownerMemberId === null;
    const defaultAccessLevel = input.defaultAccessLevel ?? (shareWithTeam ? "operate" : "none");

    yield* sql`
      INSERT INTO t4_machine_onboard_tokens (
        id, company_project_id, label, owner_member_id, share_with_team,
        default_access_level, token_hash, created_at, expires_at, consumed_at
      ) VALUES (
        ${id}, ${input.companyProjectId}, ${input.label ?? null}, ${ownerMemberId},
        ${shareWithTeam ? 1 : 0}, ${defaultAccessLevel}, ${tokenHash},
        ${createdAt}, ${expiresAt}, NULL
      )
    `.pipe(Effect.catch(mapStorageError("Could not create machine onboarding token.")));

    const publicHub = yield* resolvePublicHubOrigin(fallbackOrigin);
    const hubUrl = publicHub.origin.replace(/\/+$/u, "");
    const command = `t4 team join-machine ${hubUrl} --token ${rawToken}`;
    return {
      token: rawToken,
      hubUrl,
      command,
      expiresAt,
    };
  });

  const onboardMachine: TeamMeshService["Service"]["onboardMachine"] = Effect.fn(
    "TeamMeshService.onboardMachine",
  )(function* (input) {
    const tokenHash = yield* sha256Hex(input.token);
    const rows = yield* sql<OnboardTokenRow>`
      SELECT * FROM t4_machine_onboard_tokens WHERE token_hash = ${tokenHash} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not validate machine onboarding token.")));
    const row = rows[0];
    if (row === undefined) {
      return yield* failMesh("not_found", "This machine onboarding token is not valid.");
    }
    if (row.consumed_at !== null) {
      return yield* failMesh("exhausted", "This machine onboarding token has already been used.");
    }
    const now = yield* DateTime.now;
    if (Date.parse(row.expires_at) <= DateTime.toEpochMillis(now)) {
      return yield* failMesh("expired", "This machine onboarding token has expired.");
    }

    const nowIso = DateTime.formatIso(now) as IsoDateTime;
    const consumed = yield* sql<{ readonly id: string }>`
      UPDATE t4_machine_onboard_tokens
      SET consumed_at = ${nowIso}
      WHERE id = ${row.id} AND consumed_at IS NULL
      RETURNING id
    `.pipe(Effect.catch(mapStorageError("Could not consume machine onboarding token.")));
    if (consumed.length === 0) {
      return yield* failMesh("exhausted", "This machine onboarding token has already been used.");
    }

    const companyProjectId = row.company_project_id as ProjectId;
    const label = row.label ?? input.label;

    // Record the machine in the company brain so every client sees it immediately.
    yield* ensureBrainCollection(
      companyProjectId,
      MACHINES_COLLECTION,
      "Machines",
      "The machines this company works on. One file per machine, with the T4 environment it is.",
    );
    yield* brain
      .saveRecord({
        projectId: companyProjectId,
        collection: MACHINES_COLLECTION,
        title: label,
        set: {
          kind: "machine",
          environmentId: input.environmentId,
          ...(row.owner_member_id !== null ? { ownerMemberId: row.owner_member_id } : {}),
        },
      })
      .pipe(Effect.mapError((cause) => failMesh("storage", cause.message)));

    // Set team default access grant if shared with team.
    if (row.share_with_team === 1) {
      yield* setMachineAccess({
        companyProjectId,
        environmentId: input.environmentId,
        subject: "everyone",
        accessLevel: parseAccessLevel(row.default_access_level),
        quota: DEFAULT_TEAM_MACHINE_QUOTA,
      });
    }

    // Try linking directly over Tailscale/HTTPS first when a pairing code & address were provided.
    let linked = false;
    if (input.peerPairingCode !== undefined && input.urls.length > 0) {
      const [firstUrl, ...alternateUrls] = input.urls;
      const attempt = yield* peerLinks
        .linkUnlessLinked({
          url: firstUrl!,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          pairingCode: input.peerPairingCode,
          access: "full-access",
          expectedEnvironmentId: input.environmentId,
          expectedLabel: label,
        })
        .pipe(Effect.option);
      linked = Option.isSome(attempt);
    }

    if (!linked || input.requestTunnel === true) {
      const tunnelToken = yield* randomToken(32);
      const tunnelHash = yield* sha256Hex(tunnelToken);
      yield* sql`
        INSERT INTO t4_machine_tunnels (
          environment_id, company_project_id, label, owner_member_id,
          tunnel_token_hash, created_at, last_connected_at
        ) VALUES (
          ${input.environmentId}, ${companyProjectId}, ${label}, ${row.owner_member_id},
          ${tunnelHash}, ${nowIso}, NULL
        )
        ON CONFLICT (environment_id)
        DO UPDATE SET
          company_project_id = excluded.company_project_id,
          label = excluded.label,
          owner_member_id = excluded.owner_member_id,
          tunnel_token_hash = excluded.tunnel_token_hash
      `.pipe(Effect.catch(mapStorageError("Could not register machine tunnel.")));

      const publicHub = yield* resolvePublicHubOrigin();
      const wsOrigin = publicHub.origin.replace(/^http/u, "ws").replace(/\/+$/u, "");
      return {
        linked,
        companyProjectId,
        tunnelToken,
        tunnelUrl: `${wsOrigin}${TEAM_MACHINE_TUNNEL_ROUTE}`,
      };
    }

    return {
      linked: true,
      companyProjectId,
    };
  });

  const verifyTunnelToken: TeamMeshService["Service"]["verifyTunnelToken"] = Effect.fn(
    "TeamMeshService.verifyTunnelToken",
  )(function* (environmentId, token) {
    const rows = yield* sql<{ readonly tunnel_token_hash: string }>`
      SELECT tunnel_token_hash FROM t4_machine_tunnels WHERE environment_id = ${environmentId} LIMIT 1
    `.pipe(Effect.orElseSucceed(() => []));
    const row = rows[0];
    if (row === undefined) return false;
    const hash = yield* sha256Hex(token);
    if (!timingSafeEqualBase64Url(hash, row.tunnel_token_hash)) return false;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE t4_machine_tunnels SET last_connected_at = ${nowIso} WHERE environment_id = ${environmentId}
    `.pipe(Effect.ignore);
    return true;
  });

  const listMemberProviders: TeamMeshService["Service"]["listMemberProviders"] = Effect.fn(
    "TeamMeshService.listMemberProviders",
  )(function* (session) {
    const memberId = companyMemberIdFromSubject(session.subject);
    const rows =
      memberId === null
        ? yield* sql<MemberProviderRow>`
            SELECT * FROM t4_member_provider_accounts WHERE member_id IS NULL ORDER BY created_at DESC
          `.pipe(Effect.catch(mapStorageError("Could not list provider accounts.")))
        : yield* sql<MemberProviderRow>`
            SELECT * FROM t4_member_provider_accounts WHERE member_id = ${memberId} ORDER BY created_at DESC
          `.pipe(Effect.catch(mapStorageError("Could not list provider accounts.")));
    return rows.map(rowToMemberProvider);
  });

  const saveMemberProvider: TeamMeshService["Service"]["saveMemberProvider"] = Effect.fn(
    "TeamMeshService.saveMemberProvider",
  )(function* (session, input) {
    const memberId = companyMemberIdFromSubject(session.subject);
    if (memberId !== null) {
      // Respect machine quota `allowBringOwnSubscription` for non-admin teammates.
      const descriptor = yield* env.getDescriptor;
      const rows = yield* sql<AccessGrantRow>`
        SELECT * FROM t4_machine_access_grants WHERE environment_id = ${descriptor.environmentId}
      `.pipe(Effect.orElseSucceed(() => []));
      const effective = resolveEffectiveMachineAccess({
        session,
        environmentId: descriptor.environmentId,
        homeEnvironmentId: descriptor.environmentId,
        grants: rows.map(rowToGrant),
      });
      if (!effective.quota.allowBringOwnSubscription) {
        return yield* failMesh(
          "forbidden",
          "Bringing your own provider subscription is disabled for your account on this machine.",
        );
      }
    }

    const envVarName = decodeEnvVarName(input.envVarName);
    if (Option.isNone(envVarName)) {
      return yield* failMesh(
        "invalid",
        "Environment variable name must match [A-Za-z_][A-Za-z0-9_]*.",
      );
    }

    const id = MemberProviderAccountId.make(`mpa_${yield* randomToken(8)}`);
    const ownerSlug = (memberId ?? "owner").replace(/[^a-zA-Z0-9_-]/gu, "").slice(0, 16) || "user";
    const suffix = (yield* randomToken(4)).replace(/[^a-zA-Z0-9]/gu, "").slice(0, 6) || "key";
    const providerInstanceId = ProviderInstanceId.make(
      `byos_${ownerSlug}_${input.driver}_${suffix}`.slice(0, 60),
    );
    const secretName = `t4-byos-${providerInstanceId}`;

    yield* secrets
      .set(secretName, new TextEncoder().encode(input.secretValue))
      .pipe(Effect.catch(mapStorageError("Could not store provider credential securely.")));

    // Register a dedicated provider instance carrying the member's own env var.
    yield* serverSettings
      .updateProviderInstance({
        operation: "upsert",
        instanceId: providerInstanceId,
        instance: {
          driver: input.driver,
          displayName: input.displayName,
          enabled: true,
          environment: [
            {
              name: envVarName.value,
              value: input.secretValue,
              sensitive: true,
            },
          ],
        },
      })
      .pipe(Effect.catch(mapStorageError("Could not register BYOS provider instance.")));

    const nowIso = DateTime.formatIso(yield* DateTime.now) as IsoDateTime;
    const authKind = input.authKind ?? "api_key";
    yield* sql`
      INSERT INTO t4_member_provider_accounts (
        id, member_id, driver, display_name, auth_kind, env_var_name,
        provider_instance_id, created_at, updated_at
      ) VALUES (
        ${id}, ${memberId}, ${input.driver}, ${input.displayName}, ${authKind},
        ${envVarName.value}, ${providerInstanceId}, ${nowIso}, ${nowIso}
      )
    `.pipe(Effect.catch(mapStorageError("Could not save BYOS provider account.")));

    return {
      id,
      memberId,
      driver: input.driver,
      displayName: input.displayName,
      authKind,
      envVarName: envVarName.value,
      providerInstanceId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  });

  const removeMemberProvider: TeamMeshService["Service"]["removeMemberProvider"] = Effect.fn(
    "TeamMeshService.removeMemberProvider",
  )(function* (session, input) {
    const memberId = companyMemberIdFromSubject(session.subject);
    const rows = yield* sql<MemberProviderRow>`
      SELECT * FROM t4_member_provider_accounts WHERE id = ${input.accountId} LIMIT 1
    `.pipe(Effect.catch(mapStorageError("Could not load BYOS provider account.")));
    const row = rows[0];
    if (row === undefined) return false;
    if (
      memberId !== null &&
      !session.scopes.includes(AuthAccessWriteScope) &&
      row.member_id !== memberId
    ) {
      return yield* failMesh("forbidden", "You can only remove your own provider credentials.");
    }

    yield* sql`DELETE FROM t4_member_provider_accounts WHERE id = ${input.accountId}`.pipe(
      Effect.catch(mapStorageError("Could not delete BYOS provider account.")),
    );
    yield* secrets.remove(`t4-byos-${row.provider_instance_id}`).pipe(Effect.ignore);
    yield* serverSettings
      .updateProviderInstance({
        operation: "remove",
        instanceId: ProviderInstanceId.make(row.provider_instance_id),
      })
      .pipe(Effect.ignore);
    return true;
  });

  return TeamMeshService.of({
    listJoinLinks,
    createJoinLink,
    revokeJoinLink,
    previewJoinLink,
    submitJoin,
    pollJoinStatus,
    listJoinRequests,
    resolveJoinRequest,
    listMachineAccess,
    setMachineAccess,
    deleteMachineAccess,
    listMeshMachines,
    brokerMachineAccess,
    issueProxyTicket,
    verifyProxyTicket,
    canProxyMachine,
    createOnboardToken,
    onboardMachine,
    verifyTunnelToken,
    listMemberProviders,
    saveMemberProvider,
    removeMemberProvider,
  });
});

export const layer = Layer.effect(TeamMeshService, make);
