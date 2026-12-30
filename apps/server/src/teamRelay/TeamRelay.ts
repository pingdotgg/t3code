/**
 * Team Relay (Messaging): this server's Nostr key for the org relay, and the relay's NIP-86 admin API
 * called with it. The key lives in the secret store and never leaves the server; each call is a
 * NIP-98 event over the exact request body. The relay is the only judge of who may do what.
 */
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import { schnorr } from "@noble/curves/secp256k1";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, randomBytes } from "@noble/hashes/utils";
import {
  TeamRelayBots,
  TeamRelayError,
  TeamRelayExport,
  TeamRelayFullAccessShare,
  TeamRelayFoundEvent,
  TeamRelayGrants,
  TeamRelayGroup,
  TeamRelayHold,
  TeamRelayHolds,
  TeamRelayIdentity,
  TeamRelayInviteRequest,
  TeamRelayOrgSettings,
  TeamRelayPeople,
  TeamRelayRetentionPolicy,
  TEAM_RELAY_TRUSPHERE_RETURN_PATH,
  type PersonalSlackAction,
  type PersonalSlackResult,
  type TeamRelayAdminAction,
  type TeamRelayComplianceAction,
  type TeamRelayComplianceResult,
  type TeamRelayComplianceScope,
  type TeamRelayComplianceScopeEstimate,
  type TeamRelayOrg,
  type TeamRelayStatus,
  type TeamRelayTruSphereSignIn,
  type TeamRelayTruSphereSignInCancel,
  type TeamRelayTruSphereSignInComplete,
  type TeamRelayTruSphereSignInCompleted,
  type TeamRelayTruSphereSignInStart,
  type TeamRelayTruSphereConnect,
  type TruSphereBindingFailure,
} from "@t3tools/contracts/teamRelay";
import { TeamRelayComplianceDirectory } from "@t3tools/contracts/teamRelayChat";
import { TruSphereSignInResult } from "@t3tools/contracts/trusphere";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SqlClient from "effect/sql/SqlClient";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import { nostrAuthorization, signHttpAuth, TEAM_RELAY_KEY_SECRET } from "./nip98.ts";
import { makePersonalSlack } from "./personalSlack.ts";

const ADMIN_CONTENT_TYPE = "application/nostr+json+rpc";
const GOOGLE_SIGN_IN_PATH = "/auth/google";
const TRUSPHERE_START_PATH = "/api/v1/auth/relay/start";
const TRUSPHERE_EXCHANGE_PATH = "/api/v1/auth/relay/exchange";
const TRUSPHERE_CANCEL_PATH = "/api/v1/auth/relay/cancel";
// TruSphere keeps its side of a sign-in for ten minutes too (team-relay docs/auth.md).
const TRUSPHERE_SIGN_IN_MILLIS = 10 * 60_000;
const MAX_PENDING_TRUSPHERE_SIGN_INS = 16;
/** Automatic relay-trust binds wait this long after one fails; Connect doesn't wait. */
const RELAY_TRUST_BACKOFF_MILLIS = 10 * 60_000;
/** How long one relay-trust bind may take: it attests and binds, 15 s each, and stores in 5 s. */
const RELAY_TRUST_WAIT = "45 seconds";
/** How long a relay-trust bind waits for the one before it, which gives up within its own bound. */
const RELAY_TRUST_LOCK_WAIT = "1 minute";
/** The relay's refusal codes for `teamrelay.attest` (relay-trust contract, section 2). */
const ATTEST_CODE = /\bATTEST_[A-Z_]{1,40}\b/u;
/** TruSphere's answers that mean relay trust is off there, so Connect uses Google instead. */
const RELAY_TRUST_FALLBACK_CODES: ReadonlySet<string> = new Set([
  "RELAY_TRUST_DISABLED",
  "RELAY_TRUST_NOT_CONFIGURED",
]);
const encoder = new TextEncoder();
const isTeamRelayError = Schema.is(TeamRelayError);

/** Signs Team Relay calls; only Team Relay services on this server hold one. */
export interface TeamRelayCredentials {
  readonly url: string;
  readonly secretKey: Uint8Array;
  readonly pubkey: string;
}

export class TeamRelay extends Context.Service<
  TeamRelay,
  {
    /**
     * Compliance reads take the calling client's auth session: a compliance session belongs to the
     * client that stepped up, and every other client of this server is refused.
     */
    readonly complianceDirectory: (
      clientSessionId: string,
    ) => Effect.Effect<TeamRelayComplianceDirectory, TeamRelayError>;
    /** The relay URL and this server's person key; refuses while off or unset. */
    readonly credentials: Effect.Effect<TeamRelayCredentials, TeamRelayError>;
    /** One NIP-86 call signed with `secretKey` (this server's person key unless given). */
    readonly call: (
      method: string,
      params: ReadonlyArray<unknown>,
      secretKey?: Uint8Array,
    ) => Effect.Effect<unknown, TeamRelayError>;
    readonly myPermissions: Effect.Effect<RelayPermissions, TeamRelayError>;
    /** The relay's own pubkey from its NIP-11 document; hosts pin it to check grants. */
    readonly relayPubkey: Effect.Effect<string, TeamRelayError>;
    readonly blossomUpload: (
      input: ({ readonly groupId: string } | { readonly emoji: string }) & {
        readonly bytes: Uint8Array;
        readonly mime: string;
      },
    ) => Effect.Effect<{ readonly sha256: string; readonly size: number }, TeamRelayError>;
    readonly blossomDownload: (
      sha256: string,
    ) => Effect.Effect<{ readonly mime: string; readonly bytes: Uint8Array }, TeamRelayError>;
    readonly status: Effect.Effect<TeamRelayStatus, TeamRelayError>;
    readonly people: Effect.Effect<typeof TeamRelayPeople.Type, TeamRelayError>;
    /** `teamrelay.listbots`: every bot for Admins, otherwise own bots and live team bots. */
    readonly bots: Effect.Effect<typeof TeamRelayBots.Type, TeamRelayError>;
    /** Hold changes and starting a compliance session need the calling client's auth session. */
    readonly admin: (
      action: TeamRelayAdminAction,
      clientSessionId?: string,
    ) => Effect.Effect<void, TeamRelayError>;
    readonly rotateKey: Effect.Effect<TeamRelayStatus, TeamRelayError>;
    /** Emits after this server's key is bound to a person or replaced. */
    readonly accountChanges: Stream.Stream<void>;
    /** Starts binding this server's key through TruSphere's Google login; one use, 10 minutes. */
    readonly startTruSphereSignIn: (
      input: TeamRelayTruSphereSignInStart,
    ) => Effect.Effect<TeamRelayTruSphereSignIn, TeamRelayError>;
    /** Redeems the one-use code of an `https_code` sign-in with TruSphere, then binds. */
    readonly completeTruSphereSignIn: (
      input: TeamRelayTruSphereSignInComplete,
    ) => Effect.Effect<TeamRelayTruSphereSignInCompleted, TeamRelayError>;
    /** Forgets a started sign-in, so its late callback or code is refused. */
    readonly cancelTruSphereSignIn: (
      input: TeamRelayTruSphereSignInCancel,
    ) => Effect.Effect<void, TeamRelayError>;
    /**
     * Binds with what TruSphere posted back for a started sign-in, or fails with why not. Says
     * whether it signed in to the relay or only connected to TruSphere.
     */
    /** Which kind of sign-in `state` started, or null when this server doesn't know it. */
    readonly truSphereSignInKind: (state: string) => Effect.Effect<"relay" | "trusphere" | null>;
    /**
     * The Connect to TruSphere button: binds with the relay vouching for this key, now.
     * `connected: false` when relay trust isn't available and the Google sign-in should follow.
     */
    readonly connectTruSphere: Effect.Effect<TeamRelayTruSphereConnect, TeamRelayError>;
    /**
     * Binds with relay trust when the binding needs it, at most once per back-off after a
     * failure. For startup and the periodic check; never fails.
     */
    readonly renewTruSphereRelayTrust: Effect.Effect<void>;
    readonly finishTruSphereSignIn: (form: {
      readonly state: string;
      readonly idToken?: string | undefined;
      readonly error?: string | undefined;
    }) => Effect.Effect<"relay" | "trusphere", TeamRelayError>;
    readonly org: Effect.Effect<TeamRelayOrg, TeamRelayError>;
    readonly holds: (
      clientSessionId: string,
    ) => Effect.Effect<typeof TeamRelayHolds.Type, TeamRelayError>;
    readonly compliance: (
      action: TeamRelayComplianceAction,
      clientSessionId: string,
    ) => Effect.Effect<TeamRelayComplianceResult, TeamRelayError>;
    readonly personalSlack: (
      input: PersonalSlackAction,
    ) => Effect.Effect<PersonalSlackResult, TeamRelayError>;
  }
