import { peerHttpClient } from "./noiseHttpClient.ts";
export { peerHttpClient } from "./noiseHttpClient.ts";
import { peerHostPin, PeerTrust } from "./noiseTrust.ts";
import {
  AuthMcpClientAccess,
  AuthMcpRegistrationError,
  AuthMcpTokenError,
  EnvironmentHttpApi,
  EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  managedCapabilityDenial,
  MCP_PEER_LINK_SOFTWARE_ID,
  parseInternalSshBridgeUrl,
  parseSshBridgeBaseUrl,
  type PeerLink,
  type PeerLinkCreateInput,
  PeerLinkError,
  type PeerLinkName,
  type PeerLinkSummary,
  SSH_BRIDGE_AUTH_HEADER,
  SSH_BRIDGE_INTERNAL_SCHEME,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import { isLocalLoopbackHost, isTailnetHost } from "@t3tools/shared/hostClassification";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NoiseTrust from "../auth/noiseTrust.ts";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSshEnvironmentManager from "../ssh/ServerSshEnvironmentManager.ts";
import * as PeerNameLookup from "./PeerNameLookup.ts";

const PeerHttpApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.metadata)
  .add(EnvironmentHttpApi.groups.mcpOAuth)
  .annotateMerge(EnvironmentHttpApi.annotations);

/** The redirect registered for a link. Nothing ever listens there: the code comes back in the response. */
const LINK_REDIRECT_URI = "http://127.0.0.1/t3code-peer-link";
const isBridgedUrl = (url: string): boolean =>
  parseSshBridgeBaseUrl(url) !== null || parseInternalSshBridgeUrl(url) !== null;

/**
 * How long a peer's descriptor or MCP handshake may take before a route counts
 * as unreachable. A tailnet, relayed, or SSH-bridged route to a machine that is waking up takes longer.
 */
export const probeTimeout = (origin: string, bridged = false) => {
  if (bridged || isBridgedUrl(origin)) {
    return Duration.seconds(45);
  }
  return isLocalLoopbackHost(new URL(origin).hostname) ? Duration.seconds(3) : Duration.seconds(10);
};
/** How long a listing waits on a link's addresses; a real call still gives a waking peer `probeTimeout`. */
const LIST_PROBE_TIMEOUT = Duration.seconds(5);
/** Bridged SSH links may cold-wake an SSH tunnel on the relay host before answering. */
const LIST_BRIDGED_PROBE_TIMEOUT = Duration.seconds(20);

const listProbeTimeout = (link: PeerLink): Duration.Duration =>
  link.bridged === true ? LIST_BRIDGED_PROBE_TIMEOUT : LIST_PROBE_TIMEOUT;

/** Node's TLS verification code in a failed request's cause chain, if any. */
const certificateErrorCode = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 6 && Predicate.isObject(current); depth++) {
    if (
      Predicate.hasProperty(current, "code") &&
      typeof current.code === "string" &&
      /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|INVALID_(CA|PURPOSE)|PATH_LENGTH_EXCEEDED|HOSTNAME_MISMATCH/.test(
        current.code,
      )
    )
      return current.code;
    current = Predicate.hasProperty(current, "cause") ? current.cause : undefined;
  }
  return undefined;
};

/** A usable link: where to reach the peer and the token to send there. */
export interface ResolvedPeerLink {
  readonly link: PeerLink;
  /** The first address that answered as this peer. */
  readonly url: string;
  readonly token: string;
  /** Optional outer SSH bridge peer token when reaching the peer through an SSH relay host. */
  readonly bridgeToken?: string | undefined;
  /** What the peer said it can do when it answered. */
  readonly capabilities: ExecutionEnvironmentCapabilities;
}

/** Auth headers for calling a resolved peer (inner MCP bearer + optional outer SSH bridge bearer). */
export const peerAuthHeaders = (
  resolved: Pick<ResolvedPeerLink, "token" | "bridgeToken">,
): Record<string, string> => ({
  authorization: `Bearer ${resolved.token}`,
  ...(resolved.bridgeToken !== undefined
    ? { [SSH_BRIDGE_AUTH_HEADER]: `Bearer ${resolved.bridgeToken}` }
    : {}),
});

/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "T3 Code · ";

/** A stored link whose addresses this host may no longer send the link's token to. */
export const NOISE_LINK_POLICY_BLOCKED =
  "Configure this peer's Noise pin or trusted direct HTTPS origin on this host.";
/**
 * Links from this environment to others. Linking signs this environment in to
 * the peer's `/mcp` as an outside agent with a pairing code from the peer, the
 * same MCP OAuth flow an outside agent uses, without a browser. The peer's
 * session token is kept in the server secret store; the table keeps the rest.
 */
export class PeerLinks extends Context.Service<
  PeerLinks,
  {
    /** Why links are off here, when a managed policy switches them off; links stay unlinkable. */
    readonly disabled?: string | undefined;
    readonly link: (input: PeerLinkCreateInput) => Effect.Effect<PeerLink, PeerLinkError>;
    /**
     * Links like `link`, except that a machine whose link has not expired is
     * left as it is, with its pairing code unused.
     */
    readonly linkUnlessLinked: (
      input: PeerLinkCreateInput,
    ) => Effect.Effect<{ readonly link: PeerLink; readonly alreadyLinked: boolean }, PeerLinkError>;
    readonly list: Effect.Effect<ReadonlyArray<PeerLinkSummary>, PeerLinkError>;
    /** The unexpired links' names, from what is stored, without asking any peer. */
    readonly names: Effect.Effect<ReadonlyArray<PeerLinkName>, PeerLinkError>;
    /** The stored link, without asking the peer whether it answers. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<PeerLink>, PeerLinkError>;
    /** Forgets the link here, then asks the peer to end the link's session. */
    readonly unlink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly removed: boolean; readonly endedThere: boolean }, PeerLinkError>;
    /** An address that answers as the linked peer, with its token, ready to call. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<ResolvedPeerLink, PeerLinkError>;
    /** Records the outcome of a call, so listing shows whether the peer answered last time. */
    readonly recordOutcome: (
      environmentId: EnvironmentId,
      outcome: { readonly error: string | null },
    ) => Effect.Effect<void>;
    /** Records a later end the peer gives the link's session: using a link renews it there. */
    readonly recordExpiry: (
      environmentId: EnvironmentId,
      expiresAt: DateTime.Utc,
    ) => Effect.Effect<void>;
  }
