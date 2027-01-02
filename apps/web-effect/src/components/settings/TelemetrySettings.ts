import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  fullTelemetryTargets,
  initialRaiseSelection,
  OFF_CONFIRMATION,
  planTelemetryChange,
  reviewedRaises,
  telemetryChangeStep,
  TIER_DESCRIPTIONS,
  TIER_LABELS,
  TIERS,
  type TelemetryHost,
} from "@t3tools/client-runtime/telemetry-fleet";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerTelemetryStatus } from "@t3tools/contracts/server";
import { TelemetryTier } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, type M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { TelemetryFleet, type TelemetryFleetState } from "../../services/TelemetryFleet.ts";
import { Button, Checkbox, Dialog, Settings } from "../../ui/index.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { SettingsSelect } from "./DataSelect.ts";

// Port of apps/web/src/components/settings/TelemetrySettings.tsx: this device's telemetry level,
// and the hosts it reaches.

const PRIVACY_POLICY_URL = "https://t3.codes/privacy-policy";

const Host = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  state: Schema.Literals(["editable", "locked", "read_only", "offline", "unsupported"]),
  choice: Schema.optional(
    Schema.Struct({ tier: TelemetryTier, updatedAt: Schema.optional(Schema.String) }),
  ),
  status: Schema.optional(ServerTelemetryStatus),
});

const FleetState = Schema.Struct({
  local: Schema.NullOr(TelemetryTier),
  unreadable: Schema.Boolean,
  unsavedReduction: Schema.Boolean,
  lock: Schema.NullOr(Schema.Struct({ ...Host.fields, status: ServerTelemetryStatus })),
  hosts: Schema.Array(Host),
});

const Outcome = Schema.Struct({
  localSaved: Schema.Boolean,
  /** The hosts that did not take the change. */
  failed: Schema.Array(Schema.String),
});

const TelemetrySettingsMessage = UiSchema.TaggedEnum({
  ReceivedFleet: { state: FleetState },
  ChoseTier: { tier: TelemetryTier },
  ToggledRaise: { environmentId: EnvironmentId, checked: Schema.Boolean },
  PressedConfirm: {},
  CancelledChange: {},
  FinishedChange: { outcome: Outcome },
});
type Msg = typeof TelemetrySettingsMessage.Type;

class ApplyTelemetryTier extends Command.Service<ApplyTelemetryTier>()(
  "settings/ApplyTelemetryTier",
  {
    args: { tier: TelemetryTier, selected: Schema.Array(EnvironmentId) },
    success: TelemetrySettingsMessage,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* TelemetryFleet;
      return ({ tier, selected }) =>
        fleet.apply(tier, new Set(selected)).pipe(
          Effect.map((result) =>
            TelemetrySettingsMessage.FinishedChange({
              outcome: {
                localSaved: result.localSaved,
                failed: result.failed.map((host) => host.label),
              },
            }),
          ),
        );
    }),
  );
}

/** Why a host keeps its level, in a few words. */
export function hostNote(
  host: {
    readonly state: TelemetryHost["state"];
    readonly status?:
      | { readonly lockDetail?: string | undefined; readonly paused?: boolean | undefined }
      | undefined;
  },
  m: M,
): string | null {
  switch (host.state) {
    case "locked":
      return host.status?.lockDetail === undefined
        ? m(msg("Locked"))
        : m(msg`Locked by ${{ source: host.status.lockDetail }}`);
    case "read_only":
      return m(msg("Read-only"));
    case "offline":
      return m(msg("Offline"));
    case "unsupported":
      return m(msg("Older version"));
    case "editable":
      return host.status?.paused ? m(msg("Paused until its login shell answers")) : null;
  }
}

/** The level shown: a lock on this device's own computer, else this device's choice. */
const shownTier = (state: TelemetryFleetState | null): TelemetryTier | null =>
  state === null
    ? null
    : (state.lock?.status.effectiveTier ??
      state.local ??
      // Settings that cannot be read send nothing. The control shows Off and stays usable, so
      // the user can still lower their hosts.
      (state.unreadable ? "off" : null));

const failedNames = (outcome: typeof Outcome.Type, m: M) => [
  ...(outcome.localSaved ? [] : [m(msg("this device"))]),
  ...outcome.failed,
];

function HostList(h: Html.H<Msg>, hosts: ReadonlyArray<TelemetryHost>, m: M) {
  return h.ul.class("w-full text-xs").children(
    ...hosts.map((host) =>
      h.li
        .key(host.environmentId)
        .class("flex items-baseline gap-3 py-0.5")
        .children(
          h.span.class("min-w-0 flex-1 truncate text-foreground").children(host.label),
          h.span.class("shrink-0 text-muted-foreground").children(hostNote(host, m)),
          h.span
            .class("w-14 shrink-0 text-end text-foreground")
            .children(host.status === undefined ? null : m(TIER_LABELS[host.status.effectiveTier])),
        ),
    ),
  );
}

