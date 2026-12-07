import { Command, Component, Query, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import { serverUpdateFailureText } from "@t3tools/client-runtime/state/server";
import { crossesReleaseTrack } from "@t3tools/shared/cliRelease";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { CircleAlert, Download } from "lucide";
import { msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  autoBalanceUpdateMachines,
  BannerMachine,
  BannerMachineInput,
  DismissedUpdateFailures,
  StoredVersionMismatchDismissals,
} from "../../domain/updates/versionSkew.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { UpdateFleet } from "../../services/desktop/UpdateFleet.ts";
import {
  Button,
  ConfirmDialog,
  inlineButtonClass,
  LucideIcon,
  Popover,
  Toast,
} from "../../ui/index.ts";
import { CLIENT_VERSION, ServerUpdateAction } from "../settings/connections/ServerUpdate.ts";
import { BannerAttachment, NoticeCard } from "./ComposerBanner.ts";

// apps/web's useAutoBalanceUpdateBanner: while load balancing picks a new thread's machine, one
// notice for every machine of the project whose server is behind this client or mid-update.

// Marks a client-runtime message so the view resolves it in its own locale.
const keepMarked = ((message: string | null | undefined) => message) as M;

/** Every registered machine's server version and update state, from the update fleet. */
export class LiveUpdateMachines extends Query.StreamService<LiveUpdateMachines>()(
  "composer/LiveUpdateMachines",
  { args: {}, success: Schema.Array(BannerMachineInput) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return () =>
        fleet.machines.pipe(
          Stream.map((machines) =>
            machines.map((machine): BannerMachineInput => {
              const config = machine.serverConfig;
              const state = machine.updateState;
              return {
                environmentId: machine.environmentId,
                label: machine.label,
                serverVersion: config?.environment.serverVersion ?? null,
                selfUpdate: config?.environment.capabilities.serverSelfUpdate ?? null,
                installation: config?.environment.capabilities.serverInstallation ?? null,
                desktopAppUpdate: config?.environment.capabilities.desktopAppUpdate === true,
                connected: machine.connected,
                canMaintain: machine.canMaintain,
                managedPolicy: config?.managedPolicy ?? null,
                state:
                  state.status === "idle"
                    ? { status: "idle" }
                    : state.status === "running"
                      ? {
                          status: "running",
                          stage: state.stage,
                          targetVersion: state.targetVersion,
                        }
                      : {
                          status: "failed",
                          targetVersion: state.targetVersion,
                          message: serverUpdateFailureText(state, keepMarked),
                        },
              };
            }),
          ),
        );
    }),
  );
}

/** The machines the notice lists for `environmentIds`, given what this device dismissed. */
export const visibleUpdateMachines = (
  machines: ReadonlyArray<BannerMachineInput>,
  environmentIds: ReadonlyArray<EnvironmentId>,
  dismissed: {
    readonly failures: ReadonlyArray<string>;
    readonly mismatches: { readonly keys: ReadonlyArray<string> };
  },
) =>
  autoBalanceUpdateMachines(machines, environmentIds, CLIENT_VERSION, {
    session: dismissed.failures,
    stored: dismissed.mismatches.keys,
  });

/** apps/web's ServerUpdatesAction eligibility, with useServerUpdate's policy refusal apart. */
const eligible = (machine: BannerMachine) =>
  machine.selfUpdate !== null &&
  (machine.selfUpdate !== "desktop-managed" || machine.desktopAppUpdate) &&
  !(
    machine.serverVersion !== null &&
    crossesReleaseTrack(machine.serverVersion, machine.targetVersion)
  );

const UpdateOutcome = Schema.Struct({
  environmentId: EnvironmentId,
  serverLabel: Schema.String,
  desktop: Schema.Boolean,
  targetVersion: Schema.String,
  result: Schema.Union([
    Schema.TaggedStruct("Updated", {}),
    Schema.TaggedStruct("Skipped", {}),
    Schema.TaggedStruct("Failed", { message: Schema.String }),
  ]),
});