>()("t3/peer/PeerLinks") {}

interface PeerLinkRow {
  readonly environment_id: string;
  readonly secret_name: string;
  readonly bridge_secret_name: string | null;
  readonly noise_pin: string | null;
  readonly label: string;
  readonly urls_json: string;
  readonly access: string;
  readonly linked_at: string;
  readonly expires_at: string;
  readonly last_reached_at: string | null;
  readonly last_error: string | null;
  readonly fenced: number;
}

const decodeUrls = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeUrls = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));
const decodeAccess = Schema.decodeUnknownEffect(AuthMcpClientAccess);

/** Fails with a fixed storage error that keeps its cause; the log gets the details. */
const failStorage = (cause: unknown) =>
  Effect.logWarning("Peer link storage failed", cause).pipe(
    Effect.andThen(
      Effect.fail(
        new PeerLinkError({
          reason: "storage",
          message:
            "Linked environments could not be read or saved here. The server log has details.",
          cause,
        }),
      ),
    ),
  );

/**
 * The base URL a peer is reached at, preserving validated `/api/ssh-bridge/:bridgeId` prefixes and
 * internal `ssh-bridge://<bridgeId>` addresses while normalising ordinary URLs to their origin.
 * Plain http is accepted only where the network already encrypts: this machine, or a Tailscale address.
 */
const normalizePeerBaseUrl = Effect.fn("PeerLinks.normalizePeerBaseUrl")(function* (url: string) {
  const internalBridgeId = parseInternalSshBridgeUrl(url);
  if (internalBridgeId !== null) {
    return `${SSH_BRIDGE_INTERNAL_SCHEME}${internalBridgeId}`;
  }
  const parsed = URL.parse(url);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return yield* new PeerLinkError({
      reason: "unreachable",
      // Never the address as given: it may hold a username, password or query.
      message: "That address is not an http or https address.",
    });
  }
  if (
    parsed.protocol === "http:" &&
    !isLocalLoopbackHost(parsed.hostname) &&
    !isTailnetHost(parsed.hostname)
  ) {
    return yield* new PeerLinkError({
      reason: "unreachable",
      message: `${parsed.origin} is plain http, which would send the link's credentials unencrypted. Use its https address, or its Tailscale address.`,
    });
  }
  if (parsed.pathname.startsWith("/api/ssh-bridge")) {
    const bridged = parseSshBridgeBaseUrl(url);
    if (bridged === null) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: "That SSH bridge address is not valid.",
      });
    }
    return bridged.baseUrl;
  }
  return parsed.origin;
});

/** The system error under a failed connection, such as ECONNREFUSED or ENOTFOUND. */
const connectionCode = (cause: unknown) =>
  [cause, Predicate.hasProperty(cause, "cause") ? cause.cause : undefined]
    .map((error) => (Predicate.hasProperty(error, "code") ? error.code : undefined))
    .find(Predicate.isString);

/** Why `origin` did not answer as T3 Code, short enough for a toast. Never echoes a body. */
const probeFailure = (
  origin: string,
  error: HttpClientError.HttpClientError | Schema.SchemaError | Cause.TimeoutError,
  timeout: Duration.Duration,
) => {
  const unreachable = (message: string) => new PeerLinkError({ reason: "unreachable", message });
  const certificate = certificateErrorCode(error);
  if (certificate !== undefined) {
    return unreachable(`${origin} presented a certificate this machine rejected (${certificate}).`);
  }
  if (Cause.isTimeoutError(error)) {
    return unreachable(`${origin} did not answer within ${Duration.toSeconds(timeout)} seconds.`);
  }
  if (HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError") {
    const code = connectionCode(error.reason.cause);
    return unreachable(
      code === undefined ? `${origin} did not answer.` : `${origin} did not answer (${code}).`,
    );
  }
  return new PeerLinkError({
    reason: "not_a_t3_environment",
    message: `${origin} answered, but not as a T3 Code environment this version understands.`,
  });
};

/** Whether a host is this machine's own loopback. Tests serve their peers there, so they narrow it. */
export const LoopbackHost = Context.Reference<(host: string) => boolean>(
  "t3/peer/PeerLinks/LoopbackHost",
  { defaultValue: () => isLocalLoopbackHost },
);