/**
 * Confirms a change before it applies: turning telemetry off, a Minimal that sends more, or a
 * Full that turns on a host that is Off. A host the change would raise is listed with a
 * checkbox, and only the checked ones follow it.
 */
function ChangeDialog(
  h: Html.H<Msg>,
  options: {
    readonly tier: TelemetryTier;
    readonly selected: ReadonlySet<EnvironmentId>;
    readonly saving: boolean;
    readonly state: TelemetryFleetState;
    readonly m: M;
  },
) {
  const { tier, selected, saving, state, m } = options;
  const raised = reviewedRaises(tier, state.hosts);
  const plan = planTelemetryChange(tier, state.hosts, selected);
  const applied = [
    ...(state.local === tier && !state.unsavedReduction ? [] : [m(msg("this device"))]),
    ...plan.writes.map(({ host }) => host.label),
  ].join(", ");
  const unchanged = plan.unchanged
    .filter(({ host, reason }) => reason !== "same" && !raised.includes(host))
    .map(({ host }) => {
      const why = hostNote(host, m);
      return why === null ? host.label : `${host.label} (${why})`;
    })
    .join(", ");
  const level = m(TIER_LABELS[tier]);
  return Dialog.AlertRoot(h, {
    key: "telemetry-change",
    props: { open: true },
    onEmit: Dialog.events(h, {
      onClose: () => (saving ? undefined : TelemetrySettingsMessage.CancelledChange()),
    }),
    view: (dialog) =>
      Dialog.AlertContent(h, dialog, {
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              tier === "off" ? m(msg("Turn telemetry off?")) : m(msg`Use ${{ level }} telemetry?`),
            ),
            Dialog.Description(h, dialog).children(
              m(tier === "off" ? OFF_CONFIRMATION : TIER_DESCRIPTIONS[tier]),
            ),
          ),
          h.div.class("flex flex-col gap-3 px-6 pb-4 text-sm").children(
            raised.length > 0
              ? h.fieldset.children(
                  h.legend
                    .class("pb-1 text-xs text-muted-foreground")
                    .children(m(msg("Also send more from"))),
                  ...raised.map((host) =>
                    h.label
                      .key(host.environmentId)
                      .class("flex cursor-pointer items-center gap-2.5 py-1")
                      .children(
                        Checkbox(h, {
                          key: `raise:${host.environmentId}`,
                          checked: selected.has(host.environmentId),
                          disabled: saving,
                          label: host.label,
                          onCheckedChange: (checked) =>
                            TelemetrySettingsMessage.ToggledRaise({
                              environmentId: host.environmentId,
                              checked,
                            }),
                        }),
                        h.span.class("min-w-0 flex-1 truncate").children(host.label),
                        h.span
                          .class("shrink-0 text-xs text-muted-foreground")
                          .children(hostNote(host, m)),
                      ),
                  ),
                )
              : null,
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                applied === "" ? null : m(msg`Applies to: ${{ names: applied }}.`),
                unchanged === "" ? null : ` ${m(msg`Not changed: ${{ names: unchanged }}.`)}`,
              ),
          ),
          Dialog.Footer(h).children(
            Button(h, {
              variant: "outline",
              disabled: saving,
              onPress: TelemetrySettingsMessage.CancelledChange(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              disabled: saving,
              onPress: TelemetrySettingsMessage.PressedConfirm(),
            }).children(tier === "off" ? m(msg("Turn off")) : m(msg`Use ${{ level }}`)),
          ),
        ],
      }),
  });
}