>()("t3/teamRelay/TeamRelay") {}

/** The relay answers on its own URL over https (or http for a ws:// dev relay). */
const adminEndpoint = (relayUrl: string) => {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "ws:" || url.protocol === "http:" ? "http:" : "https:";
  return url.toString();
};

/** The relay's Google sign-in endpoint, at the root of its https form. */
const googleSignInEndpoint = (relayUrl: string) =>
  new URL(GOOGLE_SIGN_IN_PATH, adminEndpoint(relayUrl)).toString();

/** TruSphere's base URL: https, or http on this machine for development. */
const truSphereBase = (setting: string) => {
  try {
    const url = new URL(setting);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return null;
    if (url.username || url.password || url.search || url.hash) return null;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
};

/**
 * The callback a browser on this machine reaches this server at. TruSphere posts tokens only to
 * loopback, so a server listening elsewhere (or on a socket) can't take one.
 */
const loopbackReturnUrl = (address: NetAddress.SocketAddress) => {
  if (!NetAddress.isInetAddress(address)) return null;
  const ip = NetAddress.formatIp(address.address);
  const host =
    NetAddress.isUnspecified(address.address) || ip === "127.0.0.1"
      ? "127.0.0.1"
      : ip === "::1"
        ? "localhost"
        : null;
  return host === null ? null : `http://${host}:${address.port}${TEAM_RELAY_TRUSPHERE_RETURN_PATH}`;
};

const hexSha256 = (text: string) => bytesToHex(sha256(encoder.encode(text)));

/** The ID token nonces the relay expects for this key (team-relay `bindNonce` / `stepUpNonce`). */
const googleNonces = (pubkey: string) => ({
  bind: hexSha256(`team-relay-bind:${pubkey}`),
  stepUp: hexSha256(`team-relay-stepup:${pubkey}`),
});

/** The `Authorization` header and exact body bytes for one admin call. */
const signedCall = (
  secretKey: Uint8Array,
  relayUrl: string,
  method: string,
  params: ReadonlyArray<unknown>,
  createdAt: number,
) => {
  const body = encoder.encode(JSON.stringify({ method, params }));
  const event = signHttpAuth(secretKey, relayUrl, body, createdAt);
  return { body, authorization: nostrAuthorization(event) };
};

const signedBind = (
  secretKey: Uint8Array,
  endpoint: string,
  idToken: string,
  createdAt: number,
) => {
  const body = encoder.encode(JSON.stringify({ idToken }));
  return {
    body,
    authorization: nostrAuthorization(signHttpAuth(secretKey, endpoint, body, createdAt)),
  };
};

type RelayCall = { readonly method: string; readonly params: ReadonlyArray<unknown> };

const inviteParams = (action: {
  readonly email: string;
  readonly displayName: string;
  readonly orgRole: string;
  readonly guestExpiresAt?: string;
}) => [
  action.email,
  action.displayName,
  action.orgRole,
  ...(action.guestExpiresAt ? [action.guestExpiresAt] : []),
];

/** Admin actions that are one plain NIP-86 call; the rest need this service's own handling. */
const adminParams = (
  action: Exclude<
    TeamRelayAdminAction,
    { readonly _tag: "bindGoogle" | "startComplianceSession" | "endComplianceSession" }
  >,
): RelayCall => {
  switch (action._tag) {
    case "addPerson":
      return { method: "teamrelay.addperson", params: inviteParams(action) };
    case "setRole":
      return { method: "teamrelay.setrole", params: [action.personId, action.orgRole] };
    case "deactivate":
      return { method: "teamrelay.deactivate", params: [action.personId] };
    case "reactivate":
      return { method: "teamrelay.reactivate", params: [action.personId] };
    case "addKey":
      return { method: "teamrelay.addkey", params: [action.personId, action.pubkey] };
    case "revokeKey":
      return {
        method: "banpubkey",
        params: [action.pubkey, ...(action.reason ? [action.reason] : [])],
      };
    case "requestInvite":
      return { method: "teamrelay.requestinvite", params: inviteParams(action) };
    case "decideInvite":
      return { method: "teamrelay.decideinvite", params: [action.requestId, action.decision] };
    case "setOrgSettings":
      return { method: "teamrelay.setorgsettings", params: [action.patch] };
    case "createGroup":
      return { method: "teamrelay.creategroup", params: [action.name] };
    case "archiveGroup":
      return { method: "teamrelay.archivegroup", params: [action.groupId] };
    case "addGroupMember":
      return { method: "teamrelay.addgroupmember", params: [action.groupId, action.personId] };
    case "removeGroupMember":
      return { method: "teamrelay.removegroupmember", params: [action.groupId, action.personId] };
    case "grantConfidential":
      return {
        method: "teamrelay.grantconfidential",
        params: [action.subjectType, action.subjectId],
      };
    case "revokeConfidential":
      return {
        method: "teamrelay.revokeconfidential",
        params: [action.subjectType, action.subjectId],
      };
    case "grantCompliance":
      return { method: "teamrelay.grantcompliance", params: [action.personId] };
    case "revokeCompliance":
      return { method: "teamrelay.revokecompliance", params: [action.personId] };
    case "setRetention":
      return {
        method: "teamrelay.setretention",
        params: [action.scope, action.target, action.keepDays],
      };
    case "createHold":
      return { method: "teamrelay.compliance.createhold", params: [action.hold] };
    case "releaseHold":
      return { method: "teamrelay.compliance.releasehold", params: [action.holdId] };
    case "approveBot":
      return { method: "teamrelay.approvebot", params: [action.pubkey] };
    case "disableBot":
      return { method: "teamrelay.disablebot", params: [action.pubkey] };
    case "enableBot":
      return { method: "teamrelay.enablebot", params: [action.pubkey] };
  }
};

/** Compliance actions the relay answers as-is; the rest aren't built yet. */
type RelayComplianceAction = Extract<
  TeamRelayComplianceAction,
  { readonly _tag: "holdHistory" | "search" | "export" }
>;

const complianceParams = (action: RelayComplianceAction): RelayCall => {
  switch (action._tag) {
    case "holdHistory":
      return { method: "teamrelay.compliance.holdhistory", params: [action.holdId] };
    case "search":
      return { method: "teamrelay.compliance.search", params: [action.filters] };
    case "export":
      return { method: "teamrelay.compliance.export", params: [action.caseId, action.filters] };
  }
};

type FoundEvent = TeamRelayFoundEvent;
type ConversationType = NonNullable<TeamRelayComplianceScope["conversationTypes"]>[number];

/** The relay stops a compliance search at this many events (team-relay `SEARCH_LIMIT`). */
const RELAY_SEARCH_LIMIT = 500;
/** NIP-59 gift wraps: confidential DMs, which the relay stores but can't read. */
const GIFT_WRAP_KIND = 1059;

const conversationTypeOf = (found: FoundEvent): ConversationType | null => {
  if (found.event.kind === GIFT_WRAP_KIND) return "confidential_dm";
  switch (found.channel?.kind) {
    case "public":
    case "private":
    case "dm":
    case "t3_thread":
      return found.channel.kind;
    default:
      return null;
  }
};

/**
 * The scope's predicates over what the relay found. Versions are kept unless the scope says
 * `includeVersions: false`, so leaving it out never drops evidence.
 */
const inScope = (scope: TeamRelayComplianceScope) => (found: FoundEvent) => {
  if (scope.includeVersions === false && (found.hiddenAt !== null || found.supersededBy !== null))
    return false;
  if (scope.conversationTypes === undefined) return true;
  const type = conversationTypeOf(found);
  return type !== null && scope.conversationTypes.includes(type);
};

/** Who sent a message isn't something this server can tell for every officer; see `searchScope`. */
const narrowsActors = (scope: TeamRelayComplianceScope) =>
  scope.actorTypes !== undefined && new Set(scope.actorTypes).size < 3;

const fileSizes = (found: FoundEvent) =>
  found.event.tags
    .filter((tag) => tag[0] === "imeta")
    .map((tag) => {
      const size = tag.find((entry) => entry.startsWith("size "))?.slice(5);
      return size === undefined ? 0 : Number(size) || 0;
    });

const formatBytes = (bytes: number) =>
  bytes < 1024
    ? `${bytes} B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

const estimateOf = (
  found: ReadonlyArray<FoundEvent>,
  truncated: boolean,
): TeamRelayComplianceScopeEstimate => {
  const sizes = found.flatMap(fileSizes);
  const bytes =
    found.reduce((sum, item) => sum + encoder.encode(item.event.content).byteLength, 0) +
    sizes.reduce((sum, size) => sum + size, 0);
  const confidentialMetadataOnly = found.filter(
    (item) => conversationTypeOf(item) === "confidential_dm",
  ).length;
  const counted = `${found.length} ${found.length === 1 ? "message" : "messages"}, ${sizes.length} ${sizes.length === 1 ? "file" : "files"}, about ${formatBytes(bytes)}`;
  const summary = [
    truncated
      ? `At least ${counted}: the relay stops a search at ${RELAY_SEARCH_LIMIT} matches, so narrow the filters for an exact count.`
      : `${counted}.`,
    confidentialMetadataOnly > 0
      ? `${confidentialMetadataOnly} confidential ${confidentialMetadataOnly === 1 ? "message is" : "messages are"} metadata only; the relay can't read them.`
      : null,
  ]
    .filter((line) => line !== null)
    .join(" ");
  return { summary, messages: found.length, files: sizes.length, bytes, confidentialMetadataOnly };
};