class UpdateServers extends Command.Service<UpdateServers>()("composer/UpdateServers", {
  args: { machines: Schema.Array(BannerMachine), locale: Schema.String },
  success: Schema.Array(UpdateOutcome),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ machines, locale }) => {
        const m = messagesFor(locale);
        return Effect.forEach(
          machines,
          (machine): Effect.Effect<typeof UpdateOutcome.Type> => {
            // apps/web names each machine by its environment label here.
            const serverLabel = machine.label;
            const base = {
              environmentId: machine.environmentId,
              serverLabel,
              desktop: machine.selfUpdate === "desktop-managed",
              targetVersion: machine.targetVersion,
            };
            const denial = managedUpdatesDenial(machine.managedPolicy ?? undefined, m);
            if (denial !== undefined) {
              return Effect.succeed({
                ...base,
                result: { _tag: "Failed" as const, message: denial },
              });
            }
            if (!machine.canMaintain) {
              return Effect.succeed({ ...base, result: { _tag: "Skipped" as const } });
            }
            return fleet
              .updateServer(
                {
                  environmentId: machine.environmentId,
                  serverLabel,
                  selfUpdate: machine.selfUpdate,
                  installation: machine.installation ?? undefined,
                  desktopAppUpdate: machine.desktopAppUpdate,
                  targetVersion: machine.targetVersion,
                },
                m,
              )
              .pipe(
                Effect.map((outcome) => ({
                  ...base,
                  result:
                    outcome.status === "failed"
                      ? { _tag: "Failed" as const, message: outcome.message }
                      : outcome.status === "updated"
                        ? { _tag: "Updated" as const }
                        : { _tag: "Skipped" as const },
                })),
              );
          },
          { concurrency: "unbounded" },
        );
      };
    }),
  );
}

export const AutoBalanceUpdateBannerProps = Schema.Struct({
  /** The project's machines, in the order the notice lists them. */
  environmentIds: Schema.Array(EnvironmentId),
});

const BannerMessage = UiSchema.TaggedEnum({
  RequestedOpen: {},
  RequestedClose: {},
  PressedUpdate: {},
  ConfirmedDesktopUpdate: {},
  CancelledDesktopUpdate: {},
  CompletedUpdates: { outcomes: Schema.Array(UpdateOutcome) },
  PressedDismiss: {},
});
type BannerMsg = typeof BannerMessage.Type;

const STAGE_LABELS = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
} as const;

const titleOf = (m: M, machines: ReadonlyArray<BannerMachine>) => {
  const running = machines.filter((machine) => machine.state.status === "running").length;
  const failed = machines.filter((machine) => machine.state.status === "failed").length;
  const count = running || failed || machines.length;
  return running
    ? m(
        msg`${plural(
          { count },
          {
            one: part`Updating ${{ count }} machine`,
            other: part`Updating ${{ count }} machines`,
          },
        )}`,
      )
    : failed
      ? m(
          msg`${plural(
            { count },
            {
              one: part`Could not update ${{ count }} machine`,
              other: part`Could not update ${{ count }} machines`,
            },
          )}`,
        )
      : m(
          msg`${plural(
            { count },
            {
              one: part`Update available for ${{ count }} machine`,
              other: part`Update available for ${{ count }} machines`,
            },
          )}`,
        );
};

const updateTargets = (machines: ReadonlyArray<BannerMachine>) =>
  machines.filter(
    (machine) => machine.connected && machine.remoteUpdate && machine.state.status !== "running",
  );

const machineDetail = (h: Html.H<BannerMsg>, m: M, machine: BannerMachine) => {
  const { state } = machine;
  const detail =
    state.status === "running"
      ? h.div
          .class("mt-1 flex items-center gap-2 text-xs font-medium text-foreground")
          .children(
            h.span
              .attr("aria-hidden", "true")
              .class("size-1.5 shrink-0 rounded-full bg-foreground"),
            h.span.children(m(STAGE_LABELS[state.stage])),
          )
      : state.status === "failed"
        ? h.div
            .attr("role", "alert")
            .class("mt-1 flex min-w-0 items-center gap-2 text-xs text-destructive")
            .children(
              h.span
                .attr("aria-hidden", "true")
                .class("size-1.5 shrink-0 rounded-full bg-destructive"),
              h.span.class("min-w-0 truncate").children(m(state.message)),
            )
        : !machine.remoteUpdate
          ? h.span.class("contents").children(
              h.div.class("text-muted-foreground").children(m(msg("Manual update required"))),
              ServerUpdateAction(h, {
                key: `update:${machine.environmentId}`,
                props: {
                  environmentId: machine.environmentId,
                  label: machine.label,
                  appearance: "button",
                },
              }),
            )
          : h.div
              .class("text-muted-foreground")
              .children(
                machine.connected
                  ? m(msg`Ready to update to ${{ version: machine.targetVersion }}`)
                  : m(msg("Reconnect this machine to update")),
              );
  return h.div
    .key(machine.environmentId)
    .class("space-y-1")
    .children(h.div.class("font-medium").children(machine.label), detail);
};

