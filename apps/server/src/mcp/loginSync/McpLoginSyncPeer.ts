// Moves sealed MCP login grants to and from linked environments. Nothing here can open one, and
// a grant is sent only once both this side's link and the peer's link back are known to work.
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpForbiddenError,
  EnvironmentHttpUnauthorizedError,
} from "@t3tools/contracts/environmentConnectHttp";
import {
  EnvironmentHttpApi,
  type PeerLoginSyncKeyAnswer,
  type PeerLoginSyncKeyClaim,
} from "@t3tools/contracts/environmentHttp";
import { managedCapabilityDenial } from "@t3tools/contracts/managedPolicy";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as ServerSettings from "../../serverSettings.ts";
import type { McpBackupGrant } from "./McpAccountBackup.ts";
import type { McpLoginSyncGrant } from "./McpLoginSyncStore.ts";

const PeerLoginSyncApi = HttpApi.make(EnvironmentHttpApi.identifier)
  .add(EnvironmentHttpApi.groups.peerLoginSync)
  .annotateMerge(EnvironmentHttpApi.annotations);

export class McpLoginSyncPeerError extends Schema.TaggedError<McpLoginSyncPeerError>()(
  "McpLoginSyncPeerError",
  {
    operation: Schema.Literals(["push", "pull", "wrap-key", "sync-key", "access"]),
    environmentId: EnvironmentId,
    reason: Schema.Literals(["unreachable", "refused", "failed"]),
  },
) {
  override get message(): string {
    return `The MCP login sync request '${this.operation}' to ${this.environmentId} failed (${this.reason}).`;
  }
}

const isForbidden = Schema.is(EnvironmentHttpForbiddenError);
const isUnauthorized = Schema.is(EnvironmentHttpUnauthorizedError);
const isRefusal = (error: unknown) => isForbidden(error) || isUnauthorized(error);

/** Whether the stored link to `environmentId` is full access and unexpired. */
const holdsFullAccessLink = Effect.fnUntraced(function* (
  links: PeerLinks.PeerLinks["Service"],
  environmentId: EnvironmentId,
) {
  const link = yield* links.get(environmentId);
  const now = yield* DateTime.now;
  return (
    Option.isSome(link) &&
    link.value.access === "full-access" &&
    DateTime.isGreaterThan(link.value.expiresAt, now)
  );
});

/**
 * Whether a managed policy switches login sync off here: no links, no MCP gateway, or a ceiling
 * that holds every link below full access.
 */
export const loginSyncOff = (
  links: PeerLinks.PeerLinks["Service"],
  settings: ServerSettings.ServerSettingsService["Service"],
) => {
  const ceiling = settings.managedPolicy?.limits?.maxRuntimeMode;
  return (
    links.disabled !== undefined ||
    managedCapabilityDenial(settings.managedPolicy, "mcpGateway") !== undefined ||
    (ceiling !== undefined && ceiling !== "full-access")
  );
};

export class McpLoginSyncPeer extends Context.Service<
  McpLoginSyncPeer,
  {
    /**
     * `ignored`: the peer keeps its own login. `skipped`: the link there, or the peer's link back,
     * may not carry logins; no grant was sent.
     */
    readonly push: (
      environmentId: EnvironmentId,
      grant: McpBackupGrant,
      /** Asked right before the grant is sent, once the peer has answered; `skipped` if false. */
      allowed?: Effect.Effect<boolean>,
    ) => Effect.Effect<"stored" | "stale" | "ignored" | "skipped", McpLoginSyncPeerError>;
    /** None when the peer holds none, or the link may not carry logins. */
    readonly pull: (
      environmentId: EnvironmentId,
      serverKey: string,
    ) => Effect.Effect<Option.Option<McpLoginSyncGrant>, McpLoginSyncPeerError>;
    /** The peer's wrap public key, to pin; none when the link may not carry logins. */
    readonly wrapKey: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<Uint8Array>, McpLoginSyncPeerError>;
    /**
     * Tells the peer which sync key is held here, and learns which logins it holds. Its answer
     * carries its own key when that is the one to keep.
     */
    readonly exchangeKey: (
      environmentId: EnvironmentId,
      claim: PeerLoginSyncKeyClaim | undefined,
    ) => Effect.Effect<Option.Option<typeof PeerLoginSyncKeyAnswer.Type>, McpLoginSyncPeerError>;
    /**
     * Whether this environment's link to `environmentId` works now with full access, asked of the
     * peer: a stored link outlives a session revoked there. Fails when the peer refuses it.
     */
    readonly confirmLink: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, McpLoginSyncPeerError>;
  }
