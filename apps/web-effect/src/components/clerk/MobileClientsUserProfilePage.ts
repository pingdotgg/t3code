import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import type { RelayClientDeviceRecord } from "@t3tools/contracts/relay";
import { TimestampFormat } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { Smartphone } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { resolveHour12 } from "../../lib/time.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Badge, Button, Empty, LucideIcon, Skeleton } from "../../ui/index.ts";
import {
  cloudAuthSubscription,
  GetRelayDevices,
  RefreshRelayDiscovery,
} from "../cloud/t3ConnectCommands.ts";
import { ProfilePage, ProfileRefreshButton, ProfileRow } from "./profilePage.ts";

// Port of apps/web/src/components/clerk/MobileClientsUserProfilePage.tsx and its .logic.ts.

const NOTIFICATION_PREFERENCES = [
  ["notifyOnApproval", msg("approvals")],
  ["notifyOnInput", msg("input requests")],
  ["notifyOnCompletion", msg("completions")],
  ["notifyOnFailure", msg("failures")],
] as const satisfies ReadonlyArray<
  readonly [keyof RelayClientDeviceRecord["notifications"], string]
>;

function platformLabel(device: RelayClientDeviceRecord): string {
  const platform =
    device.platform === "android"
      ? "Android"
      : device.iosMajorVersion === null
        ? "iOS"
        : `iOS ${device.iosMajorVersion}`;
  return `${platform}${device.appVersion ? ` · T3 Code ${device.appVersion}` : ""}`;
}

function notificationDetail(device: RelayClientDeviceRecord, m: M): string {
  if (!device.notifications.enabled) {
    return m(msg("Push notifications are disabled on this device."));
  }
  const enabled = NOTIFICATION_PREFERENCES.flatMap(([preference, label]) =>
    device.notifications[preference] ? [m(label)] : [],
  );
  return enabled.length > 0
    ? m(msg`Alerts enabled for ${{ alerts: enabled.join(", ") }}.`)
    : m(msg("Push notifications are enabled, but no alert types are selected."));
}

/** apps/web's mobileClientUpdatedAtLabel: the app language, and the clock format Settings picks. */
export function updatedAtLabel(
  updatedAt: string,
  locale: string | undefined,
  timestampFormat: TimestampFormat,
  m: M,
): string {
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return m(msg("Update time unavailable"));
  const formatted = new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
    hour12: resolveHour12(timestampFormat),
  }).format(date);
  return m(msg`Updated ${{ date: formatted }}`);
}

const MobileClientsUserProfilePageMessage = UiSchema.TaggedEnum({
  ReceivedCloudAccount: { accountId: Schema.NullOr(Schema.String) },
  ReceivedTimestampFormat: { timestampFormat: TimestampFormat },
  PressedRefresh: {},
});
type Msg = typeof MobileClientsUserProfilePageMessage.Type;
type H = Html.H<Msg>;

const StatusBadge = (h: H, enabled: boolean, label: string, m: M) =>
  Badge(h, { variant: enabled ? "success" : "outline" }).children(
    enabled
      ? m(msg({ context: "a setting is on" })`${{ label }}: On`)
      : m(msg({ context: "a setting is off" })`${{ label }}: Off`),
  );

const DeviceRow = (
  h: H,
  device: RelayClientDeviceRecord,
  m: M,
  updatedAt: (iso: string) => string,
) =>
  ProfileRow(
    h,
    device.deviceId,
    LucideIcon(h, Smartphone, { size: 16 }),
    h.div.children(
      h.div
        .class("flex flex-col gap-0.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3")
        .children(
          h.div
            .class("min-w-0")
            .children(
              h.h3
                .attr("dir", "auto")
                .class("truncate text-sm leading-4.5 font-medium text-foreground")
                .children(device.label),
              h.p
                .class("text-xs leading-4.5 text-muted-foreground")
                .children(platformLabel(device)),
            ),
          h.p
            .class("shrink-0 text-2xs leading-4 text-muted-foreground/75")
            .children(updatedAt(device.updatedAt)),
        ),
      h.div
        .class("mt-2 flex flex-wrap gap-1.5")
        .children(
          StatusBadge(h, device.notifications.enabled, m(msg("Push notifications")), m),
          StatusBadge(h, device.liveActivities.enabled, m(msg("Live Activities")), m),
        ),
      h.p
        .class("mt-1.5 text-xs leading-4.5 text-muted-foreground/80")
        .children(notificationDetail(device, m)),
    ),
  );