const RelayReply = Schema.Struct({
  result: Schema.optional(Schema.Unknown),
  error: Schema.optional(Schema.String),
});
const decodeRelayReply = Schema.decodeUnknownEffect(RelayReply);
const decodeTruSphereSignInResult = Schema.decodeUnknownEffect(TruSphereSignInResult);
const decodeIdentity = Schema.decodeUnknownEffect(TeamRelayIdentity);
const decodePeople = Schema.decodeUnknownEffect(TeamRelayPeople);
const decodeBots = Schema.decodeUnknownEffect(TeamRelayBots);
const InviteDecision = Schema.Literals(["allow", "request", "deny"]);
const RelayPermissions = Schema.Struct({
  confidentialMode: Schema.Boolean,
  complianceOfficer: Schema.Boolean,
  complianceSession: Schema.NullOr(Schema.Struct({ expiresAt: Schema.String })),
  invite: Schema.Struct({ member: InviteDecision, guest: InviteDecision }),
});
type RelayPermissions = typeof RelayPermissions.Type;
const decodePermissions = Schema.decodeUnknownEffect(RelayPermissions);
const decodeDirectory = Schema.decodeUnknownEffect(TeamRelayComplianceDirectory);
const decodeFullAccess = Schema.decodeUnknownEffect(Schema.Array(TeamRelayFullAccessShare));
const decodeRelayInfo = Schema.decodeUnknownEffect(Schema.Struct({ pubkey: Schema.String }));
const decodeUpload = Schema.decodeUnknownEffect(
  Schema.Struct({ sha256: Schema.String, size: Schema.Number }),
);
const BLOSSOM_AUTH_SECONDS = 5 * 60;
const decodeOrgSettings = Schema.decodeUnknownEffect(TeamRelayOrgSettings);
const decodeGroups = Schema.decodeUnknownEffect(Schema.Array(TeamRelayGroup));
const decodeGrants = Schema.decodeUnknownEffect(TeamRelayGrants);
const decodeInviteRequests = Schema.decodeUnknownEffect(Schema.Array(TeamRelayInviteRequest));
const decodeRetention = Schema.decodeUnknownEffect(Schema.Array(TeamRelayRetentionPolicy));
const decodeHolds = Schema.decodeUnknownEffect(TeamRelayHolds);
const decodeHold = Schema.decodeUnknownEffect(TeamRelayHold);
const decodeSessionStart = Schema.decodeUnknownEffect(
  Schema.Struct({ sessionId: Schema.optional(Schema.String) }),
);
const decodeEvents = Schema.decodeUnknownEffect(Schema.Array(TeamRelayFoundEvent));
const decodeExport = Schema.decodeUnknownEffect(TeamRelayExport);

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* ServerSettingsService;
  const http = yield* HttpClient.HttpClient;
  // Built after the listener binds; absent where this service runs without one (CLI, tests).
  const httpServer = yield* Effect.serviceOption(HttpServer.HttpServer);
  // Absent where Kev isn't wired (CLI, tests); sign-in then binds at the relay only.
  const kevBinding = yield* Effect.serviceOption(KevBinding.KevBinding);
  const signedHttp = yield* Effect.serviceOption(SignedHttpClient.SignedHttpClient);
  const sql = yield* Effect.serviceOption(SqlClient.SqlClient);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const accountChanges = yield* PubSub.unbounded<void>();
  /** NIP-11 pubkeys by relay URL; a relay's key doesn't change while it runs. */
  const relayPubkeys = new Map<string, string>();
  /** Started TruSphere sign-ins by state: the key and relay they bind, and when they lapse. */
  const truSphereSignIns = new Map<
    string,
    {
      readonly pubkey: string;
      /** Null only for a TruSphere-only sign-in started without a relay. */
      readonly relayUrl: string | null;
      /** Renews the TruSphere binding only and leaves the relay sign-in alone. */
      readonly truSphereOnly: boolean;
      readonly expiresAt: number;
      /** `https_code`: TruSphere hands a code to the client instead of posting back here. */
      readonly remote: boolean;
      /** The client that started it, the only one that may complete or cancel it. */
      readonly clientSessionId: string | null;
    }
  >();
  /**
   * The client that opened this key's compliance session. The relay ties a session to the key,
   * which every client of this server shares, so the client tie is kept here. Lost on restart:
   * the session then shows as closed and stepping up again takes it over.
   */
  let complianceOwner: {
    readonly clientSessionId: string;
    readonly relayUrl: string;
    readonly pubkey: string;
    readonly sessionId: string | null;
  } | null = null;

  const failed = (detail: string) => (cause: unknown) =>
    new TeamRelayError({
      reason: "failed",
      detail: `${detail}${cause instanceof Error ? `: ${cause.message}` : ""}`,
    });

  /** The relay URL, or null when none is set. */
  const relayUrl = Effect.gen(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Settings could not be read")),
    );
    const url = current.teamRelayUrl.trim();
    return url === "" ? null : url;
  });

  const secretKey = secrets
    .getOrCreateRandom(TEAM_RELAY_KEY_SECRET, 32)
    .pipe(Effect.mapError(failed("The key could not be read")));

  /** POSTs to the relay; a refusal carries the relay's own message and HTTP status. */
  const post = Effect.fn("TeamRelay.post")(function* (
    endpoint: string,
    authorization: string,
    body: Uint8Array,
    contentType: string,
  ) {
    const request = HttpClientRequest.post(endpoint).pipe(
      HttpClientRequest.setHeader("authorization", authorization),
      HttpClientRequest.bodyUint8Array(body, contentType),
    );
    const response = yield* http.execute(request).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(
        (cause) =>
          new TeamRelayError({
            reason: "unreachable",
            detail: `The relay couldn't be reached (${String(cause)}).`,
          }),
      ),
    );
    const reply = yield* response.json.pipe(
      Effect.flatMap(decodeRelayReply),
      Effect.tapError((cause) => Effect.logDebug("Relay reply was not NIP-86", cause)),
      Effect.mapError(
        () =>
          new TeamRelayError({
            reason: "unreachable",
            detail: `The relay answered HTTP ${response.status} without a NIP-86 reply.`,
            status: response.status,
          }),
      ),
    );
    if (response.status !== 200) {
      return yield* new TeamRelayError({
        reason: "refused",
        detail: reply.error ?? `HTTP ${response.status}`,
        status: response.status,
      });
    }
    return reply.result;
  });

  /** One NIP-86 admin call signed with this server's key. */
  const call = Effect.fn("TeamRelay.call")(function* (
    url: string,
    method: string,
    params: ReadonlyArray<unknown>,
    signingKey?: Uint8Array,
  ) {
    const key = signingKey ?? (yield* secretKey);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const { body, authorization } = signedCall(key, url, method, params, now);
    return yield* post(adminEndpoint(url), authorization, body, ADMIN_CONTENT_TYPE);
  });

  const understood =
    (what: string) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.mapError((error) =>
          isTeamRelayError(error) ? error : failed(`The relay's ${what} was not understood`)(error),
        ),
      );

  /** How this person invites, as `teamrelay.mypermissions` reports it for a Member. */
  const invitesOf = (decision: RelayPermissions["invite"]["member"]) =>
    decision === "allow" ? "add" : decision === "request" ? "request" : "none";

  const ownsSession = (relayUrlNow: string, pubkey: string) =>
    complianceOwner !== null &&
    complianceOwner.relayUrl === relayUrlNow &&
    complianceOwner.pubkey === pubkey
      ? complianceOwner
      : null;

  /** The relay's open session, only while this server knows which client opened it. */
  const ownedSession = (
    relayUrlNow: string,
    pubkey: string,
    officerPersonId: string,
    session: { readonly expiresAt: string },
  ): TeamRelayStatus["complianceSession"] => {
    const owner = ownsSession(relayUrlNow, pubkey);
    if (owner === null) return null;
    return {
      expiresAt: session.expiresAt,
      officerPersonId,
      pubkey,
      clientSessionId: owner.clientSessionId,
      ...(owner.sessionId === null ? {} : { sessionId: owner.sessionId }),
    };
  };

  /** Refuses unless `clientSessionId` is the client that opened this key's compliance session. */
  const requireSessionOwner = Effect.fn("TeamRelay.requireSessionOwner")(function* (
    url: string,
    clientSessionId: string | undefined,
  ) {
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    const owner = ownsSession(url, pubkey);
    if (
      owner !== null &&
      clientSessionId !== undefined &&
      owner.clientSessionId === clientSessionId
    )
      return;
    return yield* new TeamRelayError({
      reason: "refused",
      detail:
        owner === null
          ? "Step up to open a compliance session on this device."
          : "This compliance session is open on another device. End it, then step up on this one.",
      status: 403,
    });
  });

  const status: Effect.Effect<TeamRelayStatus, TeamRelayError> = Effect.gen(function* () {
    const url = yield* relayUrl;
    if (url === null)
      return {
        url: null,
        pubkey: null,
        state: "not-configured",
        identity: null,
        detail: null,
        permissions: null,
        googleNonces: null,
        complianceSession: null,
      } as const;
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    const base = {
      url,
      pubkey,
      permissions: null,
      googleNonces: googleNonces(pubkey),
      complianceSession: null,
    };
    return yield* call(url, "teamrelay.whoami", []).pipe(
      Effect.flatMap(decodeIdentity),
      Effect.flatMap((identity) =>
        call(url, "teamrelay.mypermissions", []).pipe(
          Effect.flatMap(decodePermissions),
          Effect.option,
          Effect.map((granted): TeamRelayStatus => {
            const relay = granted._tag === "Some" ? granted.value : null;
            return {
              ...base,
              state: "connected",
              identity,
              detail: null,
              permissions:
                relay === null
                  ? null
                  : {
                      confidentialMode: relay.confidentialMode,
                      complianceOfficer: relay.complianceOfficer,
                      invites: invitesOf(relay.invite.member),
                    },
              complianceSession:
                relay?.complianceOfficer && relay.complianceSession
                  ? ownedSession(url, pubkey, identity.personId, relay.complianceSession)
                  : null,
            };
          }),
        ),
      ),
      Effect.catch((error) => {
        if (isTeamRelayError(error) && error.reason === "refused" && error.status === 403)
          return Effect.succeed<TeamRelayStatus>({
            ...base,
            state: "unbound",
            identity: null,
            detail: error.detail,
          });
        const detail = isTeamRelayError(error)
          ? error.detail
          : "The relay's answer was not understood.";
        return Effect.succeed<TeamRelayStatus>({
          ...base,
          state: "unreachable",
          identity: null,
          detail,
        });
      }),
    );
  }).pipe(
    Effect.flatMap((relayStatus) =>
      Option.match(kevBinding, {
        onNone: () => Effect.succeed(relayStatus),
        onSome: (binding) =>
          binding.status.pipe(
            Effect.map((truSphereBinding) => ({ ...relayStatus, truSphereBinding })),
          ),
      }),
    ),
    Effect.withSpan("TeamRelay.status"),
  );

  const requireUrl = relayUrl.pipe(
    Effect.filterOrFail(
      (url): url is string => url !== null,
      () => new TeamRelayError({ reason: "not-configured", detail: "Set the relay URL first." }),
    ),
  );

  const people = Effect.gen(function* () {
    const url = yield* requireUrl;
    const result = yield* call(url, "teamrelay.listpeople", []);
    return yield* decodePeople(result).pipe(
      Effect.mapError(failed("The relay's people list was not understood")),
    );
  }).pipe(Effect.withSpan("TeamRelay.people"));

  const bots = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* call(url, "teamrelay.listbots", []).pipe(
      Effect.flatMap(decodeBots),
      understood("bot list"),
    );
  }).pipe(Effect.withSpan("TeamRelay.bots"));

  /** One relay-trust bind at a time; startup, sign-in and Connect may all ask at once. */
  const relayTrustLock = yield* Semaphore.make(1);
  /** When an automatic or clicked relay-trust bind last failed; automatic ones wait it out. */
  let relayTrustFailedAt: number | null = null;

  /** The relay's refusal of `teamrelay.attest` as a binding failure; never a token. */
  const attestFailure = (error: TeamRelayError): TruSphereBindingFailure => {
    if (error.reason === "unreachable") return { reason: "unreachable", step: "relay" };
    if (error.reason !== "refused") return { reason: "failed", step: "relay" };
    const code = ATTEST_CODE.exec(error.detail)?.[0];
    return {
      reason: "refused",
      step: "relay",
      ...(error.status === undefined ? {} : { status: error.status }),
      ...(code === undefined ? {} : { code }),
    };
  };

  /** `effect` alone under `relayTrustLock`; None when the lock or `effect` passed its bound. */
  const oneRelayTrust = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(relayTrustLock.take(1).pipe(Effect.timeoutOption(RELAY_TRUST_LOCK_WAIT))).pipe(
        Effect.flatMap((taken) =>
          Option.isNone(taken)
            ? Effect.succeedNone
            : restore(effect.pipe(Effect.timeoutOption(RELAY_TRUST_WAIT))).pipe(
                Effect.ensuring(relayTrustLock.release(1)),
              ),
        ),
      ),
    );

  /**
   * Asks the relay to vouch for this key to TruSphere (`teamrelay.attest`), then binds with it.
   * Null when nothing was tried: no binding service or relay URL, the binding is fine, or an
   * automatic try is still backing off. None when it gave up after its bound.
   */
  const relayTrust = Effect.fn("TeamRelay.relayTrust")(
    function* (options: { readonly force: boolean; readonly ignoreBackoff: boolean }) {
      if (Option.isNone(kevBinding)) return null;
      const binding = kevBinding.value;
      const url = yield* relayUrl;
      if (url === null) return null;
      // An automatic bind is stored only while the binding is still the one judged here.
      let onlyIf: number | undefined;
      if (!options.force) {
        const due = yield* binding.needsRelayBind;
        if (Option.isNone(due)) return null;
        onlyIf = due.value;
      }
      const now = yield* Clock.currentTimeMillis;
      if (
        !options.ignoreBackoff &&
        relayTrustFailedAt !== null &&
        now - relayTrustFailedAt < RELAY_TRUST_BACKOFF_MILLIS
      )
        return null;
      const outcome = yield* binding.bindRelay(
        (audience) =>
          call(url, "teamrelay.attest", [audience]).pipe(
            Effect.mapError((error) =>
              isTeamRelayError(error)
                ? attestFailure(error)
                : { reason: "failed" as const, step: "relay" as const },
            ),
          ),
        onlyIf,
      );
      relayTrustFailedAt = outcome._tag === "failed" ? yield* Clock.currentTimeMillis : null;
      return outcome;
    },
    (effect) => oneRelayTrust(effect),
  );

  const renewTruSphereRelayTrust = relayTrust({ force: false, ignoreBackoff: false }).pipe(
    Effect.tap((ran) =>
      Option.isNone(ran)
        ? Effect.logWarning("renewing this server's TruSphere binding through the relay timed out")
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("renewing this server's TruSphere binding through the relay failed", {
        cause,
      }),
    ),
    Effect.asVoid,
    Effect.withSpan("TeamRelay.renewTruSphereRelayTrust"),
  );

  const connectWithRelayTrust = Effect.gen(function* () {
    const ran = yield* relayTrust({ force: true, ignoreBackoff: true });
    if (Option.isNone(ran))
      return yield* new TeamRelayError({
        reason: "unreachable",
        detail: "Connecting to TruSphere took too long. Try again.",
      });
    const outcome = ran.value;
    if (outcome === null) return { connected: false };
    if (outcome._tag !== "failed") return { connected: true };
    const { failure } = outcome;
    const fallback =
      (failure.step === "relay" && failure.reason === "refused") ||
      (failure.code !== undefined && RELAY_TRUST_FALLBACK_CODES.has(failure.code));
    if (fallback) return { connected: false };
    return yield* new TeamRelayError({
      reason: failure.reason === "unreachable" ? "unreachable" : "refused",
      detail: truSphereBindingFailureDetail(failure),
      ...(failure.status === undefined ? {} : { status: failure.status }),
    });
  }).pipe(Effect.withSpan("TeamRelay.connectTruSphere"));

  /** POST /auth/google: the NIP-98 event is signed by the key being bound (team-relay docs/auth.md). */
  const bindGoogle = Effect.fn("TeamRelay.bindGoogle")(function* (url: string, idToken: string) {
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const endpoint = googleSignInEndpoint(url);
    const { body, authorization } = signedBind(key, endpoint, idToken, now);
    yield* post(endpoint, authorization, body, "application/json");
    yield* PubSub.publish(accountChanges, undefined);
    // The same token binds this key for Kev through TruSphere; that never fails the sign-in.
    if (Option.isSome(kevBinding)) yield* kevBinding.value.bind(idToken);
    // Signing in is a click, so relay trust tries now if that bind left no usable binding.
    yield* relayTrust({ force: false, ignoreBackoff: true }).pipe(
      Effect.ignoreCause({ log: true }),
    );
  });

  /** Binds for TruSphere alone, failing with the reason when TruSphere didn't bind. */
  const connectTruSphere = Effect.fn("TeamRelay.connectTruSphere")(function* (idToken: string) {
    if (Option.isNone(kevBinding))
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "This server can't connect to TruSphere.",
      });
    const outcome = yield* kevBinding.value.bind(idToken);
    if (outcome._tag !== "failed") return;
    const { failure } = outcome;
    return yield* new TeamRelayError({
      reason: failure.reason === "unreachable" ? "unreachable" : "refused",
      detail: truSphereBindingFailureDetail(failure),
      ...(failure.status === undefined ? {} : { status: failure.status }),
    });
  });

  const signedIn = (
    entry: { readonly relayUrl: string | null; readonly truSphereOnly: boolean },
    idToken: string,
  ) =>
    entry.truSphereOnly || entry.relayUrl === null
      ? connectTruSphere(idToken)
      : bindGoogle(entry.relayUrl, idToken);

  /** TruSphere's base URL from settings, or why there is none. */
  const truSphereBaseUrl = Effect.gen(function* () {
    const setting = (yield* settings.getSettings.pipe(
      Effect.mapError(failed("Settings could not be read")),
    )).teamRelayTruSphereUrl.trim();
    if (setting === "")
      return yield* new TeamRelayError({
        reason: "not-configured",
        detail: "Set the TruSphere URL first.",
      });
    const base = truSphereBase(setting);
    if (base === null)
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "The TruSphere URL must be an https:// address (http:// only for localhost).",
      });
    return base;
  });

  const startTruSphereSignIn = Effect.fn("TeamRelay.startTruSphereSignIn")(function* (
    input: TeamRelayTruSphereSignInStart,
  ) {
    const truSphereOnly = input.truSphereOnly === true;
    if (truSphereOnly && Option.isNone(kevBinding))
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "This server can't connect to TruSphere.",
      });
    const url = truSphereOnly ? yield* relayUrl : yield* requireUrl;
    const base = yield* truSphereBaseUrl;
    const remote = input.transport === "https_code";
    if (remote && input.clientSessionId === undefined)
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "A remote sign-in needs a client session id.",
      });
    const returnUrl = remote
      ? null
      : Option.match(httpServer, {
          onNone: () => null,
          onSome: (server) => loopbackReturnUrl(server.address),
        });
    if (!remote && returnUrl === null)
      return yield* new TeamRelayError({
        reason: "failed",
        detail:
          "This server doesn't listen on 127.0.0.1, so TruSphere can't return to it. Use Google sign-in instead.",
      });
    const envId = remote
      ? yield* Option.match(serverEnvironment, {
          onNone: () =>
            Effect.fail(
              new TeamRelayError({
                reason: "failed",
                detail: "This server can't start a remote sign-in.",
              }),
            ),
          onSome: (environment) => environment.getEnvironmentId,
        })
      : null;
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    const now = yield* Clock.currentTimeMillis;
    for (const [state, entry] of truSphereSignIns)
      if (entry.expiresAt <= now) truSphereSignIns.delete(state);
    // Each start is a click; a flood of them must not grow without bound.
    while (truSphereSignIns.size >= MAX_PENDING_TRUSPHERE_SIGN_INS)
      truSphereSignIns.delete(truSphereSignIns.keys().next().value!);
    const state = bytesToHex(randomBytes(32));
    truSphereSignIns.set(state, {
      pubkey,
      relayUrl: url,
      truSphereOnly,
      expiresAt: now + TRUSPHERE_SIGN_IN_MILLIS,
      remote,
      clientSessionId: input.clientSessionId ?? null,
    });
    const start = new URL(`${base}${TRUSPHERE_START_PATH}`);
    start.search = new URLSearchParams(
      envId !== null && input.clientSessionId !== undefined
        ? {
            purpose: "bind",
            transport: "https_code",
            envId,
            pubkey,
            clientSessionId: input.clientSessionId,
            state,
          }
        : { nonce: googleNonces(pubkey).bind, state, return: returnUrl ?? "" },
    ).toString();
    return { url: start.toString(), state };
  });

  /** Takes a pending sign-in for the client that started it; one use. */
  const takeSignIn = Effect.fn("TeamRelay.takeSignIn")(function* (
    state: string,
    clientSessionId: string,
  ) {
    const entry = truSphereSignIns.get(state);
    if (!entry || entry.clientSessionId !== clientSessionId) return null;
    truSphereSignIns.delete(state);
    return entry.expiresAt <= (yield* Clock.currentTimeMillis) ? null : entry;
  });

  const completeTruSphereSignIn = Effect.fn("TeamRelay.completeTruSphereSignIn")(function* (
    input: TeamRelayTruSphereSignInComplete,
  ) {
    const entry = yield* takeSignIn(input.state, input.clientSessionId);
    if (entry === null || !entry.remote)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "This sign-in expired, was cancelled or was already used. Start it again.",
      });
    const base = yield* truSphereBaseUrl;
    const response = yield* http
      .execute(
        HttpClientRequest.post(`${base}${TRUSPHERE_EXCHANGE_PATH}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            code: input.code,
            state: input.state,
            clientSessionId: input.clientSessionId,
          }),
        ),
      )
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.tapError((cause) => Effect.logDebug("TruSphere code exchange failed", cause)),
        Effect.mapError(
          () =>
            new TeamRelayError({
              reason: "unreachable",
              detail: "TruSphere couldn't be reached. Try again.",
            }),
        ),
      );
    // An older TruSphere has no code exchange yet; only the loopback sign-in works with it.
    if (response.status === 404 || response.status === 405)
      return yield* new TeamRelayError({
        reason: "refused",
        detail:
          "Your TruSphere doesn't support signing in from another computer yet. Sign in on the computer this server runs on.",
        status: response.status,
      });
    if (response.status !== 200)
      return yield* new TeamRelayError({
        reason: "refused",
        detail:
          response.status === 403
            ? "TruSphere refused this account. Use your work Google account."
            : "TruSphere didn't accept that code. Start the sign-in again.",
        status: response.status,
      });
    const result = yield* response.json.pipe(
      Effect.flatMap(decodeTruSphereSignInResult),
      // The answer carries an ID token, so only the failure's kind is logged.
      Effect.tapError((cause) =>
        Effect.logDebug("TruSphere sign-in answer was not understood", cause._tag),
      ),
      Effect.mapError(
        () =>
          new TeamRelayError({
            reason: "failed",
            detail: "TruSphere's sign-in answer was not understood.",
          }),
      ),
    );
    if (result.purpose !== "bind")
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "That code is for a different kind of sign-in.",
      });
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    if (pubkey !== entry.pubkey)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "This server's key changed after the sign-in started. Start it again.",
      });
    yield* signedIn(entry, result.idToken);
    return { claims: result.claims };
  });

  const cancelTruSphereSignIn = Effect.fn("TeamRelay.cancelTruSphereSignIn")(function* (
    input: TeamRelayTruSphereSignInCancel,
  ) {
    const entry = yield* takeSignIn(input.state, input.clientSessionId);
    if (entry === null || !entry.remote) return;
    // TruSphere forgets its side too; this side is already gone, so a failure changes nothing.
    yield* Effect.gen(function* () {
      const base = yield* truSphereBaseUrl;
      yield* http.execute(
        HttpClientRequest.post(`${base}${TRUSPHERE_CANCEL_PATH}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({
            state: input.state,
            clientSessionId: input.clientSessionId,
          }),
        ),
      );
    }).pipe(Effect.timeout("5 seconds"), Effect.ignore);
  });

  const truSphereSignInKind = (state: string) =>
    Effect.sync(() => {
      const entry = truSphereSignIns.get(state);
      return entry === undefined ? null : entry.truSphereOnly ? "trusphere" : "relay";
    });

  const finishTruSphereSignIn = Effect.fn("TeamRelay.finishTruSphereSignIn")(function* (form: {
    readonly state: string;
    readonly idToken?: string | undefined;
    readonly error?: string | undefined;
  }) {
    const entry = truSphereSignIns.get(form.state);
    truSphereSignIns.delete(form.state);
    if (!entry || entry.remote || entry.expiresAt <= (yield* Clock.currentTimeMillis))
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "This sign-in expired or was already used. Start it again in T3 Code.",
      });
    if (form.error !== undefined || !form.idToken)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: `TruSphere didn't sign you in (${form.error?.slice(0, 100) || "no token"}).`,
      });
    yield* relayUrl;
    const pubkey = bytesToHex(schnorr.getPublicKey(yield* secretKey));
    if (pubkey !== entry.pubkey)
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "This server's key changed after the sign-in started. Start it again in T3 Code.",
      });
    yield* signedIn(entry, form.idToken);
    return entry.truSphereOnly ? "trusphere" : "relay";
  });

  const admin = Effect.fn("TeamRelay.admin")(function* (
    action: TeamRelayAdminAction,
    clientSessionId?: string,
  ) {
    const url = yield* requireUrl;
    switch (action._tag) {
      case "bindGoogle":
        return yield* bindGoogle(url, action.idToken);
      case "startComplianceSession": {
        if (clientSessionId === undefined)
          return yield* new TeamRelayError({
            reason: "refused",
            detail: "A compliance session must be started from a signed-in client.",
          });
        const started = yield* call(url, "teamrelay.compliance.startsession", [action.idToken]);
        const { sessionId } = yield* decodeSessionStart(started ?? {}).pipe(
          Effect.orElseSucceed(() => ({ sessionId: undefined })),
        );
        complianceOwner = {
          clientSessionId,
          relayUrl: url,
          pubkey: bytesToHex(schnorr.getPublicKey(yield* secretKey)),
          sessionId: sessionId ?? null,
        };
        return;
      }
      // Any client may end it: that is how a session left open on another device is closed.
      case "endComplianceSession":
        yield* call(url, "teamrelay.compliance.endsession", []);
        complianceOwner = null;
        return;
      case "createHold":
      case "releaseHold":
        yield* requireSessionOwner(url, clientSessionId);
        yield* call(url, adminParams(action).method, adminParams(action).params);
        return;
      default: {
        const { method, params } = adminParams(action);
        yield* call(url, method, params);
      }
    }
  });

  const org = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* Effect.all(
      {
        settings: call(url, "teamrelay.getorgsettings", []).pipe(Effect.flatMap(decodeOrgSettings)),
        groups: call(url, "teamrelay.listgroups", []).pipe(Effect.flatMap(decodeGroups)),
        grants: call(url, "teamrelay.listgrants", []).pipe(Effect.flatMap(decodeGrants)),
        inviteRequests: call(url, "teamrelay.listinviterequests", []).pipe(
          Effect.flatMap(decodeInviteRequests),
        ),
        retention: call(url, "teamrelay.listretention", []).pipe(Effect.flatMap(decodeRetention)),
        fullAccessShares: call(url, "teamrelay.listfullaccessshares", []).pipe(
          Effect.flatMap(decodeFullAccess),
        ),
      },
      { concurrency: "unbounded" },
    ).pipe(understood("org admin answer"));
  }).pipe(Effect.withSpan("TeamRelay.org"));

  const holds = Effect.fn("TeamRelay.holds")(function* (clientSessionId: string) {
    const url = yield* requireUrl;
    yield* requireSessionOwner(url, clientSessionId);
    return yield* call(url, "teamrelay.compliance.listholds", []).pipe(
      Effect.flatMap(decodeHolds),
      understood("hold list"),
    );
  });

  /** What the relay finds for a scope, narrowed by the predicates it doesn't know. */
  const findInScope = Effect.fn("TeamRelay.findInScope")(function* (
    url: string,
    scope: TeamRelayComplianceScope,
    limit: number | undefined,
  ) {
    if (narrowsActors(scope))
      return yield* new TeamRelayError({
        reason: "refused",
        detail: "Filtering by who sent a message needs a relay update. Search without that filter.",
      });
    const relayLimit = Math.min(limit ?? RELAY_SEARCH_LIMIT, RELAY_SEARCH_LIMIT);
    const found = yield* call(url, "teamrelay.compliance.search", [scope.filters, relayLimit]).pipe(
      Effect.flatMap(decodeEvents),
      understood("search results"),
    );
    return { events: found.filter(inScope(scope)), truncated: found.length >= relayLimit };
  });

  /**
   * A new hold version if `expectedVersion` is still the latest. The relay has no compare-and-set,
   * so a change landing between the read and the write still wins; the window is one round trip.
   */
  const updateHold = Effect.fn("TeamRelay.updateHold")(function* (
    url: string,
    action: Extract<TeamRelayComplianceAction, { readonly _tag: "updateHold" }>,
  ) {
    const versions = yield* call(url, "teamrelay.compliance.holdhistory", [action.holdId]).pipe(
      Effect.flatMap(decodeHolds),
      understood("hold history"),
    );
    const latest = versions.reduce<TeamRelayHold | null>(
      (newest, version) => (newest === null || version.version > newest.version ? version : newest),
      null,
    );
    if (latest === null)
      return yield* new TeamRelayError({ reason: "refused", detail: "No such hold.", status: 404 });
    if (latest.version !== action.expectedVersion)
      return { _tag: "holdConflict", latestHold: latest } as const;
    const hold = yield* call(url, "teamrelay.compliance.updatehold", [
      action.holdId,
      action.hold,
    ]).pipe(Effect.flatMap(decodeHold), understood("updated hold"));
    return { _tag: "holdUpdated", hold } as const;
  });

  const compliance = Effect.fn("TeamRelay.compliance")(function* (
    action: TeamRelayComplianceAction,
    clientSessionId: string,
  ) {
    const url = yield* requireUrl;
    yield* requireSessionOwner(url, clientSessionId);
    switch (action._tag) {
      case "updateHold":
        return yield* updateHold(url, action);
      case "searchScope": {
        const { events } = yield* findInScope(url, action.scope, action.limit);
        return { _tag: "search", events } as const;
      }
      case "estimateScope": {
        const { events, truncated } = yield* findInScope(url, action.scope, undefined);
        return { _tag: "estimateScope", estimate: estimateOf(events, truncated) } as const;
      }
      // The relay builds no multi-part signed exports yet.
      case "startLargeExport":
      case "largeExportStatus":
        return yield* new TeamRelayError({
          reason: "refused",
          detail:
            "This relay can't build large exports yet. Narrow the case to export it in one go.",
        });
    }
    const { method, params } = complianceParams(action);
    const result = yield* call(url, method, params);
    switch (action._tag) {
      case "holdHistory":
        return {
          _tag: "holdHistory",
          versions: yield* decodeHolds(result).pipe(understood("hold history")),
        } as const;
      case "search":
        return {
          _tag: "search",
          events: yield* decodeEvents(result).pipe(understood("search results")),
        } as const;
      case "export":
        return {
          _tag: "export",
          export: yield* decodeExport(result).pipe(understood("export")),
        } as const;
    }
  });

  const rotateKey = Effect.gen(function* () {
    yield* relayUrl;
    const remove = secrets
      .remove(TEAM_RELAY_KEY_SECRET)
      .pipe(Effect.mapError(failed("The old key could not be removed")));
    // The binding is for the old key: it ends before the key goes and can't be read until it has.
    const settled = yield* Option.match(kevBinding, {
      onNone: () => remove.pipe(Effect.as(true)),
      onSome: (binding) => binding.replaceKey(remove),
    });
    if (!settled)
      return yield* new TeamRelayError({
        reason: "failed",
        detail: "The old key was not removed in time. Try again.",
      });
    yield* PubSub.publish(accountChanges, undefined);
    return yield* status;
  }).pipe(Effect.withSpan("TeamRelay.rotateKey"));

  /** Called when the hold or search form opens; the relay audits each call. */
  const complianceDirectory = Effect.fn("TeamRelay.complianceDirectory")(function* (
    clientSessionId: string,
  ) {
    const url = yield* requireUrl;
    yield* requireSessionOwner(url, clientSessionId);
    return yield* call(url, "teamrelay.compliance.directory", []).pipe(
      Effect.flatMap(decodeDirectory),
      understood("directory"),
    );
  });

  const credentials = Effect.gen(function* () {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    return { url, secretKey: key, pubkey: bytesToHex(schnorr.getPublicKey(key)) };
  });

  const myPermissions = Effect.gen(function* () {
    const url = yield* requireUrl;
    return yield* call(url, "teamrelay.mypermissions", []).pipe(
      Effect.flatMap(decodePermissions),
      understood("permissions"),
    );
  }).pipe(Effect.withSpan("TeamRelay.myPermissions"));

  const relayPubkey = Effect.gen(function* () {
    const url = yield* requireUrl;
    const known = relayPubkeys.get(url);
    if (known) return known;
    const response = yield* http
      .execute(
        HttpClientRequest.get(adminEndpoint(url)).pipe(
          HttpClientRequest.setHeader("accept", "application/nostr+json"),
        ),
      )
      .pipe(
        Effect.timeout("15 seconds"),
        Effect.tapError((cause) => Effect.logDebug("Relay info request failed", cause)),
        Effect.mapError(
          () =>
            new TeamRelayError({ reason: "unreachable", detail: "The relay couldn't be reached." }),
        ),
      );
    const info = yield* response.json.pipe(
      Effect.flatMap(decodeRelayInfo),
      understood("information document"),
    );
    relayPubkeys.set(url, info.pubkey);
    return info.pubkey;
  }).pipe(Effect.withSpan("TeamRelay.relayPubkey"));

  /** A kind 24242 Blossom auth (BUD-01) that names one blob and expires soon. */
  const blossomAuthorization = (
    key: Uint8Array,
    verb: "upload" | "get",
    sha256Hex: string,
    now: number,
    target?: { readonly groupId: string } | { readonly emoji: string },
  ) => {
    const pubkey = bytesToHex(schnorr.getPublicKey(key));
    const tags = [
      ["t", verb],
      ["x", sha256Hex],
      ["expiration", String(now + BLOSSOM_AUTH_SECONDS)],
      ...(target ? ["emoji" in target ? ["emoji", target.emoji] : ["h", target.groupId]] : []),
    ];
    const id = bytesToHex(
      sha256(encoder.encode(JSON.stringify([0, pubkey, now, 24242, tags, ""]))),
    );
    const sig = bytesToHex(schnorr.sign(id, key));
    return nostrAuthorization({ id, pubkey, created_at: now, kind: 24242, tags, content: "", sig });
  };

  const blossomFailure = (response: HttpClientResponse.HttpClientResponse) =>
    new TeamRelayError({
      reason: "refused",
      detail:
        response.headers["x-reason"] ?? `The relay's file store answered HTTP ${response.status}.`,
      status: response.status,
    });

  const blossomUnreachable = () =>
    new TeamRelayError({
      reason: "unreachable",
      detail: "The relay's file store couldn't be reached.",
    });

  const blossomUpload = Effect.fn("TeamRelay.blossomUpload")(function* (
    input: ({ readonly groupId: string } | { readonly emoji: string }) & {
      readonly bytes: Uint8Array;
      readonly mime: string;
    },
  ) {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const hash = bytesToHex(sha256(input.bytes));
    const response = yield* http
      .execute(
        HttpClientRequest.put(new URL("/upload", adminEndpoint(url)).toString()).pipe(
          HttpClientRequest.setHeader(
            "authorization",
            blossomAuthorization(key, "upload", hash, now, input),
          ),
          HttpClientRequest.bodyUint8Array(input.bytes, input.mime || "application/octet-stream"),
        ),
      )
      .pipe(Effect.timeout("60 seconds"), Effect.mapError(blossomUnreachable));
    if (response.status !== 200) return yield* blossomFailure(response);
    const uploaded = yield* response.json.pipe(Effect.flatMap(decodeUpload), understood("upload"));
    return { sha256: uploaded.sha256, size: uploaded.size };
  });

  const blossomDownload = Effect.fn("TeamRelay.blossomDownload")(function* (sha256Hex: string) {
    const url = yield* requireUrl;
    const key = yield* secretKey;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const response = yield* http
      .execute(
        HttpClientRequest.get(new URL(`/${sha256Hex}`, adminEndpoint(url)).toString()).pipe(
          HttpClientRequest.setHeader(
            "authorization",
            blossomAuthorization(key, "get", sha256Hex, now),
          ),
        ),
      )
      .pipe(Effect.timeout("60 seconds"), Effect.mapError(blossomUnreachable));
    if (response.status !== 200) return yield* blossomFailure(response);
    const buffer = yield* response.arrayBuffer.pipe(Effect.mapError(blossomUnreachable));
    return {
      mime: response.headers["content-type"] ?? "application/octet-stream",
      bytes: new Uint8Array(buffer),
    };
  });

  return TeamRelay.of({
    status,
    people,
    bots,
    admin,
    rotateKey,
    accountChanges: Stream.fromPubSub(accountChanges),
    startTruSphereSignIn,
    completeTruSphereSignIn,
    cancelTruSphereSignIn,
    finishTruSphereSignIn,
    truSphereSignInKind,
    connectTruSphere: connectWithRelayTrust,
    renewTruSphereRelayTrust,
    org,
    holds,
    compliance,
    complianceDirectory,
    personalSlack: makePersonalSlack(
      status,
      Option.getOrUndefined(signedHttp),
      Option.getOrUndefined(sql),
    ),
    credentials,
    call: Effect.fn("TeamRelay.callRelay")(function* (method, params, key) {
      return yield* call(yield* requireUrl, method, params, key);
    }),
    myPermissions,
    relayPubkey,
    blossomUpload,
    blossomDownload,
  });
});

