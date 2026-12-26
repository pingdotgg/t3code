import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { resolveMarkedText } from "@t3tools/client-runtime/errors";
import { relayOfflineReasonMessage } from "@t3tools/client-runtime/relay";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { ChevronsLeftRightEllipsis } from "lucide";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { Button, Empty, LucideIcon, Skeleton, Toast, Tooltip } from "../../ui/index.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import { StatusDot } from "../settings/AgentsSettingsUi.ts";
import { savedStatus } from "../settings/connections/savedEnvironmentView.ts";
import {
  ConnectDiscovery,
  ConnectOutcome,
  ConnectRelayEnvironment,
  connectDiscoverySubscription,
  relayManagedSubscription,
  type ConnectMachine,
} from "./cloudConnectionCommands.ts";
import { RefreshRelayDiscovery } from "./t3ConnectCommands.ts";

// Port of apps/web/src/components/cloud/CloudEnvironmentConnectList.tsx (rows mode) and
// cloudEnvironmentConnectionPresentation.ts.

// apps/web/src/components/settings/itemRows.ts.
const ITEM_ROW = "first:rounded-t-xl last:rounded-b-xl px-3 py-3 sm:px-4";
const ITEM_ROW_INNER = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";

// Rows sit in a settings group, which draws a rule between its direct children.
const ROWS = "*:not-first:border-t *:not-first:border-border/50";

type Tone = "connected" | "connecting" | "error" | "idle";

/** apps/web's presentSavedCloudEnvironmentConnection, over the supervisor phase. */
export function presentSavedCloudConnection(
  env: Environments.EnvironmentEntry,
  m: M,
): { readonly buttonLabel: string; readonly statusText: string; readonly tone: Tone } {
  const statusText = savedStatus(env, m).text;
  switch (env.phase) {
    case "connected":
      return { buttonLabel: m(msg("Connected")), statusText, tone: "connected" };
    case "connecting":
      return { buttonLabel: m(msg("Connecting…")), statusText, tone: "connecting" };
    case "backoff":
      return { buttonLabel: m(msg("Reconnecting…")), statusText, tone: "connecting" };
    case "blocked":
      return { buttonLabel: m(msg("Connection failed")), statusText, tone: "error" };
    case "offline":
      return { buttonLabel: m(msg("Offline")), statusText, tone: "idle" };
    default:
      return { buttonLabel: m(msg("Not connected")), statusText, tone: "idle" };
  }
}

/** What the list shows when T3 Connect has no machine to add and nothing is saved. */
export const CloudEmpty = Schema.Literals(["remote-environments", "onboarding", "none"]);

export const CloudEnvironmentConnectRowsProps = Schema.Struct({
  /** Show this machine's row alone, for a view that picks one machine at a time. */
  only: Schema.optional(Schema.NullOr(EnvironmentId)),
  /** Keep machines already saved over T3 Connect, with their connection state. */
  showSavedEnvironments: Schema.optional(Schema.Boolean),
  empty: Schema.optional(CloudEmpty),
  /** Poll discovery while no machine shows, as setup waits for one published meanwhile. */
  refreshWhileEmpty: Schema.optional(Schema.Boolean),
});

const CloudEnvironmentConnectRowsMessage = UiSchema.TaggedEnum({
  ReceivedDiscovery: { discovery: ConnectDiscovery },
  ReceivedRelayManaged: { ids: Schema.Array(EnvironmentId) },
  ChangedEnvironments: { environments: Schema.Array(Environments.EnvironmentEntry) },
  PressedAddMachine: { environmentId: EnvironmentId, label: Schema.String },
  CompletedAddMachine: {
    environmentId: EnvironmentId,
    label: Schema.String,
    routeOnly: Schema.Boolean,
    outcome: ConnectOutcome,
  },
  PressedTryAgain: {},
  CompletedMountDiscovery: {},
  PolledEmpty: {},
  ChangedVisibility: { visible: Schema.Boolean },
});
type Msg = typeof CloudEnvironmentConnectRowsMessage.Type;
type H = Html.H<Msg>;

