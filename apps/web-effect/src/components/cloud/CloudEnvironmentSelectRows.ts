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

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import { Button, Checkbox, Toast, Tooltip } from "../../ui/index.ts";
import { MachineIcon } from "../settings/AgentsMachineIcon.ts";
import {
  ConnectDiscovery,
  ConnectOutcome,
  ConnectRelayEnvironment,
  connectDiscoverySubscription,
  refreshDiscoveryOnMount,
  type ConnectMachine,
} from "./cloudConnectionCommands.ts";
import { RefreshRelayDiscovery } from "./t3ConnectCommands.ts";

// apps/web's CloudEnvironmentConnectRows in selection mode, as the hosted home's "Run t3 connect"
// step uses it: every machine on the account this client has not saved, polled while it is empty.
// The connection runtime adds compatible machines by itself, which unmounts this screen. A
// checkbox adds one it left out: a machine removed on this device earlier.

// apps/web's EMPTY_DISCOVERY_REFRESH_INTERVAL_MS.
const EMPTY_REFRESH_INTERVAL = "5 seconds";

export const CloudEnvironmentSelectRowsMessage = UiSchema.TaggedEnum({
  ReceivedDiscovery: { discovery: ConnectDiscovery },
  ChangedEnvironments: { environments: Schema.Array(Environments.EnvironmentEntry) },
  ToggledMachine: { environmentId: EnvironmentId, label: Schema.String, checked: Schema.Boolean },
  CompletedAdd: { environmentId: EnvironmentId, label: Schema.String, outcome: ConnectOutcome },
  PolledEmpty: {},
  PressedTryAgain: {},
});
const Msg = CloudEnvironmentSelectRowsMessage;
type Msg = typeof Msg.Type;
type H = Html.H<Msg>;

const Model = Schema.Struct({
  discovery: Schema.NullOr(ConnectDiscovery),
  environments: Schema.Array(Environments.EnvironmentEntry),
  selected: Schema.Array(EnvironmentId),
  connecting: Schema.Array(EnvironmentId),
});
type Model = typeof Model.Type;

// A machine saved by any route is this client's already; selection never adds a relay route.
const visibleMachines = (model: Model) => {
  const saved = new Set<string>(model.environments.map((env) => env.environmentId));
  return (model.discovery?.machines ?? []).filter((machine) => !saved.has(machine.environmentId));
};

