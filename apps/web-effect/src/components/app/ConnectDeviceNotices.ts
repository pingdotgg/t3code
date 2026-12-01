import { Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { applyAuthAccessStreamEvent } from "@t3tools/client-runtime/state/auth";
import {
  type AuthAccessSnapshot,
  AuthAccessWriteScope,
  type AuthClientMetadata,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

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
  ReceivedAccess: { access: AccessView },
});

const ConnectDeviceNoticesModel = Schema.Struct({
  /** Request ids, and the new-device key, whose toasts show. */
  shown: Schema.Array(Schema.String),
  /** What each request's toast says, so a request whose device details arrive later updates it. */
  rendered: Schema.Record(Schema.String, Schema.String),
});

const SeenThrough = Schema.Record(Schema.String, Schema.Number);
const seenStore = storedJson("t3code:web-effect:connect-devices-seen-through", SeenThrough);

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

const deviceName = (client: string | null, m: MFunctionType) => client ?? m(msg("Unknown device"));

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
      Stream.map(([snapshot, { label, approvalRequired }]) =>
        ConnectDeviceNoticesMessage.ReceivedAccess({
          access: project(snapshot, label, approvalRequired),
        }),
      ),
    );
  }),
).pipe(Stream.catchCause(() => Stream.empty));

export const ConnectDeviceNotices = Html.component({
  name: "ConnectDeviceNotices",
  model: ConnectDeviceNoticesModel,
  message: ConnectDeviceNoticesMessage,
  reads: { i18n: { owner: I18n, optional: true } },
}).make({
  init: () => ({ shown: [], rendered: {} }),
  subscriptions: () => [Subscription.make("connect-device-access", accessChanges)],
  update: {
    ReceivedAccess: ($, { access }) => {
      const m = messagesFor($.reads.i18n?.locale);
      const now = Date.now();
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
              msg("A device wants to connect to {environmentLabel}", {
                environmentLabel: access.environmentLabel,
              }),
            ),
            description: m(
              msg("{device}. Approve only if it shows code {code}.", {
                device: deviceName(request.client, m),
                code: request.code,
              }),
            ),
            timeout: request.expiresAtMs - now,
          }),
        );
      }
      // Devices approved by hand are already known, so only hosts that skip approval announce.
      if (!access.approvalRequired) {
        const seen = seenStore.readOr({});
        // client-runtime's unseenConnectDevices over the projected devices.
        const seenThrough = seen["primary"];
        const newest = Math.max(seenThrough ?? 0, ...access.devices.map((d) => d.approvedAtMs));
        const unseen =
          seenThrough === undefined
            ? []
            : access.devices.filter((device) => device.approvedAtMs > seenThrough);
        if (seenThrough !== newest) seenStore.write({ ...seen, primary: newest });
        if (unseen.length > 0 && !$.model.shown.includes("new")) {
          shown.push("new");
          const first = unseen[0];
          toasts.push(
            Toast.add({
              id: `${CONNECT_TOAST_PREFIX}new`,
              variant: "warning",
              title: m(
                msg("New device signed in to {environmentLabel}", {
                  environmentLabel: access.environmentLabel,
                }),
              ),
              description:
                unseen.length === 1
                  ? m(
                      msg("{device} connected through {product}. Not you? Review it.", {
                        device: deviceName(first?.client ?? null, m),
                        product: "T3 Connect",
                      }),
                    )
                  : m(
                      msg(
                        "{count, plural, one {{count} device} other {{count} devices}} connected through {product}. Not you? Review them.",
                        { count: unseen.length, product: "T3 Connect" },
                      ),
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