const RowsSkeleton = (h: H) =>
  h.div
    .class(ITEM_ROW)
    .children(
      h.div
        .class(ITEM_ROW_INNER)
        .children(
          h.div
            .class("min-w-0 flex-1 space-y-2")
            .children(
              Skeleton(h, { shape: "pill" }).class("h-4 w-32"),
              Skeleton(h, { shape: "pill" }).class("h-3 w-20"),
            ),
          Skeleton(h).class("h-7 w-16"),
        ),
    );

const EmptyRows = (h: H, empty: typeof CloudEmpty.Type, m: M) => {
  switch (empty) {
    case "remote-environments":
      return Empty(h, {
        title: m(msg("No saved remote environments")),
        description: m(
          msg(
            "Click “Add environment” to pair another environment, or connect one from T3 Connect.",
          ),
        ),
        icon: LucideIcon(h, ChevronsLeftRightEllipsis, { size: 18 }),
        size: "list",
      });
    case "onboarding":
      return h.p
        .class("px-4 py-6 text-center text-sm text-muted-foreground")
        .children(
          m(
            msg(
              "No other environments are published to your account yet. Publish one from another device and it will show up here.",
            ),
          ),
        );
    case "none":
      return null;
  }
};

const availabilityDot = (availability: ConnectMachine["availability"]) =>
  availability === "online"
    ? "bg-success"
    : availability === "error"
      ? "bg-destructive"
      : availability === "checking"
        ? "bg-warning"
        : "bg-muted-foreground/35";

// apps/web's EMPTY_DISCOVERY_REFRESH_INTERVAL_MS.
const EMPTY_REFRESH_INTERVAL = "5 seconds";

/** The machines the rows list, and the saved environments they are matched against. */
const rowsOf = (
  props: typeof CloudEnvironmentConnectRowsProps.Type,
  model: {
    readonly discovery: ConnectDiscovery | null;
    readonly relayManaged: ReadonlyArray<EnvironmentId>;
    readonly environments: ReadonlyArray<Environments.EnvironmentEntry>;
  },
) => {
  const only = props.only ?? null;
  const showSaved = props.showSavedEnvironments === true;
  const saved = model.environments.filter((env) => !env.primary);
  const primaryId = model.environments.find((env) => env.primary)?.environmentId ?? null;
  const relayManaged = new Set<string>(model.relayManaged);
  const savedById = new Map(
    saved
      .filter((env) => relayManaged.has(env.environmentId))
      .map((env) => [env.environmentId as string, env]),
  );
  const savedWithoutRelay = new Set<string>(
    saved.filter((env) => !relayManaged.has(env.environmentId)).map((env) => env.environmentId),
  );
  const visible = (model.discovery?.machines ?? []).filter(
    (machine) =>
      (only === null || machine.environmentId === only) &&
      machine.environmentId !== primaryId &&
      (showSaved || !savedById.has(machine.environmentId)),
  );
  return { savedById, savedWithoutRelay, visible, standalone: showSaved || saved.length === 0 };
};

const toneDot: Record<Tone, string> = {
  connected: "bg-success",
  connecting: "bg-warning",
  error: "bg-destructive",
  idle: "bg-muted-foreground/35",
};

/**
 * The machines on the signed-in T3 Connect account that this app has not saved over T3 Connect,
 * each with an Add button (apps/web's CloudEnvironmentConnectRows).
 */