export const CloudEnvironmentSelectRows = Html.component({
  name: "CloudEnvironmentSelectRows",
  props: Schema.Struct({}),
  model: Model,
  message: Msg,
  reads: { i18n: I18n },
  restore: (model) => ({ ...model, connecting: [] }),
})
  .make({
    init: () => ({ discovery: null, environments: [], selected: [], connecting: [] }),
    subscriptions: ({ model }) => {
      const pollWhileEmpty =
        visibleMachines(model).length === 0 && model.discovery?.offline !== true;
      return [
        connectDiscoverySubscription("hosted-discovery", (discovery) =>
          Msg.ReceivedDiscovery({ discovery }),
        ),
        Subscription.make(
          "hosted-environments",
          Stream.unwrap(
            Effect.map(Effect.service(Environments.Environments), (environments) =>
              environments.entries.pipe(
                Stream.map((entries) => Msg.ChangedEnvironments({ environments: [...entries] })),
              ),
            ),
          ),
        ),
        refreshDiscoveryOnMount("hosted-discover-on-mount"),
        // Discovery clears its list on refresh, so it polls only until a machine appears.
        pollWhileEmpty &&
          Subscription.make(
            "hosted-discovery-poll",
            Stream.fromSchedule(Schedule.spaced(EMPTY_REFRESH_INTERVAL)).pipe(
              Stream.map(() => Msg.PolledEmpty()),
            ),
          ),
        pollWhileEmpty && HtmlSubscription.onWindow("focus", Msg.PolledEmpty()),
        pollWhileEmpty && HtmlSubscription.onVisibility(Msg.PolledEmpty()),
      ];
    },
    update: {
      ReceivedDiscovery: ($, { discovery }) => $.evolve({ discovery }),
      ChangedEnvironments: ($, { environments }) => $.evolve({ environments }),
      ToggledMachine: ($, { environmentId, label, checked }) => {
        const machine = $.model.discovery?.machines.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (machine === undefined || machine.compatibilityError !== null) return $;
        const step = $.evolve({
          selected: (ids) =>
            checked
              ? [...ids.filter((id) => id !== environmentId), environmentId]
              : ids.filter((id) => id !== environmentId),
        });
        return checked
          ? step
              .evolve({ connecting: (ids) => [...ids, environmentId] })
              .run(addMachine(environmentId, label))
          : step;
      },
      CompletedAdd: ($, { environmentId, label, outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        const done = $.evolve({
          connecting: (ids) => ids.filter((id) => id !== environmentId),
          ...(outcome.error === null
            ? {}
            : { selected: (ids) => ids.filter((id) => id !== environmentId) }),
        });
        if (outcome.error === null) {
          return done.send(
            Toast.Owner,
            Toast.add({
              id: `cloud-connect:${environmentId}`,
              variant: "success",
              title: m(msg("Environment added")),
              description: m(msg`Connecting to ${{ environment: label }} through T3 Connect.`),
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
      PolledEmpty: ($) => {
        const discovery = $.model.discovery;
        if (discovery?.refreshing === true || discovery?.offline === true) return $;
        if (document.visibilityState !== "visible") return $;
        return $.run(RefreshRelayDiscovery.make());
      },
      PressedTryAgain: ($) => $.run(RefreshRelayDiscovery.make()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const discovery = model.discovery;
      const visible = visibleMachines(model);
      if (visible.length === 0) {
        const problem =
          discovery === null
            ? null
            : discovery.offline
              ? m(msg("You appear to be offline."))
              : discovery.error === null
                ? null
                : resolveMarkedText(discovery.error, m);
        if (problem !== null && discovery !== null && !discovery.refreshing) {
          return h.div.children(
            h.p
              .class("text-sm font-medium text-destructive")
              .children(m(msg("Could not load T3 Connect environments"))),
            h.p.class("mt-1 text-xs text-muted-foreground").children(problem),
            Button(h, { size: "sm", variant: "outline", onPress: Msg.PressedTryAgain() })
              .class("mt-3")
              .children(m(msg("Try again"))),
          );
        }
        return h.p
          .class("text-xs text-muted-foreground")
          .children(m(msg("Waiting for your computer…")));
      }
      return h.div
        .class("space-y-1.5")
        .children(visible.map((machine) => row(h, m, model, machine)));
    },
  })
  .pipe(Component.provide([ConnectRelayEnvironment.layer, RefreshRelayDiscovery.layer]));

const addMachine = (environmentId: EnvironmentId, label: string) =>
  ConnectRelayEnvironment.make({ environmentId, label }).pipe(
    Command.map((outcome) => Msg.CompletedAdd({ environmentId, label, outcome })),
  );

const row = (h: H, m: M, model: Model, machine: ConnectMachine) => {
  const id = machine.environmentId;
  const compatibility =
    machine.compatibilityError === null ? null : resolveMarkedText(machine.compatibilityError, m);
  const unsupported = compatibility !== null;
  const connecting = model.connecting.includes(id);
  const offlineReason =
    machine.availability === "offline" && machine.offlineReason !== null
      ? relayOfflineReasonMessage({ offlineReason: machine.offlineReason }, m)
      : null;
  const machineError = machine.error === null ? null : resolveMarkedText(machine.error, m);
  const notAdded = m(msg("Not added"));
  const statusText = unsupported
    ? `T3 Connect · ${notAdded} · ${m(msg("Client not supported"))}`
    : (offlineReason ??
      (machine.availability === "online"
        ? `T3 Connect · ${notAdded} · ${m(msg("Relay online"))}`
        : machine.availability === "offline"
          ? `T3 Connect · ${notAdded} · ${m(msg("Relay offline"))}`
          : machine.availability === "checking"
            ? `T3 Connect · ${notAdded} · ${m(msg("Checking relay status…"))}`
            : (machineError ??
              `T3 Connect · ${notAdded} · ${m(msg("Relay status unavailable"))}`)));
  const shortStatus = connecting
    ? m(msg("Connecting…"))
    : unsupported
      ? m(msg("Client not supported"))
      : machine.availability === "online"
        ? m(msg("Available"))
        : machine.availability === "offline"
          ? m(msg("Offline"))
          : machine.availability === "error"
            ? m(msg("Unavailable"))
            : m(msg("Checking…"));
  return h.label
    .key(id)
    .class(
      "flex cursor-pointer items-center gap-3 rounded-lg border border-border bg-background px-3 py-2.5 has-disabled:cursor-default",
    )
    .children(
      Checkbox(h, {
        key: `select:${id}`,
        checked: !unsupported && model.selected.includes(id),
        disabled: unsupported || connecting,
        onCheckedChange: (checked) =>
          Msg.ToggledMachine({ environmentId: id, label: machine.label, checked }),
      }),
      MachineIcon(h, machine.machine).attr("class", "size-4 shrink-0 text-muted-foreground"),
      h.span
        .class("min-w-0 flex-1")
        .children(
          h.span
            .attr("dir", "auto")
            .class("block truncate text-sm font-medium")
            .children(machine.label),
          compatibility === null
            ? null
            : h.span.class("mt-0.5 block text-xs text-muted-foreground").children(compatibility),
        ),
      Tooltip.Trigger(h, {
        key: `status:${id}`,
        label: compatibility ?? statusText,
        render: (trigger) =>
          trigger(h.button)
            .attr("type", "button")
            .class(
              "max-w-[45%] shrink-0 cursor-help truncate text-xs text-muted-foreground outline-hidden",
            )
            .children(shortStatus),
      }),
    );
};