const SkeletonRows = (h: H, m: M) =>
  h.div
    .attr("aria-label", m(msg("Loading mobile clients")))
    .attr("role", "status")
    .class("divide-y border-t")
    .children(
      ["primary", "secondary"].map((row) =>
        h.div
          .key(row)
          .class("py-4")
          .children(
            h.div
              .class("flex gap-3")
              .children(
                Skeleton(h, { shape: "card" }).class("size-8 shrink-0"),
                h.div
                  .class("flex-1 space-y-2")
                  .children(
                    Skeleton(h).class("h-3.5 w-36"),
                    Skeleton(h).class("h-3 w-28"),
                    h.div
                      .class("flex gap-2")
                      .children(Skeleton(h).class("h-4.5 w-28"), Skeleton(h).class("h-4.5 w-24")),
                  ),
              ),
          ),
      ),
    );

export const MobileClientsUserProfilePage = Html.component({
  name: "MobileClientsUserProfilePage",
  props: Schema.Struct({}),
  model: Schema.Struct({
    accountId: Schema.NullOr(Schema.String),
    timestampFormat: TimestampFormat,
  }),
  message: MobileClientsUserProfilePageMessage,
  reads: { i18n: I18n },
  queries: {
    devices: {
      query: GetRelayDevices,
      args: ({ model }) => (model.accountId === null ? undefined : { accountId: model.accountId }),
    },
  },
})
  .make({
    init: () => ({ accountId: null, timestampFormat: "locale" as const }),
    subscriptions: () => [
      cloudAuthSubscription("mobile-clients-page-account", (state) =>
        MobileClientsUserProfilePageMessage.ReceivedCloudAccount({
          accountId: state.account?.accountId ?? null,
        }),
      ),
      // The account pages run beside the app, which may not hand them its settings.
      Subscription.make(
        "mobile-clients-timestamp-format",
        Stream.unwrap(
          Effect.map(Effect.serviceOption(SettingsCoreApi.SettingsCoreApi), (core) =>
            Option.match(core, {
              onNone: () => Stream.empty,
              onSome: (api) =>
                api.clientSettings.pipe(
                  Stream.map((settings) => settings.timestampFormat),
                  Stream.changes,
                  Stream.map((timestampFormat) =>
                    MobileClientsUserProfilePageMessage.ReceivedTimestampFormat({
                      timestampFormat,
                    }),
                  ),
                ),
            }),
          ),
        ),
      ),
    ],
    update: {
      ReceivedCloudAccount: ($, { accountId }) => $.evolve({ accountId }),
      ReceivedTimestampFormat: ($, { timestampFormat }) => $.evolve({ timestampFormat }),
      PressedRefresh: ($) => $.run(RefreshRelayDiscovery.make({})),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const result = h.queries.devices;
      const failure = Option.getOrNull(AsyncResult.error(result));
      const loaded = AsyncResult.isSuccess(result) ? result.value : null;
      const devices = loaded ?? [];
      const isInitialLoad = model.accountId === null || (loaded === null && failure === null);
      const refresh = MobileClientsUserProfilePageMessage.PressedRefresh();
      const updatedAt = (iso: string) =>
        updatedAtLabel(iso, h.reads.i18n.locale, model.timestampFormat, m);
      return ProfilePage(h, {
        title: m(msg("Mobile clients")),
        description: m(msg("Mobile devices that get notifications from your environments.")),
        action: ProfileRefreshButton(h, {
          pending: AsyncResult.isWaiting(result),
          onPress: refresh,
          m,
        }),
        children: h.div.children(
          failure
            ? h.div
                .class(
                  "mb-4 flex flex-col gap-3 border-t border-destructive/35 py-3 text-xs sm:flex-row sm:items-center sm:justify-between",
                )
                .attr("role", "alert")
                .children(
                  h.div.children(
                    h.p
                      .class("font-medium text-destructive-foreground")
                      .children(m(msg("Could not load mobile clients"))),
                    h.p
                      .class("mt-0.5 text-xs text-muted-foreground")
                      .children(resolveMarkedText(failure.text, m)),
                  ),
                  Button(h, { size: "xs", variant: "outline", onPress: refresh }).children(
                    m(msg("Try again")),
                  ),
                )
            : null,
          isInitialLoad
            ? SkeletonRows(h, m)
            : failure !== null && loaded === null
              ? null
              : devices.length > 0
                ? h.ul
                    .class("border-t")
                    .children(devices.map((device) => DeviceRow(h, device, m, updatedAt)))
                : // apps/web puts the tile beside the header, where Empty's gap-4 spaces them.
                  h.div.class("border-t [&_[data-slot=empty-media]]:mb-4!").children(
                    Empty(h, {
                      size: "compact",
                      icon: LucideIcon(h, Smartphone, { size: 18 }),
                      title: m(msg("No mobile clients")),
                      description: m(
                        msg(
                          "Install T3 Code on your phone and sign in to T3 Connect to get push notifications and Live Activities.",
                        ),
                      ),
                    }),
                  ),
        ),
      });
    },
  })
  .pipe(Component.provide([GetRelayDevices.layer, RefreshRelayDiscovery.layer]));
