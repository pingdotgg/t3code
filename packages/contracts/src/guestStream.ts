import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import * as Tuple from "effect/Tuple";

import { GuestShareId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { GuestSharePermission, ThreadGuestMessage } from "./guestShare.ts";
import { GuestAction, OrchestrationV2ThreadStreamItem } from "./orchestrationV2.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { ServerProvider, ServerProviderModel } from "./server.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

// This lives apart from guestShare.ts because orchestrationV2.ts imports that file.

/**
 * What the composer's model label shows; nothing else from the owner's provider settings. The
 * driver is null when the thread's provider is no longer configured.
 */
export const GuestThreadModel = Schema.Struct({
  driver: Schema.NullOr(ProviderDriverKind),
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
});
export type GuestThreadModel = typeof GuestThreadModel.Type;

export const GuestActionRequest = GuestAction.mapMembers(
  Tuple.map(Schema.fieldsAssign({ shareId: GuestShareId })),
);
export type GuestActionRequest = typeof GuestActionRequest.Type;

export const GuestThreadProviderModel = ServerProviderModel.mapFields(
  Struct.pick([
    "slug",
    "name",
    "shortName",
    "subProvider",
    "isDefault",
    "isLegacy",
    "capabilities",
  ]),
);
export type GuestThreadProviderModel = typeof GuestThreadProviderModel.Type;

export const GuestThreadProvider = Schema.Struct({
  ...Struct.pick(ServerProvider.fields, [
    "instanceId",
    "driver",
    "displayName",
    "supportedRuntimeModes",
    "showInteractionModeToggle",
  ]),
  models: Schema.Array(GuestThreadProviderModel),
});
export type GuestThreadProvider = typeof GuestThreadProvider.Type;

export const GuestShareView = Schema.Struct({
  permission: Schema.optional(GuestSharePermission),
  shareId: GuestShareId,
  title: Schema.String,
  guestName: TrimmedNonEmptyString,
  expiresAt: Schema.NullOr(IsoDateTime),
  providers: Schema.optional(Schema.Array(GuestThreadProvider)),
  maxRuntimeMode: Schema.optional(Schema.NullOr(RuntimeMode)),
  messages: Schema.Array(ThreadGuestMessage),
  model: GuestThreadModel,
});
export type GuestShareView = typeof GuestShareView.Type;

/**
 * The shared thread as the owner's client gets it: `thread` carries the same stream items the
 * owner's thread subscription sends, starting with a snapshot on every (re)connect. `view` is the
 * share itself, sent first and again when it changes.
 */
export const GuestStreamEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("view"), view: GuestShareView }),
  Schema.Struct({ type: Schema.Literal("thread"), item: OrchestrationV2ThreadStreamItem }),
  Schema.Struct({ type: Schema.Literal("ended") }),
]);
export type GuestStreamEvent = typeof GuestStreamEvent.Type;