>()("t3/mcp/loginSync/McpLoginSyncPeer") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const settings = yield* ServerSettings.ServerSettingsService;
  const httpClient = yield* HttpClient.HttpClient;

  const makeClient = (baseUrl: string) =>
    HttpApiClient.make(PeerLoginSyncApi, { baseUrl }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );

  /** Calls the peer over its link, or none when nothing may be transferred. */
  const call = Effect.fnUntraced(function* <A, E>(
    operation: McpLoginSyncPeerError["operation"],
    environmentId: EnvironmentId,
    run: (
      client: Effect.Success<ReturnType<typeof makeClient>>,
      headers: { readonly authorization: string; readonly "x-t3-environment-id": EnvironmentId },
    ) => Effect.Effect<A, E>,
  ) {
    const failed = (reason: McpLoginSyncPeerError["reason"]) =>
      new McpLoginSyncPeerError({ operation, environmentId, reason });
    if (loginSyncOff(links, settings)) return Option.none<A>();
    const allowed = yield* holdsFullAccessLink(links, environmentId).pipe(
      Effect.mapError(() => failed("failed")),
    );
    if (!allowed) return Option.none<A>();
    const peer = yield* links
      .resolve(environmentId)
      .pipe(Effect.mapError(() => failed("unreachable")));
    // Linked again with less while the peer was being reached.
    if (peer.link.access !== "full-access") return Option.none<A>();
    const client = yield* makeClient(peer.url);
    return yield* run(client, {
      authorization: `Bearer ${peer.token}`,
      "x-t3-environment-id": yield* environment.getEnvironmentId,
    }).pipe(
      // A redirect must not carry the bearer or the grant somewhere else.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout(PeerLinks.probeTimeout(peer.url)),
      Effect.asSome,
      // No cause is kept: a request or response error can carry the grant.
      Effect.mapError((error) => {
        if (Cause.isTimeoutError(error)) return failed("unreachable");
        if (HttpClientError.isHttpClientError(error)) {
          return failed(error.reason._tag === "TransportError" ? "unreachable" : "failed");
        }
        return failed(isRefusal(error) ? "refused" : "failed");
      }),
    );
  });

  return McpLoginSyncPeer.of({
    push: Effect.fn("McpLoginSyncPeer.push")(function* (
      environmentId,
      grant,
      allowed = Effect.succeed(true),
    ) {
      const payload = {
        serverKey: grant.serverKey,
        version: grant.version,
        ciphertext: Base64.encode(grant.sealed),
      };
      const answer = yield* call("push", environmentId, (client, headers) =>
        // A refused grant has still been received, so the peer is first asked with a request
        // that carries no secret and passes the same checks.
        client.peerLoginSync.wrapKey({ headers }).pipe(
          Effect.matchEffect({
            onFailure: (error) =>
              isRefusal(error)
                ? Effect.succeed({ result: "skipped" as const })
                : Effect.fail(error),
            onSuccess: Effect.fnUntraced(function* () {
              if (!(yield* allowed)) return { result: "skipped" as const };
              return grant.revoked
                ? yield* client.peerLoginSync.revokeGrant({ headers, payload })
                : yield* client.peerLoginSync.putGrant({ headers, payload });
            }),
          }),
        ),
      );
      return Option.match(answer, { onNone: () => "skipped" as const, onSome: (a) => a.result });
    }),

    pull: Effect.fn("McpLoginSyncPeer.pull")(function* (environmentId, serverKey) {
      const answer = yield* call("pull", environmentId, (client, headers) =>
        client.peerLoginSync.getGrant({ headers, query: { serverKey } }),
      );
      if (Option.isNone(answer) || answer.value.grant === null) return Option.none();
      const { ciphertext, ...grant } = answer.value.grant;
      if (grant.serverKey !== serverKey) {
        return yield* new McpLoginSyncPeerError({
          operation: "pull",
          environmentId,
          reason: "failed",
        });
      }
      return Option.some({ ...grant, sealed: Result.getOrThrow(Base64.decode(ciphertext)) });
    }),

    wrapKey: Effect.fn("McpLoginSyncPeer.wrapKey")(function* (environmentId) {
      const answer = yield* call("wrap-key", environmentId, (client, headers) =>
        client.peerLoginSync.wrapKey({ headers }),
      );
      return Option.map(answer, ({ publicKey }) => Result.getOrThrow(Base64.decode(publicKey)));
    }),

    exchangeKey: Effect.fn("McpLoginSyncPeer.exchangeKey")((environmentId, claim) =>
      call("sync-key", environmentId, (client, headers) =>
        client.peerLoginSync.syncKey({ headers, payload: { claim: claim ?? null } }),
      ),
    ),

    confirmLink: Effect.fn("McpLoginSyncPeer.confirmLink")(function* (environmentId) {
      const answer = yield* call("access", environmentId, (client, headers) =>
        client.peerLoginSync.access({ headers }),
      );
      return Option.isSome(answer);
    }),
  });
});

export const layer = Layer.effect(McpLoginSyncPeer, make);
