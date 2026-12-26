import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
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

/** A Sharing & access switch's write to retry on the environments where it failed. */
export const AccessSettingRetry = Schema.Struct({
  id: AccessSettingId,
  on: Schema.Boolean,
  environmentIds: Schema.Array(EnvironmentId),
});
export type AccessSettingRetry = typeof AccessSettingRetry.Type;

const TOAST_PREFIX = "access-settings:";
const isSettingId = Schema.is(AccessSettingId);

/** The failure toast carries the write, so App's Try again needs nothing else. */
export const accessSettingRetryToastId = ({ id, on, environmentIds }: AccessSettingRetry) =>
  `${TOAST_PREFIX}${id}:${on ? "on" : "off"}:${environmentIds.map(encodeURIComponent).join(",")}`;

export const parseAccessSettingRetryToastId = (toastId: string): AccessSettingRetry | null => {
  if (!toastId.startsWith(TOAST_PREFIX)) return null;
  const [id, on, environments] = toastId.slice(TOAST_PREFIX.length).split(":");
  if (!isSettingId(id) || (on !== "on" && on !== "off") || !environments) return null;
  return {
    id,
    on: on === "on",
    environmentIds: environments
      .split(",")
      .map((environmentId) => EnvironmentId.make(decodeURIComponent(environmentId))),
  };
};

/** App's toast button posts here; the open Sharing & access section hears it and saves again. */
export class AccessSettingRetries extends Context.Service<
  AccessSettingRetries,
  {
    readonly retry: (toastId: string) => Effect.Effect<void>;
    readonly retries: Stream.Stream<string>;
  }
>()("@t3tools/web-effect/components/settings/accessSettingRetry/AccessSettingRetries") {
  static readonly layer = Layer.effect(
    AccessSettingRetries,
    Effect.map(PubSub.unbounded<string>(), (pubsub) =>
      AccessSettingRetries.of({
        retry: Effect.fn("AccessSettingRetries.retry")(function* (toastId: string) {
          yield* PubSub.publish(pubsub, toastId);
        }),
        retries: Stream.fromPubSub(pubsub),
      }),
    ),
  );
}

export class RetryAccessSetting extends Command.Service<RetryAccessSetting>()(
  "settings/AccessSettingsSection/RetryAccessSetting",
  { args: { toastId: Schema.String }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      AccessSettingRetries,
      (retries) =>
        ({ toastId }) =>
          Effect.as(retries.retry(toastId), Component.noop),
    ),
  );
}
