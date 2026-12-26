import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { applyAuthAccessStreamEvent } from "@t3tools/client-runtime/state/auth";
import {
  type AuthAccessSnapshot,
  AuthAccessWriteScope,
  type AuthClientMetadata,
} from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { storedJson } from "../../lib/storage.ts";
import * as Environments from "../../services/Environments.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import { Toast } from "../../ui/index.ts";

// apps/web's ConnectDeviceApprovalCoordinator for the page's own environment: a toast for each
// T3 Connect device waiting for approval, and one for devices that got in without approval.
// Toasts here carry one action, so both offer "Review", which opens Sharing & access where the
// device is approved, denied or revoked.

// App.ts matches this prefix to give the toasts their "Review" action.
const CONNECT_TOAST_PREFIX = "t3-connect-device:";

const DeviceRequest = Schema.Struct({
  id: Schema.String,
  client: Schema.NullOr(Schema.String),
  code: Schema.String,
  expiresAtMs: Schema.Number,
});

const ConnectedDevice = Schema.Struct({
  thumbprint: Schema.String,
  client: Schema.NullOr(Schema.String),
  approvedAtMs: Schema.Number,
});

const AccessView = Schema.Struct({
  environmentLabel: Schema.String,
  approvalRequired: Schema.Boolean,
  requests: Schema.Array(DeviceRequest),
  devices: Schema.Array(ConnectedDevice),
});
type AccessView = typeof AccessView.Type;

const ConnectDeviceNoticesMessage = UiSchema.TaggedEnum({
  /**
   * `now` (epoch ms) ends expired requests; `seenThrough` is the newest device approval this
   * client had seen before, `null` on its first look.
   */
  ReceivedAccess: {
    access: AccessView,
    now: Schema.Number,
    seenThrough: Schema.NullOr(Schema.Number),
  },
});

const ConnectDeviceNoticesModel = Schema.Struct({
  /** Request ids, and the new-device key, whose toasts show. */
  shown: Schema.Array(Schema.String),
  /** What each request's toast says, so a request whose device details arrive later updates it. */
  rendered: Schema.Record(Schema.String, Schema.String),
});

// apps/web's watermarks, by environment id, so a device it already announced isn't announced again.
const SeenThrough = Schema.Record(Schema.String, Schema.Number);
const seenStore = storedJson("t3code:connect-devices-seen-through", SeenThrough);

/**
 * Moves the environment's watermark up to its newest device approval and returns the one before,
 * null when this client had never looked.
 */
export const advanceSeenThrough = Effect.fn("advanceSeenThrough")(function* (
  environmentId: EnvironmentId,
  approvedAtMs: ReadonlyArray<number>,
) {
  const seen: Readonly<Record<string, number>> = Option.getOrElse(yield* seenStore.get, () => ({}));
  const seenThrough = seen[environmentId];
  const newest = Math.max(seenThrough ?? 0, ...approvedAtMs);
  if (seenThrough !== newest) yield* seenStore.set({ ...seen, [environmentId]: newest });
  return seenThrough ?? null;
});

function describeClient(client: AuthClientMetadata | undefined): string | null {
  const bits = [client?.label, client?.os, client?.browser, client?.ipAddress].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return bits.length > 0 ? [...new Set(bits)].join(" · ") : null;
}

const project = (
  snapshot: AuthAccessSnapshot,
  environmentLabel: string,
  approvalRequired: boolean,
): AccessView => ({
  environmentLabel,
  approvalRequired,
  requests: snapshot.pairingLinks.flatMap((link) =>
    link.connectDeviceRequest
      ? [
          {
            id: link.id,
            client: describeClient(link.connectDeviceRequest.client),
            code: link.connectDeviceRequest.verificationCode,
            expiresAtMs: DateTime.toEpochMillis(link.expiresAt),
          },
        ]
      : [],
  ),
  devices: (snapshot.connectDevices ?? []).map((device) => ({
    thumbprint: device.proofKeyThumbprint,
    client: describeClient(device.client),
    approvedAtMs: DateTime.toEpochMillis(device.approvedAt),
  })),
});

const deviceName = (client: string | null, m: M) => client ?? m(msg("Unknown device"));