interface BannerReads {
  readonly props: typeof AutoBalanceUpdateBannerProps.Type;
  readonly reads: {
    readonly failures: ReadonlyArray<string>;
    readonly mismatches: { readonly keys: ReadonlyArray<string> };
  };
  readonly queries: {
    readonly machines: AsyncResult.AsyncResult<ReadonlyArray<BannerMachineInput>, unknown>;
  };
}

const machinesOf = ({ props, reads, queries }: BannerReads) =>
  visibleUpdateMachines(
    Option.getOrElse(AsyncResult.value(queries.machines), () => []),
    props.environmentIds,
    reads,
  );

/** apps/web's auto-balance update notice, drawn as one composer banner card. */
export const AutoBalanceUpdateBanner = Html.component({
  name: "AutoBalanceUpdateBanner",
  props: AutoBalanceUpdateBannerProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    confirming: Schema.Boolean,
    pending: Schema.Boolean,
  }),
  message: BannerMessage,
  reads: {
    i18n: I18n,
    failures: DismissedUpdateFailures,
    mismatches: StoredVersionMismatchDismissals,
  },
  queries: { machines: { query: LiveUpdateMachines, args: () => ({}), restore: false } },
})
  .make({
    init: () => ({ open: false, confirming: false, pending: false }),
    update: {
      RequestedOpen: ($) => $.evolve({ open: true }),
      RequestedClose: ($) => $.evolve({ open: false }),
      PressedUpdate: ($) => {
        if ($.model.pending) return $.evolve({});
        const targets = updateTargets(machinesOf($)).filter(eligible);
        if (targets.length === 0) return $.evolve({});
        // A desktop-managed server's app closes and relaunches, so apps/web asks first.
        return targets.some((machine) => machine.selfUpdate === "desktop-managed")
          ? $.evolve({ confirming: true })
          : $.evolve({ pending: true }).run(
              UpdateServers.make({ machines: targets, locale: $.reads.i18n.locale }).pipe(
                Command.map((outcomes) => BannerMessage.CompletedUpdates({ outcomes })),
              ),
            );
      },
      ConfirmedDesktopUpdate: ($) => {
        const targets = updateTargets(machinesOf($)).filter(eligible);
        return $.model.pending || targets.length === 0
          ? $.evolve({ confirming: false })
          : $.evolve({ confirming: false, pending: true }).run(
              UpdateServers.make({ machines: targets, locale: $.reads.i18n.locale }).pipe(
                Command.map((outcomes) => BannerMessage.CompletedUpdates({ outcomes })),
              ),
            );
      },
      CancelledDesktopUpdate: ($) => $.evolve({ confirming: false }),
      CompletedUpdates: ($, { outcomes }) => {
        const m = messagesFor($.reads.i18n.locale);
        const toasts = outcomes.flatMap((outcome) => {
          const { serverLabel } = outcome;
          if (outcome.result._tag === "Skipped") return [];
          return [
            Toast.add(
              outcome.result._tag === "Failed"
                ? {
                    id: `server-update:${outcome.environmentId}`,
                    variant: "error",
                    title: m(msg`${{ serverLabel }} update failed`),
                    description: outcome.result.message,
                  }
                : {
                    id: `server-update:${outcome.environmentId}`,
                    variant: "success",
                    title: m(msg`${{ serverLabel }} updated`),
                    description: outcome.desktop
                      ? m(msg`Desktop app relaunched on ${{ version: outcome.targetVersion }}.`)
                      : m(msg`Reconnected on t3@${{ version: outcome.targetVersion }}.`),
                  },
            ),
          ];
        });
        const done = $.evolve({ pending: false });
        const [first, ...rest] = toasts;
        return first === undefined
          ? done
          : rest.reduce(
              (step, toast) => step.send(Toast.Owner, toast),
              done.send(Toast.Owner, first),
            );
      },
      PressedDismiss: ($) => {
        const machines = machinesOf($);
        const failures = machines.flatMap((machine) =>
          machine.state.status === "failed" && machine.sessionKey !== null
            ? [machine.sessionKey]
            : [],
        );
        const mismatches = machines.flatMap((machine) =>
          machine.dismissKey !== null && !$.reads.mismatches.keys.includes(machine.dismissKey)
            ? [machine.dismissKey]
            : [],
        );
        return $.evolve({ open: false })
          .run(DismissedUpdateFailures.set([...$.reads.failures, ...failures]))
          .run(
            StoredVersionMismatchDismissals.set({
              keys: [...$.reads.mismatches.keys, ...mismatches],
            }),
          );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const machines = machinesOf(h);
      // Not a stack card while there is nothing to say, so the cards around it join as usual.
      if (machines.length === 0) return h.span.class("hidden");
      const running = machines.filter((machine) => machine.state.status === "running").length;
      const failed = machines.filter((machine) => machine.state.status === "failed").length;
      const manual = machines.filter((machine) => !machine.remoteUpdate).length;
      const targets = updateTargets(machines);
      const title = titleOf(m, machines);
      const desktopTargets = targets
        .filter(eligible)
        .filter((machine) => machine.selfUpdate === "desktop-managed");
      return BannerAttachment(
        h,
        "auto-balance-server-updates",
        h.span.class("contents").children(
          NoticeCard(h, {
            id: "auto-balance-server-updates",
            variant: failed ? "error" : "default",
            group: "environment",
            icon: failed
              ? LucideIcon(h, CircleAlert, { size: 12 }).attr("class", "text-error")
              : LucideIcon(h, Download, { size: 12 }),
            title: Popover.Root(h, {
              key: "auto-balance-machines",
              props: { open: model.open, side: "top", align: "start" },
              onEmit: Popover.events(h, {
                onOpen: () => (model.open ? undefined : BannerMessage.RequestedOpen()),
                onClose: () => BannerMessage.RequestedClose(),
              }),
              view: (popover) =>
                h.span.class("contents").children(
                  popover
                    .trigger({
                      element: h.button
                        .attr("type", "button")
                        .attr("data-slot", "inline-button")
                        .class(inlineButtonClass(), "max-w-full"),
                    })
                    .attr("aria-label", m(msg`${{ title }}. View machines`))
                    .children(h.span.class("min-w-0 truncate").children(title)),
                  Popover.Content(h, popover, {
                    popupClass: "w-80",
                    children: [
                      h.div
                        .class("space-y-3 text-xs")
                        .children(...machines.map((machine) => machineDetail(h, m, machine))),
                    ],
                  }),
                ),
            }),
            ...(manual > 0
              ? {
                  description: m(
                    msg`${plural(
                      { manual },
                      {
                        one: part`${{ manual }} needs a manual update`,
                        other: part`${{ manual }} need a manual update`,
                      },
                    )}`,
                  ),
                }
              : {}),
            ...(running === 0 && targets.length > 0
              ? {
                  actions: [
                    Button(h, {
                      size: "xs",
                      variant: "ghost",
                      disabled: model.pending || targets.filter(eligible).length === 0,
                      onPress: BannerMessage.PressedUpdate(),
                    }).children(
                      failed > 0
                        ? m(msg({ context: "verb, retries the server updates" })`Retry`)
                        : targets.length === machines.length
                          ? m(msg("Update all"))
                          : m(
                              msg`${plural(
                                { count: targets.length },
                                {
                                  one: part`Update ${{ count: targets.length }} machine`,
                                  other: part`Update ${{ count: targets.length }} machines`,
                                },
                              )}`,
                            ),
                    ),
                  ],
                }
              : {}),
            ...(running
              ? {}
              : {
                  dismiss: {
                    label: m(msg("Dismiss update notice")),
                    message: BannerMessage.PressedDismiss(),
                  },
                }),
          }),
          ConfirmDialog.Root(h, {
            key: "auto-balance-update-confirm",
            m,
            state: model.confirming
              ? {
                  open: true,
                  question: {
                    title: m(
                      msg`Update the T3 Code desktop apps on ${{ servers: desktopTargets.map((machine) => machine.label).join(", ") }}? They will close and relaunch on those machines.`,
                    ),
                  },
                }
              : null,
            onConfirm: BannerMessage.ConfirmedDesktopUpdate(),
            onCancel: BannerMessage.CancelledDesktopUpdate(),
          }),
        ),
      );
    },
  })
  .pipe(Component.provide([UpdateServers.layer, LiveUpdateMachines.layer]));
