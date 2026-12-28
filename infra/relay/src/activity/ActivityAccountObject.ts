import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import {
  RELAY_PRESENCE_PING,
  RELAY_PRESENCE_PONG,
  type RelayAgentActivityAggregateState,
  type RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ApnsClient from "../agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "../agentActivity/ApnsProviderTokens.ts";
import * as FcmAssertionSigner from "../agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../agentActivity/FcmClient.ts";
import * as RelayConfiguration from "../Config.ts";
import { verifyPublish } from "../environments/EnvironmentPublishSignatures.ts";
import * as WebCrypto from "../WebCrypto.ts";
import type { AccountCopy, DeviceCopy, Watermark } from "./accountCopy.ts";
import type { PresenceSocket } from "./accountPresence.ts";
import * as ActivityAccount from "./activityAccount.ts";
import {
  decodePresenceVisitor,
  PRESENCE_VISITOR_HEADER,
  PresenceVisitorSchema,
} from "./presenceVisitor.ts";
import { makePublishBudget } from "./publishBudget.ts";
import * as PermissionWatermarkObject from "./PermissionWatermarkObject.ts";
import { makePushTransport } from "./pushTransport.ts";
import * as PushTokenOwnerObject from "./PushTokenOwnerObject.ts";
import type { PublishComparison, PublishObservation } from "./shadowPublish.ts";

// Survives hibernation with the socket.
const SocketAttachment = Schema.Struct({
  visitor: PresenceVisitorSchema,
  openedAt: Schema.Number,
});
const decodeAttachment = Schema.decodeUnknownOption(SocketAttachment);
/** Sockets without an attachment are still being set up. */
const presenceSockets = (
  sockets: ReadonlyArray<Cloudflare.WebSocket>,
): ReadonlyArray<PresenceSocket> =>
  sockets.flatMap((socket) =>
    Option.toArray(decodeAttachment(socket.deserializeAttachment())).map((attachment) => ({
      ...attachment,
      // A socket that is closing throws, and it has nobody left to tell.
      send: (message) => socket.send(message).pipe(Effect.ignoreCause),
      close: (code, reason) => socket.close(code, reason).pipe(Effect.ignoreCause),
    })),
  );

// Shared by the objects in this isolate, so each one doesn't have to ask on every publish.
const WATERMARK_REUSE_MS = 10_000;
let sharedWatermark: { readonly watermark: Watermark | null; readonly readAt: number } | undefined;

type Call<A> = Effect.Effect<A, never, Alchemy.RuntimeContext>;

/** One Clerk account's agent activity. */
export class ActivityAccountObject extends Cloudflare.DurableObject<
  ActivityAccountObject,
  {
    readonly applyCopy: (userId: string, copy: AccountCopy) => Call<ActivityAccount.AppliedCopy>;
    readonly observePublish: (observation: PublishObservation) => Call<PublishComparison>;
    readonly publish: (
      publish: ActivityAccount.AccountPublish,
    ) => Call<ActivityAccount.PublishAnswer>;
    readonly registerDevice: (input: {
      readonly registration: RelayDeviceRegistrationRequest;
      readonly registeredAt: number;
    }) => Call<ActivityAccount.RegistrationAnswer>;
    readonly registerLiveActivity: (input: {
      readonly deviceId: string;
      readonly activityPushToken: string;
      readonly registeredAt: number;
    }) => Call<ActivityAccount.RegistrationAnswer | "device_not_registered">;
    readonly unregisterDevice: (input: {
      readonly deviceId: string;
      readonly removedAt: number;
    }) => Call<void>;
    readonly hostRequestsChanged: () => Call<void>;
    readonly read: () => Call<{
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly devices: ReadonlyArray<DeviceCopy>;
    } | null>;
  }
>()("ActivityAccountObject") {}

const layerPushClients = (credentials: RelayConfiguration.PushCredentials) =>
  Layer.mergeAll(
    ApnsClient.layer.pipe(Layer.provide(ApnsProviderTokens.layer)),
    FcmClient.layerWith(credentials.fcmServiceAccount).pipe(
      Layer.provide(FcmAssertionSigner.layer),
      Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
    ),
    Digest.layerWebCrypto,
  ).pipe(Layer.provide(FetchHttpClient.layer));

const layerSignature = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto));

