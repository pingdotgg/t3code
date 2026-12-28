import * as SqliteClient from "@effect/sql-sqlite-do/SqliteClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import type {
  RelayAgentActivityAggregateState,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Alchemy from "alchemy";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";

import * as ApnsClient from "../agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "../agentActivity/ApnsProviderTokens.ts";
import * as FcmAssertionSigner from "../agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../agentActivity/FcmClient.ts";
import * as RelayConfiguration from "../Config.ts";
import * as WebCrypto from "../WebCrypto.ts";
import type { AccountCopy, DeviceCopy, Watermark } from "./accountCopy.ts";
import * as ActivityAccount from "./activityAccount.ts";
import * as PermissionWatermarkObject from "./PermissionWatermarkObject.ts";
import { makePushTransport } from "./pushTransport.ts";
import * as PushTokenOwnerObject from "./PushTokenOwnerObject.ts";
import type { PublishComparison, PublishObservation } from "./shadowPublish.ts";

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

export const layer = ActivityAccountObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState;
    const owners = yield* PushTokenOwnerObject.PushTokenOwnerObject;
    const watermarks = yield* PermissionWatermarkObject.PermissionWatermarkObject;
    const pushCredentials = yield* RelayConfiguration.pushCredentialsConfig.pipe(Effect.orDie);
    // Only the per-object inner Effect may access storage.
    return Effect.gen(function* () {
      const layerSql = SqliteClient.layer({ storage: state.raw.storage });
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provide(layerSql), Effect.orDie);
      yield* run(ActivityAccount.migrate);
      // The relay addresses every account object by its Clerk user id.
      const userId = state.raw.id.name ?? state.raw.id.toString();

      const account = ActivityAccount.makeActivityAccount<Alchemy.RuntimeContext>({
        userId,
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
      };
    });
  }),
);