export const layer = Layer.effect(TeamRelay, make);

/** How often the server checks whether its TruSphere binding needs relay trust. */
const RELAY_TRUST_CHECK_EVERY = "10 minutes";

/**
 * Binds with relay trust at startup and renews it from then on. Bots never come here: they bind
 * nothing of their own, and the relay refuses to vouch for bot keys anyway.
 */
export const layerRelayTrustRenewal = Layer.effectDiscard(
  Effect.gen(function* () {
    const teamRelay = yield* TeamRelay;
    yield* teamRelay.renewTruSphereRelayTrust.pipe(
      Effect.repeat(Schedule.spaced(RELAY_TRUST_CHECK_EVERY)),
      Effect.forkScoped,
    );
  }),
);

/** A bind failure in words a person can act on; codes are TruSphere's fixed tokens. */
const truSphereBindingFailureDetail = (failure: TruSphereBindingFailure) => {
  if (failure.step === "relay")
    return failure.reason === "unreachable"
      ? "Ping couldn't be reached to vouch for this server. Try again."
      : `Ping wouldn't vouch for this server (${failure.code ?? `HTTP ${failure.status ?? "error"}`}).`;
  switch (failure.reason) {
    case "refused":
      return `TruSphere refused the connection (${failure.code ?? `HTTP ${failure.status ?? "error"}`}).`;
    case "unreachable":
      return "TruSphere couldn't be reached. Try again.";
    case "no-trusphere-url":
      return "Set the TruSphere URL first.";
    case "no-relay-key":
      return "This server has no Ping key yet. Set the relay URL first.";
    case "failed":
      return "Connecting to TruSphere failed. Try again.";
  }
};