/** The telemetry level of this device and the hosts it reaches. */
export const TelemetrySettings = Html.component({
  name: "TelemetrySettings",
  model: Schema.Struct({
    fleet: Schema.NullOr(FleetState),
    /** A change waiting on the dialog, with the raised hosts checked in it. */
    confirming: Schema.NullOr(
      Schema.Struct({ tier: TelemetryTier, selected: Schema.Array(EnvironmentId) }),
    ),
    saving: Schema.Boolean,
    outcome: Schema.NullOr(Outcome),
  }),
  message: TelemetrySettingsMessage,
  reads: { i18n: I18n },
  // A dialog open when the page left history doesn't come back with it.
  restore: (model) => ({ ...model, confirming: null, saving: false }),
})
  .make({
    init: () => ({ fleet: null, confirming: null, saving: false, outcome: null }),
    subscriptions: () => [
      Subscription.make(
        "telemetry-fleet",
        Stream.unwrap(
          Effect.map(TelemetryFleet, (fleet) =>
            fleet.state.pipe(
              Stream.map((state) => TelemetrySettingsMessage.ReceivedFleet({ state })),
            ),
          ),
        ),
      ),
    ],
    update: {
      ReceivedFleet: ($, { state }) => $.evolve({ fleet: state }),
      ChoseTier: ($, { tier }) => {
        const state = $.model.fleet;
        if (state === null || $.model.saving) return $.model;
        const step = telemetryChangeStep(tier, state.local, state.hosts, state.unsavedReduction);
        if (step === "confirm_off" || step === "review") {
          return $.evolve({
            outcome: null,
            confirming: {
              tier,
              selected: [...initialRaiseSelection(tier, state.local, state.hosts)],
            },
          });
        }
        if (step === "none") return $.evolve({ outcome: null });
        return $.evolve({ outcome: null }).run(
          ApplyTelemetryTier.make({
            tier,
            selected: fullTelemetryTargets(state.hosts).map((host) => host.environmentId),
          }),
        );
      },
      ToggledRaise: ($, { environmentId, checked }) =>
        $.evolve({
          confirming: (confirming) =>
            confirming === null
              ? null
              : {
                  ...confirming,
                  selected: checked
                    ? [...new Set([...confirming.selected, environmentId])]
                    : confirming.selected.filter((id) => id !== environmentId),
                },
        }),
      PressedConfirm: ($) => {
        const confirming = $.model.confirming;
        if (confirming === null || $.model.saving) return $.model;
        return $.evolve({ saving: true }).run(ApplyTelemetryTier.make(confirming));
      },
      CancelledChange: ($) => ($.model.saving ? $.model : $.evolve({ confirming: null })),
      FinishedChange: ($, { outcome }) => $.evolve({ saving: false, confirming: null, outcome }),
    },
    view: (h, { fleet, confirming, saving, outcome }) => {
      const m = messagesFor(h.reads.i18n.locale);
      const tier = shownTier(fleet);
      const lock = fleet?.lock ?? null;
      const failed = outcome === null ? [] : failedNames(outcome, m);
      // Only the computers that are not at this device's level need a line. A paused computer
      // sends nothing yet, so it is listed also at this level.
      const differing = (fleet?.hosts ?? []).filter(
        (host) =>
          host.status !== undefined &&
          (host.status.effectiveTier !== tier || host.status.paused === true),
      );
      // The menu cannot pick the level it shows, so this applies it again: to a computer that
      // still differs, or to this device after a save that failed.
      const canApplyAgain =
        fleet !== null &&
        lock === null &&
        tier !== null &&
        telemetryChangeStep(tier, fleet.local, fleet.hosts, fleet.unsavedReduction) !== "none";
      return Settings.Row(h, {
        id: "telemetry",
        title: settingTitle("telemetry", m),
        description: h.span.children(
          lock !== null
            ? `${hostNote(lock, m)}.`
            : tier === null
              ? m(msg("Loading…"))
              : m(TIER_DESCRIPTIONS[tier]),
          " ",
          h.a
            .class("underline underline-offset-2 hover:text-foreground")
            .attr("href", PRIVACY_POLICY_URL)
            .attr("target", "_blank")
            .attr("rel", "noreferrer noopener")
            .children(m(msg("Learn more"))),
        ),
        control: SettingsSelect(h, {
          key: "telemetry-tier",
          label: m(msg("Telemetry level")),
          value: tier,
          disabled: tier === null || lock !== null,
          options: TIERS.map((candidate) => ({
            value: candidate,
            label: m(TIER_LABELS[candidate]),
          })),
          onChange: (next) => TelemetrySettingsMessage.ChoseTier({ tier: next }),
          width: "w-full sm:w-40",
        }),
        children: [
          failed.length > 0 || differing.length > 0 || canApplyAgain
            ? h.div.class("flex flex-col items-start gap-1 pb-2").children(
                failed.length > 0
                  ? h.p
                      .attr("role", "alert")
                      .class("text-xs text-destructive")
                      .children(m(msg`Not changed: ${{ names: failed.join(", ") }}.`))
                  : null,
                differing.length > 0 ? HostList(h, differing, m) : null,
                canApplyAgain && tier !== null
                  ? Button(h, {
                      variant: "outline",
                      size: "xs",
                      onPress: TelemetrySettingsMessage.ChoseTier({ tier }),
                    }).children(m(msg("Apply everywhere")))
                  : null,
              )
            : null,
          confirming === null || fleet === null
            ? null
            : ChangeDialog(h, {
                tier: confirming.tier,
                selected: new Set(confirming.selected),
                saving,
                state: fleet,
                m,
              }),
        ],
      });
    },
  })
  .pipe(Component.provide([ApplyTelemetryTier.layer]));
