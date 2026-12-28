import type {
  RelayAgentActivityAggregateState,
  RelayDeviceRegistrationRequest,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import type * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Schema from "effect/Schema";

import type { AccountCopy, DeviceCopy, Watermark } from "./accountCopy.ts";
import type {
  AccountPublish,
  AppliedCopy,
  PublishAnswer,
  RegistrationAnswer,
} from "./activityAccount.ts";
import type { PresenceVisitor } from "./PresenceStore.ts";
import type { PublishComparison, PublishObservation } from "./shadowPublish.ts";
import type { TokenKind } from "./tokenClaims.ts";

export class ActivityObjectError extends Schema.TaggedError<ActivityObjectError>()(
  "ActivityObjectError",
  {
    operation: Schema.Literals([
      "apply-copy",
      "observe-publish",
      "advance-watermark",
      "publish",
      "register-device",
      "register-live-activity",
      "unregister-device",
      "read-account",
      "claim-token",
      "open-presence",
      "host-requests-changed",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Activity object failed to ${this.operation.replaceAll("-", " ")}`;
  }
}

export interface DeviceToken {
  readonly platform: "ios" | "android";
  readonly kind: TokenKind;
  readonly token: string;
}

type Answer<A> = Effect.Effect<A, ActivityObjectError>;

/** The relay's side of the activity Worker, which has no access to the Connect database. */
export class ActivityObjects extends Context.Service<
  ActivityObjects,
  {
    readonly applyCopy: (input: {
      readonly userId: string;
      readonly copy: AccountCopy;
    }) => Answer<AppliedCopy>;
    readonly observePublish: (input: {
      readonly userId: string;
      readonly observation: PublishObservation;
    }) => Answer<PublishComparison>;
    /** Returns the watermark this one replaced, if any. */
    readonly advanceWatermark: (watermark: Watermark) => Answer<Watermark | null>;
    readonly publish: (input: {
      readonly userId: string;
      readonly publish: AccountPublish;
    }) => Answer<PublishAnswer>;
    readonly registerDevice: (input: {
      readonly userId: string;
      readonly registration: RelayDeviceRegistrationRequest;
      readonly registeredAt: number;
    }) => Answer<RegistrationAnswer>;
    readonly registerLiveActivity: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly activityPushToken: string;
      readonly registeredAt: number;
    }) => Answer<RegistrationAnswer | "device_not_registered">;
    readonly unregisterDevice: (input: {
      readonly userId: string;
      readonly deviceId: string;
      readonly removedAt: number;
    }) => Answer<void>;
    /** Null when Postgres still keeps this account's devices and threads. */
    readonly readAccount: (input: { readonly userId: string }) => Answer<{
      readonly aggregate: RelayAgentActivityAggregateState | null;
      readonly devices: ReadonlyArray<DeviceCopy>;
    } | null>;
    /** Opens a presence socket at the account's object. */
    readonly openPresence: (input: {
      readonly userId: string;
      readonly visitor: PresenceVisitor;
      readonly request: HttpServerRequest.HttpServerRequest;
    }) => Answer<HttpServerResponse.HttpServerResponse>;
    readonly hostRequestsChanged: (input: { readonly userId: string }) => Answer<void>;
    /** Takes a token from any object that registered it before `registeredAt`, for Postgres. */
    readonly claimToken: (input: {
      readonly token: DeviceToken;
      readonly registeredAt: number;
    }) => Answer<boolean>;
  }
>()("t3code-relay/activity/ActivityObjects") {}