export const layer = ActivityAccountObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const owners = yield* PushTokenOwnerObject.PushTokenOwnerObject;
    const watermarks = yield* PermissionWatermarkObject.PermissionWatermarkObject;
    const pushCredentials = yield* RelayConfiguration.pushCredentialsConfig.pipe(Effect.orDie);
    // Also makes a change of this setting replace this Worker, which drops every open socket.
    const presence = yield* RelayConfiguration.presenceConfig.pipe(Effect.orDie);
    // Only the per-object inner Effect may access storage.
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(ActivityAccount.migrate);
      // The relay addresses every account object by its Clerk user id.
      const userId = state.raw.id.name ?? state.raw.id.toString();

      // Shared by every publish, because it caches the hosts' imported keys.
      const signature = yield* Signature.Signature.pipe(Effect.provide(layerSignature));

      const keepalive = new WebSocketRequestResponsePair(RELAY_PRESENCE_PING, RELAY_PRESENCE_PONG);
      yield* state.setWebSocketAutoResponse(keepalive);

      const account = ActivityAccount.makeActivityAccount<Alchemy.RuntimeContext>({
        userId,
        sockets: state
          .getWebSockets()
          .pipe(
            Effect.map((sockets) =>
              presenceSockets(sockets.filter((socket) => socket.ws.readyState === WebSocket.OPEN)),
            ),
          ),
        takesPublishes: presence.takesPublishes,
        publishBudget: makePublishBudget(),
        verifyPublish: (input) =>
          verifyPublish(input).pipe(Effect.provideService(Signature.Signature, signature)),
        run,
        getAlarm: state.storage.getAlarm(),
        setAlarm: (at) => (at === null ? state.storage.deleteAlarm() : state.storage.setAlarm(at)),
        readWatermark: Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          if (sharedWatermark === undefined || now - sharedWatermark.readAt > WATERMARK_REUSE_MS) {
            const watermark = yield* watermarks
              .getByName(PermissionWatermarkObject.WATERMARK_OBJECT_NAME)
              .read();
            sharedWatermark = { watermark, readAt: now };
          }
          return sharedWatermark.watermark;
        }),
        tokenOwner: (digest) => owners.getByName(digest),
        transport: yield* makePushTransport({ userId, apns: pushCredentials.apns }).pipe(
          Effect.provide(layerPushClients(pushCredentials)),
        ),
      });
      return {
        ...account,
        applyCopy: (_userId: string, copy: AccountCopy) => account.applyCopy(copy),
        hostRequestsChanged: account.presence.hostRequestsChanged,
        /** Only opens presence sockets, for the visitor the relay names. */
        fetch: Effect.gen(function* () {
          if (!presence.isEnabled) return HttpServerResponse.empty({ status: 404 });
          const request = yield* HttpServerRequest.HttpServerRequest;
          const visitor = decodePresenceVisitor(request.headers[PRESENCE_VISITOR_HEADER]);
          if (Option.isNone(visitor)) return HttpServerResponse.empty({ status: 400 });
          // Browsers drop a socket whose answer doesn't name the subprotocol they offered.
          const protocol = request.headers["sec-websocket-protocol"];
          // @ts-expect-error -- WebSocketPair is a workerd global
          const [client, server] = new WebSocketPair();
          const socket = Cloudflare.fromWebSocket(server);
          yield* state.acceptWebSocket(socket);
          const openedAt = yield* Clock.currentTimeMillis;
          socket.serializeAttachment({ visitor: visitor.value, openedAt });
          for (const opened of presenceSockets([socket])) yield* account.presence.opened(opened);
          const upgraded = new Response(null, {
            status: 101,
            webSocket: client,
            ...(protocol === undefined ? {} : { headers: { "sec-websocket-protocol": protocol } }),
          });
          return HttpServerResponse.setBody(
            HttpServerResponse.empty({ status: 101 }),
            HttpBody.raw(upgraded),
          );
        }),
        webSocketMessage: Effect.fnUntraced(function* (
          socket: Cloudflare.WebSocket,
          message: string | ArrayBuffer,
        ) {
          if (typeof message !== "string") return;
          for (const sender of presenceSockets([socket])) yield* account.receive(sender, message);
        }),
        webSocketClose: Effect.fnUntraced(function* (
          socket: Cloudflare.WebSocket,
          code: number,
          reason: string,
        ) {
          // 1005 and 1006 mean "no code" and can't be sent. Without an answer the peer waits on.
          const answer = code === 1005 || code === 1006 ? 1000 : code;
          yield* socket.close(answer, reason).pipe(Effect.ignoreCause);
          for (const { visitor } of presenceSockets([socket])) {
            yield* account.presence.closed(visitor);
          }
        }),
        // The runtime closes the socket next and reports that as a close.
        webSocketError: () => Effect.void,
      };
    });
  }),
);