/** Whether a peer holds a linked agent to its limits and keeps its work within its link. */
const linkLimitsHold = (peer: { readonly capabilities: ExecutionEnvironmentCapabilities }) =>
  peer.capabilities.mcpModeLimitHeader === true && peer.capabilities.linkFence === true;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const httpClient = yield* peerHttpClient;
  // Peer host names resolve through their own queue, so names the resolver does not answer cannot
  // hold up other outbound requests.
  const clock = yield* Clock.clockWith(Effect.succeed);
  const peerNameResolver =
    (yield* PeerNameLookup.Resolver) ??
    (yield* Effect.acquireRelease(
      Effect.all({
        executable: HostProcess.ExecutablePath,
        isExecutable: HostProcess.IsExecutable,
        environment: HostProcess.Environment,
      }).pipe(Effect.map(PeerNameLookup.makeWorkerResolver)),
      (resolver) => Effect.sync(resolver.close),
    ));
  const peerNames = PeerNameLookup.make(peerNameResolver, () => clock.currentTimeMillisUnsafe());
  const peerFetch = yield* Effect.acquireRelease(
    Effect.sync(() => PeerNameLookup.makeFetch(peerNames.lookup)),
    (made) => Effect.promise(() => made.close()),
  );
  // Keep redirects manual while resolving peer names through the queue, not the shared pool.
  const lookupHttpClient = HttpClient.transform(httpClient, (response) =>
    response.pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(FetchHttpClient.Fetch, peerFetch.fetch),
    ),
  );
  const pins = yield* PeerTrust;
  for (const peer of pins?.peers ?? []) {
    yield* sql`UPDATE peer_environment_links SET noise_pin = ${peer.pin}
      WHERE environment_id = ${peer.environmentId} AND noise_pin IS NULL`.pipe(Effect.orDie);
  }
  const trusted = yield* NoiseTrust.peerOrigins;
  const strictNoise = yield* NoiseTrust.noiseOnly;
  const sshManager = yield* Effect.serviceOption(
    ServerSshEnvironmentManager.ServerSshEnvironmentManager,
  );
  const allowedUrls = Effect.fn("PeerLinks.allowedUrls")(function* (
    urls: ReadonlyArray<string>,
    id?: string,
    recordedPin?: string | null,
    options?: { readonly stored?: boolean },
  ) {
    const noiseCaller = options?.stored === true ? false : yield* NoiseTrust.NoiseCaller;
    const directUrls = urls.filter((value) => !isBridgedUrl(value));
    const bridgedUrls = urls.filter(isBridgedUrl);

    const directAllowed: Array<string> = [];
    if (directUrls.length > 0) {
      const pinned =
        pins?.peers.find((peer) => peer.environmentId === id) ??
        pins?.peers.find((peer) => directUrls.includes(peer.origin));
      if (recordedPin && pinned?.pin !== recordedPin) {
        // Recorded pin no longer matches configured Noise pin.
      } else if (pinned) {
        if (directUrls.includes(pinned.origin) && (!id || id === pinned.environmentId)) {
          directAllowed.push(pinned.origin);
        }
      } else if (trusted === null && !strictNoise && !noiseCaller) {
        directAllowed.push(...directUrls);
      } else {
        for (const value of directUrls) {
          const url = URL.parse(value);
          if (
            url &&
            !url.username &&
            !url.password &&
            (trusted?.has(url.origin) || pins?.peers.some((peer) => peer.origin === url.origin))
          ) {
            directAllowed.push(url.origin);
          }
        }
      }
    }

    const bridgedAllowed: Array<string> = [];
    for (const value of bridgedUrls) {
      if (parseInternalSshBridgeUrl(value) !== null) {
        if (Option.isSome(sshManager) && !recordedPin) {
          bridgedAllowed.push(value);
        }
        continue;
      }
      const parsedBridge = parseSshBridgeBaseUrl(value);
      if (parsedBridge === null) continue;
      const parsedUrl = URL.parse(value);
      if (parsedUrl === null || parsedUrl.username || parsedUrl.password) continue;
      // Under Noise-only / Noise peer pinning, pinning relay host A transitively authorizes the
      // C -> A encrypted hop while B's environmentId + MCP OAuth are still verified end-to-end.
      const hopPin = pins?.peers.find((peer) => peer.origin === parsedBridge.origin);
      if (recordedPin) {
        if (hopPin?.pin === recordedPin) {
          bridgedAllowed.push(parsedBridge.baseUrl);
        }
        continue;
      }
      if (hopPin !== undefined) {
        bridgedAllowed.push(parsedBridge.baseUrl);
        continue;
      }
      if (
        (trusted === null && !strictNoise && !noiseCaller) ||
        trusted?.has(parsedBridge.origin) === true
      ) {
        bridgedAllowed.push(parsedBridge.baseUrl);
      }
    }

    return [...directAllowed, ...bridgedAllowed];
  });
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const isOwnLoopback = yield* LoopbackHost;
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");

  /** A fresh name for one link's token; the row records it. */
  const newSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-${Hex.encode(bytes)}`),
    Effect.orDie,
  );
  const newBridgeSecretName = random.randomBytes(16).pipe(
    Effect.map((bytes) => `peer-link-bridge-${Hex.encode(bytes)}`),
    Effect.orDie,
  );

  const readBridgeToken = Effect.fn("PeerLinks.readBridgeToken")(function* (
    bridgeSecretName: string | null,
  ) {
    if (bridgeSecretName === null) return undefined;
    const raw = yield* secrets
      .get(bridgeSecretName)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read peer link bridge token", { cause }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );
    return Option.isSome(raw) ? new TextDecoder().decode(raw.value) : undefined;
  });

  const resolveTransportUrl = Effect.fn("PeerLinks.resolveTransportUrl")(function* (url: string) {
    const internalBridgeId = parseInternalSshBridgeUrl(url);
    if (internalBridgeId === null) return url;
    if (Option.isNone(sshManager)) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: "Local SSH host manager is unavailable on this environment.",
      });
    }
    const upstream = yield* sshManager.value
      .ensureBridgeUpstream(internalBridgeId, { requireBridgeEnabled: false })
      .pipe(
        Effect.mapError(
          (error) =>
            new PeerLinkError({
              reason: "unreachable",
              message: error.message,
              cause: error,
            }),
        ),
      );
    return upstream.httpBaseUrl;
  });

  const invalidateOnInternalTransportError = (url: string) => {
    const internalBridgeId = parseInternalSshBridgeUrl(url);
    if (internalBridgeId === null || Option.isNone(sshManager)) {
      return <A, E, R>(effect: Effect.Effect<A, E, R>) => effect;
    }
    const manager = sshManager.value;
    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tapError((error) =>
          HttpClientError.isHttpClientError(error) && error.reason._tag === "TransportError"
            ? manager.invalidateTunnel(internalBridgeId)
            : Effect.void,
        ),
      );
  };

  // Only the base URL `normalizePeerBaseUrl` checked may receive a pairing code or token:
  // a redirect could forward them anywhere, including plain http.
  const clientFor = (baseUrl: string, bridgeToken?: string) => {
    const scopedClient =
      bridgeToken === undefined || parseSshBridgeBaseUrl(baseUrl) === null
        ? lookupHttpClient
        : HttpClient.mapRequest(
            lookupHttpClient,
            HttpClientRequest.setHeader(SSH_BRIDGE_AUTH_HEADER, `Bearer ${bridgeToken}`),
          );
    return HttpApiClient.make(PeerHttpApi, { baseUrl }).pipe(
      Effect.provideService(HttpClient.HttpClient, scopedClient),
    );
  };

  /** The environment answering at `url`, or why nothing there answers as T3 Code. */
  const probe = Effect.fn("PeerLinks.probe")(function* (url: string, bridgeToken?: string) {
    const timeout = probeTimeout(url);
    return yield* resolveTransportUrl(url).pipe(
      Effect.flatMap((effectiveUrl) => clientFor(effectiveUrl, bridgeToken)),
      Effect.flatMap((client) => client.metadata.descriptor()),
      invalidateOnInternalTransportError(url),
      // A brief network drop must not list a live peer as down; the timeout still bounds both tries.
      Effect.retry({
        times: 1,
        schedule: Schedule.spaced("1 second"),
        while: (error) => certificateErrorCode(error) === undefined,
      }),
      Effect.timeout(timeout),
      // No cause: a decode error can carry the response body to the client.
      Effect.mapError((error) =>
        error._tag === "PeerLinkError" ? error : probeFailure(url, error, timeout),
      ),
    );
  });

  /** Whether `url` answers as `environmentId`, counting any failure as no. */
  const answersAs = Effect.fn("PeerLinks.answersAs")(function* (
    url: string,
    environmentId: EnvironmentId,
    bridgeToken?: string,
  ) {
    const found = yield* probe(url, bridgeToken).pipe(Effect.option);
    return Option.filter(found, (peer) => peer.environmentId === environmentId);
  });

  const toLink = Effect.fn("PeerLinks.toLink")(function* (row: PeerLinkRow) {
    const rawUrls = yield* decodeUrls(row.urls_json);
    const bridged = row.bridge_secret_name !== null || rawUrls.some(isBridgedUrl);
    return {
      environmentId: EnvironmentId.make(row.environment_id),
      label: row.label,
      urls: yield* allowedUrls(rawUrls, row.environment_id, row.noise_pin, { stored: true }),
      access: yield* decodeAccess(row.access),
      linkedAt: DateTime.makeUnsafe(row.linked_at),
      // Its token predates link fencing, so the peer would not fence its work:
      // like an expired link, only a new pairing code brings it back.
      expiresAt: DateTime.makeUnsafe(row.fenced === 1 ? row.expires_at : row.linked_at),
      lastReachedAt: row.last_reached_at === null ? null : DateTime.makeUnsafe(row.last_reached_at),
      lastError: row.last_error,
      ...(bridged ? { bridged: true } : {}),
    } satisfies PeerLink;
  }, Effect.catch(failStorage));

  const readRows = sql<PeerLinkRow>`
    SELECT * FROM peer_environment_links ORDER BY label, environment_id
  `.pipe(NodeSqliteClient.readOnly, Effect.catch(failStorage));

  const readRow = (environmentId: EnvironmentId) =>
    sql<PeerLinkRow>`
      SELECT * FROM peer_environment_links WHERE environment_id = ${environmentId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.catch(failStorage),
      Effect.map((rows) => Option.fromNullishOr(rows[0])),
    );

  /** Signs in to the peer's `/mcp` with a pairing code: register, decide, exchange. */
  const signIn = Effect.fn("PeerLinks.signIn")(
    function* (
      baseUrl: string,
      input: PeerLinkCreateInput,
      clientName: string,
      bridgeToken?: string,
    ) {
      const effectiveUrl = yield* resolveTransportUrl(baseUrl);
      const client = yield* clientFor(effectiveUrl, bridgeToken);
      // Only the peer's own refusals are rejections. A dropped connection or
      // an answer this version cannot read is classified below.
      const registered = yield* client.mcpOAuth
        .register({
          payload: {
            client_name: clientName,
            redirect_uris: [LINK_REDIRECT_URI],
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
          },
        })
        .pipe(
          // A plain Schema.Error has no tag to catch by.
          Effect.catchIf(Schema.is(AuthMcpRegistrationError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused to register this environment: ${error.message}`,
              }),
            ),
          ),
        );
      const verifier = Base64Url.encode(yield* random.randomBytes(32));
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)).pipe(Effect.orDie),
      );
      const state = Base64Url.encode(yield* random.randomBytes(16));
      // B validates `resource` against `${proto}://${Host}/mcp` (where A forwards its own Host
      // + X-Forwarded-Proto), so the resource is always `${effectiveOrigin}/mcp`.
      const resource = `${new URL(effectiveUrl).origin}/mcp`;
      const decided = yield* client.mcpOAuth
        .decision({
          headers: {},
          payload: {
            authorization: {
              response_type: "code",
              client_id: registered.client_id,
              redirect_uri: LINK_REDIRECT_URI,
              code_challenge: challenge,
              code_challenge_method: "S256",
              state: Redacted.make(state),
              resource,
            },
            decision: { _tag: "pairing-code", access: input.access, code: input.pairingCode },
          },
        })
        .pipe(
          Effect.catchTags({
            AuthMcpApprovalError: (error) =>
              Effect.fail(
                new PeerLinkError({ reason: "pairing_rejected", message: error.message }),
              ),
          }),
        );
      const redirect = URL.parse(decided.redirectTo);
      if (redirect === null) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${baseUrl} answered the sign-in with an address this version cannot read. Update both environments.`,
        });
      }
      const code = redirect.searchParams.get("code");
      if (code === null || redirect.searchParams.get("state") !== state) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            redirect.searchParams.get("error_description") ??
            "The peer did not approve the link. Check the pairing code and try again.",
        });
      }
      return yield* client.mcpOAuth
        .token({
          payload: {
            grant_type: "authorization_code",
            code: Redacted.make(code),
            redirect_uri: LINK_REDIRECT_URI,
            client_id: registered.client_id,
            code_verifier: Redacted.make(verifier),
            resource,
          },
        })
        .pipe(
          Effect.catchIf(Schema.is(AuthMcpTokenError), (error) =>
            Effect.fail(
              new PeerLinkError({
                reason: "pairing_rejected",
                message: `The peer refused the sign-in: ${error.message}`,
              }),
            ),
          ),
        );
    },
    (effect, origin) =>
      effect.pipe(
        invalidateOnInternalTransportError(origin),
        // Endpoint errors are mapped above; what is left is the transport or an
        // answer this version cannot decode.
        Effect.catchTags({
          SchemaError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "incompatible",
                message: `${origin} answered in a shape this version does not understand. Update both environments.`,
                cause,
              }),
            ),
          HttpClientError: (cause) =>
            Effect.fail(
              new PeerLinkError({
                reason: "unreachable",
                message: `${origin} stopped answering while linking.`,
                cause,
              }),
            ),
        }),
      ),
  );

  /**
   * The addresses that answer as `environmentId`, in the order given, with
   * what the first one answered. Addresses this environment would not send
   * credentials to are skipped; when none answers as it, the failure says why
   * for each.
   */
  const answeringAs = Effect.fn("PeerLinks.answeringAs")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
    name: string,
    bridgeToken?: string,
  ) {
    const checked = yield* Effect.forEach(
      urls,
      (url) =>
        Effect.gen(function* () {
          const normalized = yield* normalizePeerBaseUrl(url);
          // Loopback is this machine, where anything may answer as the one picked.
          // Internal `ssh-bridge://` tunnels reach a remote SSH host and are explicitly allowed.
          if (
            parseInternalSshBridgeUrl(normalized) === null &&
            isOwnLoopback(new URL(normalized).hostname)
          ) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${normalized} is this machine, not ${name}.`,
            });
          }
          const descriptor = yield* probe(normalized, bridgeToken);
          if (descriptor.environmentId !== environmentId) {
            return yield* new PeerLinkError({
              reason: "unreachable",
              message: `${normalized} answered as another environment, ${descriptor.label}.`,
              answeredAs: descriptor.label,
            });
          }
          return { origin: normalized, descriptor };
        }).pipe(Effect.result),
      { concurrency: "unbounded" },
    );
    const matching = checked.flatMap((result) =>
      Result.isSuccess(result) ? [result.success] : [],
    );
    const first = matching[0];
    if (first === undefined) {
      const failures = checked.flatMap((result) =>
        Result.isFailure(result) ? [result.failure] : [],
      );
      const answeredAs = failures.find((failure) => failure.answeredAs !== undefined)?.answeredAs;
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `This environment could not reach ${name}: ${failures.map((failure) => failure.message).join(" ")}`,
        ...(answeredAs === undefined ? {} : { answeredAs }),
      });
    }
    // Each address is kept once, even when two spellings share a base URL.
    const origins = [...new Set(matching.map((found) => found.origin))];
    return { primary: first.origin, peer: first.descriptor, origins };
  });

  /** The peer at `url`, with every address checked for credentials first. */
  const answeringAt = Effect.fn("PeerLinks.answeringAt")(function* (
    urls: ReadonlyArray<string>,
    bridgeToken?: string,
  ) {
    const origins = yield* Effect.forEach(urls, normalizePeerBaseUrl);
    const primary = origins[0]!;
    return { primary, peer: yield* probe(primary, bridgeToken), origins };
  });

  const linkWith = Effect.fn("PeerLinks.link")(function* (
    input: PeerLinkCreateInput,
    keepLinked: boolean,
  ) {
    if (disabled !== undefined) {
      return yield* new PeerLinkError({ reason: "disabled", message: disabled });
    }
    if (input.bridgeToken !== undefined) {
      const parsedPrimaryBridge = parseSshBridgeBaseUrl(input.url);
      if (
        parsedPrimaryBridge === null ||
        input.alternateUrls?.some((alt) => {
          const parsedAlt = parseSshBridgeBaseUrl(alt);
          return parsedAlt === null || parsedAlt.bridgeId !== parsedPrimaryBridge.bridgeId;
        })
      ) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            "A bridge peer token may only be used with matching /api/ssh-bridge/:bridgeId URLs.",
        });
      }
    }
    if (input.expectedNoisePin !== undefined) {
      const parsedInputBridge = parseSshBridgeBaseUrl(input.url);
      const target =
        parsedInputBridge !== null
          ? pins?.peers.find((peer) => peer.origin === parsedInputBridge.origin)
          : pins?.peers.find(
              (peer) =>
                peer.environmentId === input.expectedEnvironmentId && peer.origin === input.url,
            );
      if (
        !target ||
        peerHostPin(target) !== input.expectedNoisePin ||
        input.alternateUrls?.some((url) =>
          parsedInputBridge !== null
            ? parseSshBridgeBaseUrl(url)?.origin !== target.origin
            : url !== target.origin,
        )
      ) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message:
            "The forwarded pairing does not match the Noise host pinned on this environment.",
        });
      }
    }
    const urls = yield* allowedUrls(
      [input.url, ...(input.alternateUrls ?? [])],
      input.expectedEnvironmentId,
    );
    if (urls.length === 0) {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message:
          "Configure the peer’s Noise pin or trusted direct HTTPS origin on this host before pairing.",
      });
    }
    // The user picked a machine: link through the addresses that answer as
    // it, so one that now answers as another never receives the pairing code.
    const { primary, peer, origins } =
      input.expectedEnvironmentId === undefined
        ? yield* answeringAt(urls, input.bridgeToken)
        : yield* answeringAs(
            urls,
            input.expectedEnvironmentId,
            input.expectedLabel ?? input.expectedEnvironmentId,
            input.bridgeToken,
          );
    const parsedPrimaryBridge = parseSshBridgeBaseUrl(primary);
    const pinned =
      parsedPrimaryBridge !== null
        ? pins?.peers.find((target) => target.origin === parsedPrimaryBridge.origin)
        : pins?.peers.find((target) => target.environmentId === peer.environmentId);
    if (parsedPrimaryBridge === null && pinned && primary !== pinned.origin)
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: "Use the pinned Noise address configured for that environment.",
      });
    const row = yield* readRow(peer.environmentId);
    if (Option.isSome(row) && row.value.noise_pin && !pinned)
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: "Restore this peer’s Noise configuration before pairing it again.",
      });
    const stored = Option.isSome(row) ? yield* toLink(row.value) : undefined;
    const current =
      stored !== undefined && DateTime.isGreaterThan(stored.expiresAt, yield* DateTime.now)
        ? stored
        : undefined;
    if (keepLinked && current !== undefined && current.urls.includes(primary))
      return { link: current, alreadyLinked: true };
    // Anything can answer as a linked machine, so an address alone renews its
    // link only where the link already reaches it, and never moves it.
    if (
      input.expectedEnvironmentId === undefined &&
      current !== undefined &&
      !current.urls.includes(primary)
    ) {
      return yield* new PeerLinkError({
        reason: "pairing_rejected",
        message: `${primary} answers as ${current.label}, which is already linked at another address. If ${current.label} moved, forget that link first.`,
      });
    }
    const self = yield* environment.getDescriptor;
    if (peer.environmentId === self.environmentId) {
      return yield* new PeerLinkError({
        reason: "self",
        message: "That address is this environment.",
      });
    }
    if (!linkLimitsHold(peer)) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${peer.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
      });
    }
    const issued = yield* signIn(
      primary,
      input,
      `${LINK_CLIENT_NAME_PREFIX}${self.label}`,
      input.bridgeToken,
    );
    const now = yield* DateTime.now;
    const bridged = input.bridgeToken !== undefined || origins.some(isBridgedUrl);
    const linked: PeerLink = {
      environmentId: peer.environmentId,
      label: peer.label,
      urls: origins,
      access: input.access,
      linkedAt: now,
      expiresAt: DateTime.add(now, { seconds: issued.expires_in }),
      lastReachedAt: now,
      lastError: null,
      ...(bridged ? { bridged: true } : {}),
    };
    // The token goes under a name of its own before the row points at it,
    // so the row and its token are replaced together.
    const secretName = yield* newSecretName;
    yield* secrets
      .set(secretName, new TextEncoder().encode(issued.access_token))
      .pipe(Effect.catch(failStorage));
    let bridgeSecretName: string | null = null;
    if (input.bridgeToken !== undefined) {
      const nextBridgeSecretName = yield* newBridgeSecretName;
      yield* secrets.set(nextBridgeSecretName, new TextEncoder().encode(input.bridgeToken)).pipe(
        Effect.catch(failStorage),
        Effect.onError(() => secrets.remove(secretName).pipe(Effect.ignore)),
      );
      bridgeSecretName = nextBridgeSecretName;
    }
    // A token no row names could never be removed.
    const previous = yield* Effect.gen(function* () {
      const urlsJson = yield* encodeUrls(origins).pipe(Effect.catch(failStorage));
      const previous = yield* readRow(peer.environmentId);
      yield* sql`
        INSERT INTO peer_environment_links (
          environment_id, secret_name, bridge_secret_name, label, urls_json, access, linked_at, expires_at,
          last_reached_at, last_error, fenced, noise_pin
        ) VALUES (
          ${linked.environmentId}, ${secretName}, ${bridgeSecretName}, ${linked.label}, ${urlsJson}, ${linked.access},
          ${DateTime.formatIso(linked.linkedAt)}, ${DateTime.formatIso(linked.expiresAt)},
          ${DateTime.formatIso(now)}, NULL, 1, ${pinned?.pin ?? null}
        )
        ON CONFLICT (environment_id) DO UPDATE SET
          secret_name = excluded.secret_name,
          bridge_secret_name = excluded.bridge_secret_name,
          fenced = excluded.fenced,
          noise_pin = excluded.noise_pin,
          label = excluded.label,
          urls_json = excluded.urls_json,
          access = excluded.access,
          linked_at = excluded.linked_at,
          expires_at = excluded.expires_at,
          last_reached_at = excluded.last_reached_at,
          last_error = NULL
      `.pipe(Effect.catch(failStorage));
      return previous;
    }).pipe(
      Effect.onError(() =>
        Effect.all(
          [
            secrets.remove(secretName).pipe(Effect.ignore),
            bridgeSecretName === null
              ? Effect.void
              : secrets.remove(bridgeSecretName).pipe(Effect.ignore),
          ],
          { discard: true },
        ),
      ),
    );
    // Linking again replaces the old token. A racing link may leave its own
    // behind; it is unused either way.
    if (Option.isSome(previous) && previous.value.secret_name !== secretName) {
      yield* secrets.remove(previous.value.secret_name).pipe(Effect.ignore);
    }
    if (
      Option.isSome(previous) &&
      previous.value.bridge_secret_name !== null &&
      previous.value.bridge_secret_name !== bridgeSecretName
    ) {
      yield* secrets.remove(previous.value.bridge_secret_name).pipe(Effect.ignore);
    }
    return { link: linked, alreadyLinked: false };
  });

  const link: PeerLinks["Service"]["link"] = (input) =>
    linkWith(input, false).pipe(Effect.map((result) => result.link));
  const linkUnlessLinked: PeerLinks["Service"]["linkUnlessLinked"] = (input) =>
    linkWith(input, true);

  /** A peer's label follows its machine name, so the link takes the one its own address answers with. */
  const withLabel = (link: PeerLink, label: string) =>
    label === link.label
      ? Effect.succeed(link)
      : sql`
          UPDATE peer_environment_links SET label = ${label}
          WHERE environment_id = ${link.environmentId}
        `.pipe(Effect.ignoreCause({ log: true }), Effect.as({ ...link, label }));

  const statusOf = Effect.fn("PeerLinks.statusOf")(function* (
    link: PeerLink,
    bridgeSecretName: string | null,
    now: DateTime.Utc,
  ): Effect.fn.Return<PeerLinkSummary> {
    if (DateTime.isLessThanOrEqualTo(link.expiresAt, now)) return { ...link, status: "expired" };
    // A race over no addresses never settles.
    if (link.urls.length === 0) return { ...link, status: "unreachable" };
    const bridgeToken = yield* readBridgeToken(bridgeSecretName);
    const answered = yield* Effect.raceAll(
      link.urls.map((url) =>
        answersAs(url, link.environmentId, bridgeToken).pipe(Effect.flatMap(Effect.fromOption)),
      ),
    ).pipe(Effect.timeoutOption(listProbeTimeout(link)), Effect.orElseSucceed(Option.none));
    if (Option.isNone(answered)) return { ...link, status: "unreachable" };
    return { ...(yield* withLabel(link, answered.value.label)), status: "reachable" };
  });

  const list: PeerLinks["Service"]["list"] = Effect.gen(function* () {
    const rows = yield* readRows;
    const items = yield* Effect.forEach(rows, (row) =>
      toLink(row).pipe(Effect.map((link) => ({ row, link }))),
    );
    const now = yield* DateTime.now;
    if (disabled !== undefined) {
      return items.map(({ link }) => ({
        ...link,
        status: DateTime.isLessThanOrEqualTo(link.expiresAt, now) ? "expired" : "unreachable",
        lastError: disabled,
      }));
    }
    return yield* Effect.forEach(
      items,
      ({ row, link }) => statusOf(link, row.bridge_secret_name, now),
      { concurrency: "unbounded" },
    );
  });

  const names: PeerLinks["Service"]["names"] = Effect.gen(function* () {
    const links = yield* Effect.forEach(yield* readRows, toLink);
    const now = yield* DateTime.now;
    return links.flatMap((link) =>
      DateTime.isGreaterThan(link.expiresAt, now)
        ? [{ environmentId: link.environmentId, label: link.label }]
        : [],
    );
  });

  const get: PeerLinks["Service"]["get"] = (environmentId) =>
    readRow(environmentId).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.succeedNone,
          onSome: (row) => Effect.asSome(toLink(row)),
        }),
      ),
    );

  /** Best effort: a peer that is gone or too old to revoke lets its session expire instead. */
  const revokeAtPeer = Effect.fn("PeerLinks.revokeAtPeer")(
    function* (
      environmentId: EnvironmentId,
      urlsJson: string,
      recordedPin: string | null,
      token: string,
      bridgeToken?: string,
    ) {
      const urls = yield* allowedUrls(yield* decodeUrls(urlsJson), environmentId, recordedPin, {
        stored: true,
      });
      // A race over no addresses never settles.
      if (urls.length === 0) return false;
      yield* Effect.raceAll(
        urls.map((url) =>
          // An address can change hands after linking; only the linked peer may see the token.
          answersAs(url, environmentId, bridgeToken).pipe(
            Effect.flatMap(Effect.fromOption),
            Effect.andThen(resolveTransportUrl(url)),
            Effect.flatMap((effectiveUrl) => clientFor(effectiveUrl, bridgeToken)),
            Effect.flatMap((client) =>
              client.mcpOAuth
                .revoke({ payload: { token: Redacted.make(token) } })
                .pipe(invalidateOnInternalTransportError(url), Effect.timeout(probeTimeout(url))),
            ),
          ),
        ),
      );
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logDebug("The unlinked peer did not revoke the link's session", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const unlink: PeerLinks["Service"]["unlink"] = Effect.fn("PeerLinks.unlink")(
    function* (environmentId) {
      const deleted = yield* sql<{
        secret_name: string;
        bridge_secret_name: string | null;
        urls_json: string;
        noise_pin: string | null;
      }>`
        DELETE FROM peer_environment_links WHERE environment_id = ${environmentId}
        RETURNING secret_name, bridge_secret_name, urls_json, noise_pin
      `.pipe(Effect.catch(failStorage));
      let endedThere = false;
      for (const row of deleted) {
        // Unreadable only skips the revocation; the secret is still removed below.
        const token = yield* secrets
          .get(row.secret_name)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not read the unlinked peer's token", { cause }).pipe(
                Effect.as(Option.none()),
              ),
            ),
          );
        const bridgeToken = yield* readBridgeToken(row.bridge_secret_name);
        yield* secrets.remove(row.secret_name).pipe(Effect.catch(failStorage));
        if (row.bridge_secret_name !== null) {
          yield* secrets.remove(row.bridge_secret_name).pipe(Effect.catch(failStorage));
        }
        if (Option.isSome(token)) {
          endedThere = yield* revokeAtPeer(
            environmentId,
            row.urls_json,
            row.noise_pin,
            new TextDecoder().decode(token.value),
            bridgeToken,
          );
        }
      }
      return { removed: deleted.length > 0, endedThere };
    },
  );

  const resolve: PeerLinks["Service"]["resolve"] = Effect.fn("PeerLinks.resolve")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const notLinked = new PeerLinkError({
        reason: "unknown_link",
        message: `This environment is not linked to ${environmentId}. t3_environment_links lists the linked ones.`,
      });
      let row = yield* readRow(environmentId);
      if (Option.isNone(row)) return yield* notLinked;
      let link = yield* toLink(row.value);
      let stored: Option.Option<Uint8Array> = Option.none();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (DateTime.isLessThanOrEqualTo(link.expiresAt, yield* DateTime.now)) {
          return yield* new PeerLinkError({
            reason: "expired",
            message: `The link to ${link.label} expired. Link it again with a new pairing code from ${link.label}.`,
          });
        }
        stored = yield* secrets.get(row.value.secret_name).pipe(Effect.catch(failStorage));
        if (Option.isSome(stored)) break;
        const latest = yield* readRow(environmentId);
        // An unlink between the two reads removes the row before its secret.
        if (Option.isNone(latest)) return yield* notLinked;
        // A concurrent link renewal rotates the secret_name and removes the previous secret.
        if (latest.value.secret_name !== row.value.secret_name) {
          row = latest;
          link = yield* toLink(row.value);
          continue;
        }
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      if (Option.isNone(stored)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: `The link to ${link.label} lost its credential. Link it again.`,
        });
      }
      const bridgeToken = yield* readBridgeToken(row.value.bridge_secret_name);
      // The token goes only to an address that still answers as this peer,
      // so one that now answers as another machine never receives it. The
      // addresses race, so a silent one never delays one that answers.
      const answered =
        link.urls.length === 0
          ? Option.none()
          : yield* Effect.raceAll(
              link.urls.map((url) =>
                answersAs(url, environmentId, bridgeToken).pipe(
                  Effect.flatMap(Effect.fromOption),
                  Effect.map((peer) => ({ url, peer })),
                ),
              ),
            ).pipe(Effect.option);
      if (Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message:
            link.urls.length === 0
              ? NOISE_LINK_POLICY_BLOCKED
              : `${link.label} did not answer at ${link.urls.join(", ")}.`,
        });
      }
      const { url, peer } = answered.value;
      // A link made before the peer had to fence linked work, or a peer moved
      // back to such a version, would carry work past those limits.
      if (!linkLimitsHold(peer)) {
        return yield* new PeerLinkError({
          reason: "incompatible",
          message: `${link.label} runs a T3 Code version that cannot keep a linked agent's limits. Update it, then link again.`,
        });
      }
      const effectiveUrl = yield* resolveTransportUrl(url);
      const effectiveBridgeToken =
        bridgeToken !== undefined && parseSshBridgeBaseUrl(url) !== null ? bridgeToken : undefined;
      return {
        link: yield* withLabel(link, peer.label),
        url: effectiveUrl,
        token: new TextDecoder().decode(stored.value),
        ...(effectiveBridgeToken !== undefined ? { bridgeToken: effectiveBridgeToken } : {}),
        capabilities: peer.capabilities,
      };
    },
  );

  const recordOutcome: PeerLinks["Service"]["recordOutcome"] = (environmentId, outcome) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        outcome.error === null
          ? sql`
              UPDATE peer_environment_links
              SET last_reached_at = ${DateTime.formatIso(now)}, last_error = NULL
              WHERE environment_id = ${environmentId}
            `
          : sql`
              UPDATE peer_environment_links SET last_error = ${outcome.error}
              WHERE environment_id = ${environmentId}
            `,
      ),
      Effect.asVoid,
      Effect.ignoreCause({ log: true }),
    );

  const recordExpiry: PeerLinks["Service"]["recordExpiry"] = (environmentId, expiresAt) =>
    sql`
      UPDATE peer_environment_links SET expires_at = ${DateTime.formatIso(expiresAt)}
      WHERE environment_id = ${environmentId} AND expires_at < ${DateTime.formatIso(expiresAt)}
    `.pipe(Effect.asVoid, Effect.ignoreCause({ log: true }));

  return PeerLinks.of({
    disabled,
    link,
    linkUnlessLinked,
    list,
    names,
    get,
    unlink,
    resolve,
    recordOutcome,
    recordExpiry,
  });
});

export const layer = Layer.effect(PeerLinks, make);
