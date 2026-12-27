import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import { MarkedText } from "@t3tools/client-runtime/errors";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

export const AccessSettingId = Schema.Literals([
  "approval",
  "tunnel",
  "preview",
  "activity",
  "webhooks",
]);

/** One environment a switch writes to, with what its failure toast and tunnel write need. */
export const AccessSaveTarget = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  throughTunnel: Schema.Boolean,
});

export const AccessSaveRequest = Schema.Struct({
  id: AccessSettingId,
  on: Schema.Boolean,
  targets: Schema.Array(AccessSaveTarget),
});
export type AccessSaveRequest = typeof AccessSaveRequest.Type;

export const AccessSaveResult = Schema.Struct({
  saved: Schema.Array(EnvironmentId),
  failed: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, reason: MarkedText })),
});
export type AccessSaveResult = typeof AccessSaveResult.Type;

/** What the open Sharing & access section follows to show a save's value until it settles. */
export const AccessSaveEvent = Schema.Union([
  Schema.TaggedStruct("Started", {
    save: Schema.Number,
    id: AccessSettingId,
    on: Schema.Boolean,
    environmentIds: Schema.Array(EnvironmentId),
  }),
  Schema.TaggedStruct("Completed", {
    save: Schema.Number,
    id: AccessSettingId,
    on: Schema.Boolean,
    result: AccessSaveResult,
  }),
]);
export type AccessSaveEvent = typeof AccessSaveEvent.Type;

const TOAST_PREFIX = "access-settings:";

export const accessSettingRetryToastId = (save: number) => `${TOAST_PREFIX}${save}`;
export const isAccessSettingRetryToastId = (toastId: string) => toastId.startsWith(TOAST_PREFIX);

/**
 * apps/web's createAccessSettingWriter lives outside the section, so a save, its failure toast
 * and that toast's Try again all work after the user leaves Sharing & access.
 */
export class AccessSettingSaves extends Context.Service<
  AccessSettingSaves,
  {
    readonly request: (request: AccessSaveRequest) => Effect.Effect<void>;
    readonly requests: Stream.Stream<AccessSaveRequest>;
    readonly retry: (toastId: string) => Effect.Effect<void>;
    readonly retries: Stream.Stream<string>;
    readonly publish: (event: AccessSaveEvent) => Effect.Effect<void>;
    readonly events: Stream.Stream<AccessSaveEvent>;
  }
>()("@t3tools/web-effect/components/settings/accessSettingSaves") {
  static readonly layer = Layer.effect(
    AccessSettingSaves,
    Effect.gen(function* () {
      const requests = yield* PubSub.unbounded<AccessSaveRequest>();
      const retries = yield* PubSub.unbounded<string>();
      const events = yield* PubSub.unbounded<AccessSaveEvent>();
      return AccessSettingSaves.of({
        request: Effect.fn("AccessSettingSaves.request")(function* (request: AccessSaveRequest) {
          yield* PubSub.publish(requests, request);
        }),
        requests: Stream.fromPubSub(requests),
        retry: Effect.fn("AccessSettingSaves.retry")(function* (toastId: string) {
          yield* PubSub.publish(retries, toastId);
        }),
        retries: Stream.fromPubSub(retries),
        publish: Effect.fn("AccessSettingSaves.publish")(function* (event: AccessSaveEvent) {
          yield* PubSub.publish(events, event);
        }),
        events: Stream.fromPubSub(events),
      });
    }),
  );
}

export class RequestAccessSave extends Command.Service<RequestAccessSave>()(
  "settings/accessSettingSaves/RequestAccessSave",
  { args: { request: AccessSaveRequest }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AccessSettingSaves,
      (saves) =>
        ({ request }) =>
          Effect.as(saves.request(request), Component.noop),
    ),
  );
}

export class RetryAccessSetting extends Command.Service<RetryAccessSetting>()(
  "settings/accessSettingSaves/RetryAccessSetting",
  { args: { toastId: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AccessSettingSaves,
      (saves) =>
        ({ toastId }) =>
          Effect.as(saves.retry(toastId), Component.noop),
    ),
  );
}