export const CloudEnvironmentConnectRows = Html.component({
  name: "CloudEnvironmentConnectRows",
  props: CloudEnvironmentConnectRowsProps,
  model: Schema.Struct({
    discovery: Schema.NullOr(ConnectDiscovery),
    relayManaged: Schema.Array(EnvironmentId),
    environments: Schema.Array(Environments.EnvironmentEntry),
    connecting: Schema.Array(EnvironmentId),
    /** The list asked for on mount has returned, so an empty one means none are published. */
    discoveryReady: Schema.Boolean,
    visible: Schema.Boolean,
  }),
  message: CloudEnvironmentConnectRowsMessage,
  reads: { i18n: I18n },
  restore: (model) => ({ ...model, connecting: [] }),
})
  .make({
    init: () => ({
      discovery: null,
      relayManaged: [],
      environments: [],
      connecting: [],
      discoveryReady: false,
      visible: true,
    }),
    subscriptions: ({ props, model }) => {
      const pollWhileEmpty =
        props.refreshWhileEmpty === true &&
        (props.only ?? null) === null &&
        rowsOf(props, model).visible.length === 0 &&
        model.discovery?.offline !== true;
      return [
        connectDiscoverySubscription("cloud-discovery", (discovery) =>
          CloudEnvironmentConnectRowsMessage.ReceivedDiscovery({ discovery }),
        ),
        relayManagedSubscription("cloud-relay-managed", (ids) =>
          CloudEnvironmentConnectRowsMessage.ReceivedRelayManaged({ ids: [...ids] }),
        ),
        Subscription.make(
          "cloud-environments",
          Stream.unwrap(
            Effect.map(Effect.service(Environments.Environments), (environments) =>
              environments.entries.pipe(
                Stream.map((entries) =>
                  CloudEnvironmentConnectRowsMessage.ChangedEnvironments({
                    environments: [...entries],
                  }),
                ),
              ),
            ),
          ),
        ),
        // A single row belongs to a view that already listed the machines; listing again empties it.
        (props.only ?? null) === null
          ? Subscription.make(
              "cloud-discover-on-mount",
              Stream.unwrap(
                Effect.map(Effect.service(T3Connect.T3Connect), (connect) =>
                  Stream.fromEffect(
                    Effect.as(
                      connect.refreshDiscovery,
                      CloudEnvironmentConnectRowsMessage.CompletedMountDiscovery(),
                    ),
                  ),
                ),
              ),
            )
          : null,
        // Discovery clears its list on refresh, so it polls only until a machine appears.
        pollWhileEmpty &&
          Subscription.make(
            "cloud-discovery-poll",
            Stream.fromSchedule(Schedule.spaced(EMPTY_REFRESH_INTERVAL)).pipe(
              Stream.map(() => CloudEnvironmentConnectRowsMessage.PolledEmpty()),
            ),
          ),
        pollWhileEmpty &&
          HtmlSubscription.onWindow("focus", CloudEnvironmentConnectRowsMessage.PolledEmpty()),
        pollWhileEmpty &&
          HtmlSubscription.onVisibility((visible) =>
            CloudEnvironmentConnectRowsMessage.ChangedVisibility({ visible }),
          ),
      ];
    },
    update: {
      ReceivedDiscovery: ($, { discovery }) => $.evolve({ discovery }),
      CompletedMountDiscovery: ($) => $.evolve({ discoveryReady: true }),
      PolledEmpty: ($) => {
        const discovery = $.model.discovery;
        if (discovery?.refreshing === true || discovery?.offline === true) return $.model;
        if (!$.model.visible) return $.model;
        return $.run(RefreshRelayDiscovery.make());
      },
      ChangedVisibility: ($, { visible }) => {
        const shown = visible && !$.model.visible;
        const step = $.evolve({ visible });
        const discovery = $.model.discovery;
        return shown && discovery?.refreshing !== true && discovery?.offline !== true
          ? step.run(RefreshRelayDiscovery.make())
          : step;
      },
      ReceivedRelayManaged: ($, { ids }) => $.evolve({ relayManaged: ids }),
      ChangedEnvironments: ($, { environments }) => $.evolve({ environments }),
      PressedAddMachine: ($, { environmentId, label }) => {
        const machine = $.model.discovery?.machines.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (machine?.compatibilityError != null || $.model.connecting.length > 0) return $.model;
        const routeOnly = $.model.environments.some(
          (env) => !env.primary && env.environmentId === environmentId,
        );
        return $.evolve({ connecting: (ids) => [...ids, environmentId] }).run(
          ConnectRelayEnvironment.make({ environmentId, label }).pipe(
            Command.map((outcome) =>
              CloudEnvironmentConnectRowsMessage.CompletedAddMachine({
                environmentId,
                label,
                routeOnly,
                outcome,
              }),
            ),
          ),
        );
      },
      CompletedAddMachine: ($, { environmentId, label, routeOnly, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        const done = $.evolve({ connecting: (ids) => ids.filter((id) => id !== environmentId) });
        if (outcome.error === null) {
          return done.send(
            Toast.Owner,
            Toast.add({
              id: `cloud-connect:${environmentId}`,
              variant: "success",
              title: routeOnly ? m(msg("T3 Connect route added")) : m(msg("Environment added")),
              description: routeOnly
                ? m(
                    msg`${{ environment: label }} falls back to T3 Connect when its other routes are unreachable.`,
                  )
                : m(msg`Connecting to ${{ environment: label }} through T3 Connect.`),
            }),
          );
        }
        const message = resolveMarkedText(outcome.error, m);
        return done.send(
          Toast.Owner,
          Toast.add({
            id: `cloud-connect:${environmentId}`,
            variant: "error",
            title: m(msg("Could not connect environment")),
            description:
              outcome.traceId === null
                ? message
                : m(msg`${{ message }} Trace ID: ${{ traceId: outcome.traceId }}`),
          }),
        );
      },
      PressedTryAgain: ($) => $.run(RefreshRelayDiscovery.make()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const props = h.props;
      const only = props.only ?? null;
      const discovery = model.discovery;
      const { savedById, savedWithoutRelay, visible, standalone } = rowsOf(props, model);
      const polling = props.refreshWhileEmpty === true;
      if (
        !polling &&
        standalone &&
        visible.length === 0 &&
        discovery !== null &&
        discovery.refreshing &&
        discovery.machines.length === 0
      ) {
        return RowsSkeleton(h);
      }
      if (standalone && visible.length === 0) {
        const problem =
          discovery === null
            ? null
            : discovery.offline
              ? m(msg("You appear to be offline."))
              : discovery.error === null
                ? null
                : resolveMarkedText(discovery.error, m);
        if (problem !== null && discovery !== null && !discovery.refreshing) {
          return h.div.class(ITEM_ROW).children(
            h.p
              .class("text-sm font-medium text-destructive")
              .children(m(msg("Could not load T3 Connect environments"))),
            h.p.class("mt-1 text-xs text-muted-foreground").children(problem),
            Button(h, {
              size: "sm",
              variant: "outline",
              onPress: CloudEnvironmentConnectRowsMessage.PressedTryAgain(),
            })
              .class("mt-3")
              .children(m(msg("Try again"))),
          );
        }
        // Polling skips the skeleton, but "none published" is false until the first list returns.
        if (polling && only === null && !model.discoveryReady) return RowsSkeleton(h);
        const empty = only === null ? EmptyRows(h, props.empty ?? "none", m) : null;
        return empty ?? h.div.class("hidden");
      }
      return h.div.class(ROWS).children(
        visible.map((machine) => {
          const id = machine.environmentId;
          const savedEnv = savedById.get(id) ?? null;
          const compatibility =
            machine.compatibilityError === null
              ? null
              : resolveMarkedText(machine.compatibilityError, m);
          const unsupported = compatibility !== null;
          const savedConnection = unsupported
            ? {
                buttonLabel: m(msg("Client not supported")),
                statusText: compatibility,
                tone: "idle" as const,
              }
            : savedEnv === null
              ? null
              : presentSavedCloudConnection(savedEnv, m);
          const offlineReason =
            machine.availability === "offline" && machine.offlineReason !== null
              ? relayOfflineReasonMessage({ offlineReason: machine.offlineReason }, m)
              : null;
          const machineError = machine.error === null ? null : resolveMarkedText(machine.error, m);
          const notAdded = savedWithoutRelay.has(id)
            ? m(msg("Saved without T3 Connect"))
            : m(msg("Not added"));
          const statusText =
            unsupported && savedEnv === null
              ? `T3 Connect · ${notAdded} · ${m(msg("Client not supported"))}`
              : offlineReason !== null
                ? offlineReason
                : savedConnection
                  ? savedConnection.statusText
                  : machine.availability === "online"
                    ? `T3 Connect · ${notAdded} · ${m(msg("Relay online"))}`
                    : machine.availability === "offline"
                      ? `T3 Connect · ${notAdded} · ${m(msg("Relay offline"))}`
                      : machine.availability === "checking"
                        ? `T3 Connect · ${notAdded} · ${m(msg("Checking relay status…"))}`
                        : (machineError ??
                          `T3 Connect · ${notAdded} · ${m(msg("Relay status unavailable"))}`);
          const dotTooltip =
            compatibility ??
            offlineReason ??
            (savedConnection
              ? savedConnection.statusText
              : machine.availability === "online"
                ? m(msg("Relay online"))
                : machine.availability === "offline"
                  ? m(msg("Relay offline"))
                  : machine.availability === "checking"
                    ? m(msg("Checking relay status"))
                    : (machineError ?? m(msg("Relay status unavailable"))));
          const statusTone =
            savedConnection?.tone === "error" ||
            (savedConnection?.tone === "connecting" && savedEnv?.error) ||
            (savedConnection === null && machine.availability === "error")
              ? "text-destructive"
              : "text-muted-foreground";
          const connecting = model.connecting.includes(id);
          const action =
            unsupported && savedEnv === null
              ? Tooltip.Trigger(h, {
                  key: `unsupported:${id}`,
                  label: compatibility ?? m(msg("Client not supported")),
                  render: (trigger) =>
                    Button(h, {
                      size: "sm",
                      disabled: true,
                      focusableWhenDisabled: true,
                      element: trigger(h.button),
                    }).children(m(msg({ context: "verb, adds an environment" })`Add`)),
                })
              : savedConnection
                ? Button(h, { size: "sm", variant: "outline", disabled: true }).children(
                    savedConnection.buttonLabel,
                  )
                : Button(h, {
                    size: "sm",
                    disabled: model.connecting.length > 0,
                    onPress: CloudEnvironmentConnectRowsMessage.PressedAddMachine({
                      environmentId: id,
                      label: machine.label,
                    }),
                  }).children(
                    connecting
                      ? m(msg("Adding…"))
                      : savedWithoutRelay.has(id)
                        ? m(msg("Add route"))
                        : m(msg({ context: "verb, adds an environment" })`Add`),
                  );
          return h.div
            .key(id)
            .class(ITEM_ROW)
            .children(
              h.div
                .class(ITEM_ROW_INNER)
                .children(
                  h.div
                    .class("min-w-0")
                    .children(
                      h.div
                        .class("flex items-center gap-2")
                        .children(
                          StatusDot(
                            h,
                            `dot:${id}`,
                            savedConnection
                              ? toneDot[savedConnection.tone]
                              : availabilityDot(machine.availability),
                            dotTooltip,
                          ),
                          MachineIcon(h, machine.machine).attr(
                            "class",
                            "size-4 shrink-0 text-muted-foreground",
                          ),
                          h.p
                            .attr("dir", "auto")
                            .class("truncate text-sm font-medium")
                            .children(machine.label),
                        ),
                      h.p.class("mt-1 truncate text-xs", statusTone).children(statusText),
                    ),
                  action,
                ),
            );
        }),
      );
    },
  })
  .pipe(Component.provide([ConnectRelayEnvironment.layer, RefreshRelayDiscovery.layer]));