const accessChanges = Stream.unwrap(
  Effect.gen(function* () {
    const environments = yield* Environments.Environments;
    const server = yield* ServerConfig.ServerConfig;
    const primaryId = yield* environments.primaryId;
    const grants = yield* environments.sessionGrants(primaryId).pipe(
      Effect.orElseSucceed((): Environments.SessionGrants => ({
        authenticated: false,
        scopes: [],
      })),
    );
    if (!grants.scopes.includes(AuthAccessWriteScope)) return Stream.empty;
    const snapshots = environments
      .rpc(null)
      .follow((client) => client[WS_METHODS.subscribeAuthAccess]({}))
      .pipe(
        Stream.mapAccum(
          (): AuthAccessSnapshot | null => null,
          (current, event) => {
            const next =
              event.type === "snapshot"
                ? event.payload
                : current === null
                  ? null
                  : applyAuthAccessStreamEvent(current, event);
            return [next, next === null ? [] : [next]];
          },
        ),
      );
    const config = server.config.pipe(
      Stream.map((value) => ({
        label: value.environment.label,
        approvalRequired: value.settings.requireConnectDeviceApproval ?? false,
      })),
      Stream.changesWith(
        (a, b) => a.label === b.label && a.approvalRequired === b.approvalRequired,
      ),
    );
    return Stream.zipLatest(snapshots, config).pipe(
      Stream.mapEffect(([snapshot, { label, approvalRequired }]) =>
        Effect.gen(function* () {
          const access = project(snapshot, label, approvalRequired);
          const now = yield* Clock.currentTimeMillis;
          if (access.approvalRequired) {
            return ConnectDeviceNoticesMessage.ReceivedAccess({ access, now, seenThrough: null });
          }
          // Devices approved by hand are already known, so only hosts that skip approval announce;
          // the watermark moves on as soon as they are announced.
          const seenThrough = yield* advanceSeenThrough(
            primaryId,
            access.devices.map((device) => device.approvedAtMs),
          );
          return ConnectDeviceNoticesMessage.ReceivedAccess({
            access,
            now,
            seenThrough,
          });
        }),
      ),
    );
  }),
).pipe(Stream.catchCause(() => Stream.empty));

export const ConnectDeviceNotices = Html.component({
  name: "ConnectDeviceNotices",
  model: ConnectDeviceNoticesModel,
  message: ConnectDeviceNoticesMessage,
  reads: { i18n: I18n },
}).make({
  init: () => ({ shown: [], rendered: {} }),
  subscriptions: () => [Subscription.make("connect-device-access", accessChanges)],
  update: {
    ReceivedAccess: ($, { access, now, seenThrough }) => {
      const m = messagesFor($.reads.i18n.locale);
      const toasts: Array<ReturnType<typeof Toast.add> | ReturnType<typeof Toast.close>> = [];
      const shown: Array<string> = [];
      // The server publishes no event when a request expires, so each toast ends itself then.
      const live = access.approvalRequired
        ? access.requests.filter((request) => request.expiresAtMs > now)
        : [];
      for (const id of $.model.shown) {
        const stillShown =
          id === "new" ? !access.approvalRequired : live.some((request) => request.id === id);
        if (!stillShown) toasts.push(Toast.close(`${CONNECT_TOAST_PREFIX}${id}`));
      }
      const rendered: Record<string, string> = {};
      for (const request of live) {
        shown.push(request.id);
        const text = `${request.code}:${request.client ?? ""}`;
        rendered[request.id] = text;
        if ($.model.shown.includes(request.id) && $.model.rendered[request.id] === text) continue;
        toasts.push(
          Toast.add({
            id: `${CONNECT_TOAST_PREFIX}${request.id}`,
            variant: "info",
            title: m(
              msg`A device wants to connect to ${{ environmentLabel: access.environmentLabel }}`,
            ),
            description: m(
              msg`${{ device: deviceName(request.client, m) }}. Approve only if it shows code ${{ code: request.code }}.`,
            ),
            timeout: request.expiresAtMs - now,
          }),
        );
      }
      // Devices approved by hand are already known, so only hosts that skip approval announce.
      if (!access.approvalRequired) {
        // client-runtime's unseenConnectDevices over the projected devices.
        const unseen =
          seenThrough === null
            ? []
            : access.devices.filter((device) => device.approvedAtMs > seenThrough);
        if (unseen.length > 0 && !$.model.shown.includes("new")) {
          shown.push("new");
          const first = unseen[0];
          toasts.push(
            Toast.add({
              id: `${CONNECT_TOAST_PREFIX}new`,
              variant: "warning",
              title: m(
                msg`New device signed in to ${{ environmentLabel: access.environmentLabel }}`,
              ),
              description:
                unseen.length === 1
                  ? m(
                      msg`${{ device: deviceName(first?.client ?? null, m) }} connected through ${{ product: "T3 Connect" }}. Not you? Review it.`,
                    )
                  : m(
                      msg`${plural({ count: unseen.length }, { one: part`${{ count: unseen.length }} device`, other: part`${{ count: unseen.length }} devices` })} connected through ${{ product: "T3 Connect" }}. Not you? Review them.`,
                    ),
              timeout: 0,
            }),
          );
        }
      }
      const [head, ...rest] = toasts;
      if (head === undefined) return $.evolve({ shown, rendered });
      let step = $.evolve({ shown, rendered }).send(Toast.Owner, head);
      for (const toast of rest) step = step.send(Toast.Owner, toast);
      return step;
    },
  },
  view: (h) => h.span.class("hidden"),
});
