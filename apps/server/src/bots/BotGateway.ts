import { BOT_T3_CHANNEL, type BotAsker, type BotGatewaySettings } from "@t3tools/contracts/bots";
import { BotId, type MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { agentTools } from "../mcp/resolveAgentTools.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { TEAM_RELAY_BOT_CHANNEL, verifyWakeProof } from "../teamRelay/wakeProof.ts";
import * as BotThreads from "./BotThreads.ts";

const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange";
/** A tool call may start only while its turn's token has at least this long left. */
const TOOL_CALL_MARGIN_MS = 30_000;
/** Some gateways only accept a channel of this shape; a channel id that isn't one is left out. */
const CHANNEL_PARAM_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

export const BotGatewayFailure = Schema.Literals([
  "no-asker-email",
  "no-wake-proof",
  "no-client-secret",
  "not-owner",
  "identity-unavailable",
  "owner-mismatch",
  "refused",
  "unreachable",
  "bad-response",
]);
export type BotGatewayFailure = typeof BotGatewayFailure.Type;

/** Carries no request, response body, secret or email: it reaches the thread and the logs. */
export class BotGatewayError extends Schema.TaggedError<BotGatewayError>()("BotGatewayError", {
  botId: BotId,
  gateway: Schema.String,
  reason: BotGatewayFailure,
  status: Schema.optional(Schema.Number),
  code: Schema.optional(Schema.String),
}) {
  override get message(): string {
    switch (this.reason) {
      case "no-asker-email":
        return `This bot acts for whoever asks at ${this.gateway}, but the person who asked has no email it knows. Set the owner email in the bot's gateway settings for turns asked in T3 Code.`;
      case "no-wake-proof":
        return `${this.gateway} needs proof that the person who asked sent this message, and this turn has none it can check. Ask them to send it again.`;
      case "no-client-secret":
        return `This bot has no client secret for ${this.gateway}. Add it in the bot's gateway settings.`;
      case "not-owner":
        return `${this.gateway} acts with the owner's credentials only in the owner's private bot conversation.`;
      case "identity-unavailable":
        return `Could not verify the signed-in TruSphere account for ${this.gateway}.`;
      case "owner-mismatch":
        return `${this.gateway} belongs to a different TruSphere account than the one currently signed in.`;
      case "refused":
        return `${this.gateway} refused to let this bot act for the person who asked (${[this.status, this.code].filter((part) => part !== undefined).join(" ")}).`;
      case "unreachable":
        return `This bot could not reach ${this.gateway}'s token endpoint.`;
      case "bad-response":
        return `${this.gateway}'s token endpoint sent a response this bot could not use.`;
    }
  }
}

export class BotGateway extends Context.Service<
  BotGateway,
  {
    /**
     * Before a bot thread's turn: exchanges the bot's credentials for a token acting for the turn's
     * asker, fresh every turn, and holds the gateway server for the thread until its next turn.
     * Threads without a gateway get undefined, and any server held for them is dropped.
     */
    readonly prepareTurn: (input: {
      readonly threadId: ThreadId;
      /** A turn nobody typed acts for the asker BotThreads recorded for it when it started. */
      readonly messageId: MessageId;
    }) => Effect.Effect<
      ResolvedMcpServer | undefined,
      BotGatewayError | BotThreads.BotThreadsReadError
    >;
    /** The server the thread's current turn holds, for a session prepared during that turn. */
    readonly turnServer: (threadId: ThreadId) => Effect.Effect<ResolvedMcpServer | undefined>;
    /**
     * Whether a call to the thread's gateway server must not start: its turn holds no token, or
     * the token would lapse before the call could finish. Other servers are never expired.
     */
    readonly tokenExpired: (threadId: ThreadId, server: string) => Effect.Effect<boolean>;
    /** Puts the held server into the thread's live MCP session, in place of an earlier turn's. */
    readonly attachToSession: (threadId: ThreadId) => Effect.Effect<void>;
    readonly saveClientSecret: (
      botId: BotId,
      secret: string,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
    readonly removeClientSecret: (
      botId: BotId,
    ) => Effect.Effect<void, ServerSecretStore.SecretStoreError>;
    readonly hasClientSecret: (
      botId: BotId,
    ) => Effect.Effect<boolean, ServerSecretStore.SecretStoreError>;
    /** Ends the tokens the bot's turns hold, after its gateway changes or it is turned off. */
    readonly forget: (botId: BotId) => Effect.Effect<void>;
  }
>()("t3/bots/BotGateway") {}

const TokenResponse = Schema.Struct({
  access_token: Schema.String.check(Schema.isMinLength(1)),
  token_type: Schema.optional(Schema.String),
  expires_in: Schema.Number.check(Schema.isGreaterThan(0)),
});
const decodeTokenResponse = Schema.decodeUnknownEffect(TokenResponse);

/** RFC 6749 errors name a code in `error`; problem details (RFC 9457) in `title` or `code`. */
const refusalCode = (body: unknown): string | undefined => {
  if (typeof body !== "object" || body === null) return undefined;
  const record = body as Record<string, unknown>;
  const raw = [record.error, record.code, record.title].find(
    (value): value is string => typeof value === "string" && value.trim() !== "",
  );
  if (raw === undefined) return undefined;
  const code = raw
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, "_")
    .slice(0, 64);
  return code === "" ? undefined : code;
};

const clientSecretName = (botId: BotId) => `bot-gateway-${botId.replace(/[^A-Za-z0-9_-]/g, "_")}`;
/** This server's one TruSphere gateway client, shared by every bot without a custom gateway. */
export const TRUSPHERE_GATEWAY_SECRET = "trusphere-gateway-client";

const TURN_ID_PATTERN = /^[A-Za-z0-9_.:-]{8,64}$/;
/**
 * The gateway's id for a turn: the asker's signed message when there is one, as TruSphere
 * requires of team bots (one message, one turn); else the message id, hashed when TruSphere's
 * `[A-Za-z0-9_.:-]{8,64}` can't carry it.
 */
const gatewayTurnId = (messageId: MessageId, wakeProof: string | undefined) => {
  const event = wakeProof === undefined ? undefined : verifyWakeProof(wakeProof);
  if (event !== undefined) return event.id;
  return TURN_ID_PATTERN.test(messageId) ? messageId : bytesToHex(sha256(utf8ToBytes(messageId)));
};

const normalizeEmail = (email: string | null | undefined): string | undefined => {
  const trimmed = email?.trim().toLowerCase();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

const isT3Owner = (asker: BotAsker) =>
  asker.channel === BOT_T3_CHANNEL && asker.id === BotThreads.T3_OWNER_ASKER.id;

const isVerifiedOwnerDm = (asker: BotAsker) =>
  asker.channel === TEAM_RELAY_BOT_CHANNEL && asker.verifiedOwnerDm === true;

const isPrivateOwnerChannel = (channel: string | null) =>
  channel === BOT_T3_CHANNEL || channel === BotThreads.BOT_PROACTIVE_CHANNEL;

interface ThreadGatewayContext {
  readonly conversationChannel: string | null;
  readonly relationshipToParent: string | null;
  readonly hasGuestShare: boolean;
  readonly hasTeamRelayShare: boolean;
}

const isHelperThreadContext = (context: ThreadGatewayContext) =>
  context.conversationChannel === "delegate" || context.relationshipToParent === "subagent";

interface HeldToken {
  readonly botId: BotId;
  readonly server: ResolvedMcpServer;
  readonly expiresAtMs: number;
  readonly managed: boolean;
  readonly managedOwner: { readonly personId: string; readonly email: string } | undefined;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const http = yield* HttpClient.HttpClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const botThreads = yield* BotThreads.BotThreads;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const capturedRelay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
  // In memory only: tokens never touch disk.
  const held = new Map<ThreadId, HeldToken>();
  /** The gateway each bot thread's sessions may carry, held token or not. */
  const gatewayNames = new Map<ThreadId, string>();
  /** Every gateway name a thread's session was given, so a renamed gateway's old entry goes too. */
  const attachedNames = new Map<ThreadId, Set<string>>();

  const clearManagedTokens = (ownerOnly: boolean) => {
    for (const [id, token] of held) {
      if (ownerOnly ? token.managedOwner : token.managed) held.delete(id);
    }
  };

  const fetchLiveTruSphereIdentity = Effect.fnUntraced(function* () {
    const relay = Option.orElse(
      yield* Effect.serviceOption(TeamRelay.TeamRelay),
      () => capturedRelay,
    );
    return yield* BotThreads.fetchLiveTruSphereIdentity(relay);
  });

  const validHeld = Effect.fnUntraced(function* (threadId: ThreadId) {
    const token = held.get(threadId);
    if (token === undefined) return undefined;
    if (token.managedOwner !== undefined) {
      const live = yield* fetchLiveTruSphereIdentity();
      // A concurrent turn may have replaced the token while verification was in flight.
      if (held.get(threadId) !== token) return undefined;
      if (
        live.status !== "verified" ||
        live.identity.personId !== token.managedOwner.personId ||
        normalizeEmail(live.identity.email) !== token.managedOwner.email
      ) {
        held.delete(threadId);
        return undefined;
      }
    }
    if (token.expiresAtMs - TOOL_CALL_MARGIN_MS <= (yield* Clock.currentTimeMillis)) {
      held.delete(threadId);
      return undefined;
    }
    return token;
  });

  const audit = Effect.fn("BotGateway.audit")(
    function* (row: {
      readonly botId: BotId;
      readonly gateway: string;
      readonly outcome: string;
      readonly asker: BotAsker;
    }) {
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
        VALUES (${at}, ${row.botId}, ${`${row.asker.channel}:${row.asker.id}`},
          ${row.asker.channel}, 'gateway', ${`gateway:${row.gateway}`}, ${row.outcome}, NULL)
      `;
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("recording a bot gateway exchange failed", { cause }),
        ),
      ),
  );

  const readSecret = (name: string) =>
    secrets
      .get(name)
      .pipe(
        Effect.map(Option.map((bytes) => new TextDecoder().decode(bytes))),
        Effect.map(Option.filter((secret) => secret !== "")),
      );

  const exchange = Effect.fn("BotGateway.exchange")(function* (input: {
    readonly botId: BotId;
    readonly gateway: BotGatewaySettings;
    readonly secretName: string;
    readonly email: string;
    readonly channel: string;
    readonly turnId: string;
    readonly wakeProof: string | undefined;
  }) {
    const fail = (reason: BotGatewayFailure, extra: { status?: number; code?: string } = {}) =>
      new BotGatewayError({ botId: input.botId, gateway: input.gateway.name, reason, ...extra });
    const secret = yield* readSecret(input.secretName).pipe(
      Effect.mapError(() => fail("no-client-secret")),
    );
    if (Option.isNone(secret)) return yield* fail("no-client-secret");
    const channel = input.channel.toLowerCase().replace(/-/g, "_");
    const request = HttpClientRequest.post(input.gateway.tokenUrl).pipe(
      HttpClientRequest.acceptJson,
      // RFC 6749 §2.3.1: both halves are form-encoded before Basic encoding.
      HttpClientRequest.basicAuth(
        Redacted.make(encodeURIComponent(input.gateway.clientId)),
        Redacted.make(encodeURIComponent(secret.value)),
      ),
      HttpClientRequest.bodyUrlParams([
        ...input.gateway.extraParams.map((param) => [param.name, param.value] as const),
        ["grant_type", TOKEN_EXCHANGE_GRANT],
        ["subject_token", input.email],
        ["subject_token_type", input.gateway.subjectTokenType],
        ...(CHANNEL_PARAM_PATTERN.test(channel) ? [["channel", channel] as const] : []),
        ["turn_id", input.turnId],
        ...(input.wakeProof === undefined ? [] : [["wake_proof", input.wakeProof] as const]),
      ]),
    );
    const response = yield* http.execute(request).pipe(Effect.mapError(() => fail("unreachable")));
    const body = yield* response.json.pipe(Effect.orElseSucceed(() => undefined));
    if (response.status < 200 || response.status >= 300) {
      const code = refusalCode(body);
      return yield* fail("refused", {
        status: response.status,
        ...(code === undefined ? {} : { code }),
      });
    }
    const token = yield* decodeTokenResponse(body).pipe(
      Effect.mapError(() => fail("bad-response", { status: response.status })),
    );
    if (token.token_type !== undefined && token.token_type.toLowerCase() !== "bearer") {
      return yield* fail("bad-response", { status: response.status });
    }
    return token;
  });

  const readThreadContext = (threadId: ThreadId) =>
    sql<{
      readonly channel: string | null;
      readonly relationship_to_parent: string | null;
      readonly guest_share_id: string | null;
      readonly team_relay_shared: number;
    }>`
      SELECT
        (SELECT channel FROM bot_conversation WHERE thread_id = ${threadId}) AS channel,
        (SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.lineage.relationshipToParent')
        END FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}) AS relationship_to_parent,
        (SELECT CASE WHEN json_valid(payload_json)
          THEN json_extract(payload_json, '$.guestShare.id')
        END FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}) AS guest_share_id,
        EXISTS (SELECT 1 FROM team_relay_bot_share WHERE thread_id = ${threadId}) AS team_relay_shared
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.map((rows): ThreadGatewayContext => ({
        conversationChannel: rows[0]?.channel ?? null,
        relationshipToParent: rows[0]?.relationship_to_parent ?? null,
        hasGuestShare: rows[0]?.guest_share_id !== null && rows[0]?.guest_share_id !== undefined,
        hasTeamRelayShare: (rows[0]?.team_relay_shared ?? 0) !== 0,
      })),
      Effect.mapError((cause) => new BotThreads.BotThreadsReadError({ threadId, cause })),
    );

  const prepareTurn: BotGateway["Service"]["prepareTurn"] = Effect.fn("BotGateway.prepareTurn")(
    function* ({ threadId, messageId }) {
      held.delete(threadId);
      const policy = yield* botThreads.forThread(threadId);
      const gateway = policy?.gateway;
      if (policy === undefined || gateway === undefined) {
        gatewayNames.delete(threadId);
        return undefined;
      }
      const threadContext = yield* readThreadContext(threadId);
      if (isHelperThreadContext(threadContext)) {
        gatewayNames.delete(threadId);
        return undefined;
      }
      gatewayNames.set(threadId, gateway.name);
      const asker = yield* botThreads.askerForMessage(threadId, messageId);
      // TruSphere's own gateway fails closed by itself: without it the turn still runs, on the
      // bot's local tools only. A rejected client is provisioned again by the next sweep.
      const managed = policy.gatewayManaged === true;
      const secretName = managed ? TRUSPHERE_GATEWAY_SECRET : clientSecretName(policy.botId);
      const failed = (error: BotGatewayError) =>
        audit({
          botId: policy.botId,
          gateway: gateway.name,
          asker,
          outcome: `failed:${error.reason}${error.code === undefined ? "" : `:${error.code}`}`,
        }).pipe(
          Effect.andThen(
            !managed
              ? Effect.fail(error)
              : (error.code?.toUpperCase() === "INVALID_CLIENT"
                  ? Effect.sync(() => clearManagedTokens(false)).pipe(
                      Effect.andThen(secrets.remove(secretName).pipe(Effect.ignore)),
                    )
                  : Effect.void
                ).pipe(Effect.as(undefined)),
          ),
        );
      // A signing channel's turn goes only with its asker's signed message, which the gateway
      // checks against the relay's key binding; a missing or broken one never reaches it.
      const wakeProof = yield* botThreads.wakeProofForMessage(threadId, messageId);
      const validWakeProof = wakeProof !== undefined && verifyWakeProof(wakeProof) !== undefined;
      let email: string | undefined;
      let managedOwner: HeldToken["managedOwner"];
      if (!managed) {
        email = isT3Owner(asker) ? gateway.ownerEmail : asker.email;
        if (email === undefined) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-asker-email",
            }),
          );
        }
        if (asker.channel === TEAM_RELAY_BOT_CHANNEL && !validWakeProof) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-wake-proof",
            }),
          );
        }
      } else if (policy.kind === "team") {
        // Shared team bots never get managed owner credentials; only signed requester-scoped turns exchange.
        if (asker.channel !== TEAM_RELAY_BOT_CHANNEL) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "not-owner",
            }),
          );
        }
        if (asker.email === undefined) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-asker-email",
            }),
          );
        }
        if (!validWakeProof) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-wake-proof",
            }),
          );
        }
        email = asker.email;
      } else {
        const isOwnerLocalTurn =
          isT3Owner(asker) && isPrivateOwnerChannel(threadContext.conversationChannel);
        const isOwnerDmTurn =
          isVerifiedOwnerDm(asker) && threadContext.conversationChannel === TEAM_RELAY_BOT_CHANNEL;
        if (
          threadContext.hasGuestShare ||
          threadContext.hasTeamRelayShare ||
          (!isOwnerLocalTurn && !isOwnerDmTurn)
        ) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "not-owner",
            }),
          );
        }
        if (isOwnerDmTurn && !validWakeProof) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-wake-proof",
            }),
          );
        }
        const provisionedOwnerEmail = normalizeEmail(gateway.ownerEmail);
        const dmEmail = isOwnerDmTurn ? normalizeEmail(asker.email) : undefined;
        if (provisionedOwnerEmail === undefined || (isOwnerDmTurn && dmEmail === undefined)) {
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "no-asker-email",
            }),
          );
        }
        const live = yield* fetchLiveTruSphereIdentity();
        if (live.status !== "verified") {
          if (live.status === "not-signed-in" || live.status === "disconnected") {
            clearManagedTokens(true);
          }
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "identity-unavailable",
            }),
          );
        }
        const liveEmail = normalizeEmail(live.identity.email);
        if (
          liveEmail === undefined ||
          liveEmail !== provisionedOwnerEmail ||
          (isOwnerDmTurn && (live.identity.personId !== asker.id || dmEmail !== liveEmail))
        ) {
          clearManagedTokens(true);
          return yield* failed(
            new BotGatewayError({
              botId: policy.botId,
              gateway: gateway.name,
              reason: "owner-mismatch",
            }),
          );
        }
        email = live.identity.email.trim();
        managedOwner = { personId: live.identity.personId, email: liveEmail };
      }
      // Never reused, not even for the same asker: each turn starts with its token's full life.
      const now = yield* Clock.currentTimeMillis;
      const issued = yield* exchange({
        botId: policy.botId,
        gateway,
        secretName,
        email,
        channel: asker.channel,
        turnId: gatewayTurnId(messageId, wakeProof),
        wakeProof,
      }).pipe(Effect.catch(failed));
      if (issued === undefined) return undefined;
      yield* audit({ botId: policy.botId, gateway: gateway.name, asker, outcome: "exchanged" });
      const server: ResolvedMcpServer = {
        name: gateway.name,
        transport: {
          type: "http",
          url: gateway.mcpUrl,
          headers: [
            { name: "Authorization", value: `Bearer ${issued.access_token}`, sensitive: true },
          ],
        },
      };
      held.set(threadId, {
        botId: policy.botId,
        server,
        expiresAtMs: now + issued.expires_in * 1_000,
        managed,
        managedOwner,
      });
      return server;
    },
  );

  const turnServer: BotGateway["Service"]["turnServer"] = (threadId) =>
    validHeld(threadId).pipe(Effect.map((token) => token?.server));

  const tokenExpired: BotGateway["Service"]["tokenExpired"] = Effect.fn("BotGateway.tokenExpired")(
    function* (threadId, server) {
      if (gatewayNames.get(threadId) !== server && !attachedNames.get(threadId)?.has(server)) {
        return false;
      }
      const token = yield* validHeld(threadId);
      return token === undefined || token.server.name !== server;
    },
  );

  const attachToSession: BotGateway["Service"]["attachToSession"] = Effect.fn(
    "BotGateway.attachToSession",
  )(function* (threadId) {
    const server = (yield* validHeld(threadId))?.server;
    const names = attachedNames.get(threadId);
    const knownGateway = gatewayNames.get(threadId);
    if (server === undefined && names === undefined && knownGateway === undefined) return;
    const session = yield* mcpSessions.read(threadId);
    if (session === undefined) return;
    const drop = new Set(names);
    if (knownGateway !== undefined) drop.add(knownGateway);
    if (server !== undefined) drop.add(server.name);
    const tools = session.tools;
    const existing = tools?.servers ?? [];
    const kept = existing.filter((entry) => !drop.has(entry.name));
    if (server === undefined && kept.length === existing.length) {
      attachedNames.delete(threadId);
      return;
    }
    const servers = [...kept, ...(server === undefined ? [] : [server])].toSorted((left, right) =>
      left.name.localeCompare(right.name),
    );
    if (server === undefined) attachedNames.delete(threadId);
    else attachedNames.set(threadId, new Set([server.name]));
    yield* mcpSessions.set({ ...session, tools: agentTools(servers, tools?.disabledSkills ?? []) });
  });

  const saveClientSecret: BotGateway["Service"]["saveClientSecret"] = (botId, secret) =>
    secrets.set(clientSecretName(botId), new TextEncoder().encode(secret));

  const removeClientSecret: BotGateway["Service"]["removeClientSecret"] = (botId) =>
    secrets.remove(clientSecretName(botId));

  const hasClientSecret: BotGateway["Service"]["hasClientSecret"] = (botId) =>
    readSecret(clientSecretName(botId)).pipe(Effect.map(Option.isSome));

  const forget: BotGateway["Service"]["forget"] = (botId) =>
    Effect.sync(() => {
      for (const [threadId, token] of held) {
        if (token.botId === botId) held.delete(threadId);
      }
    });

  return BotGateway.of({
    prepareTurn,
    turnServer,
    tokenExpired,
    attachToSession,
    saveClientSecret,
    removeClientSecret,
    hasClientSecret,
    forget,
  });
});

export const layer = Layer.effect(BotGateway, make);

/**
 * The one instance the server shares: held servers and cached tokens live in it, so turn start,
 * session preparation and BotService must all get this same layer object.
 */
export const layerLive = layer.pipe(
  Layer.provide(BotThreads.layerWithProjections),
  Layer.provide(FetchHttpClient.layer),
);
