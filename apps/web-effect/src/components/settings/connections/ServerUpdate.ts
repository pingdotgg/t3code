import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import type * as View from "effect/ui/View";
import { managedUpdatesDenial } from "@t3tools/client-runtime/contract-labels";
import {
  refusedUpdateReason,
  serverUpdateFailureText,
  splitMoreInfoLink,
} from "@t3tools/client-runtime/state/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ManagedPolicySummary } from "@t3tools/contracts/managedPolicy";
import { ServerInstallation, ServerSelfUpdateCapability } from "@t3tools/contracts/environment";
import { crossesReleaseTrack } from "@t3tools/shared/cliRelease";
import { CircleArrowUp } from "lucide";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { serverIsBehind } from "../../../domain/updates/updateEverything.logic.ts";
import { UpdateFleet } from "../../../services/desktop/UpdateFleet.ts";
import * as SettingsAgentsApi from "../../../services/SettingsAgentsApi.ts";
import { Button, ConfirmDialog, LucideIcon, Toast, Tooltip } from "../../../ui/index.ts";

// apps/web's ServerUpdateAction and ServerUpdateProgress over web-effect's UpdateFleet, which wraps
// client-runtime's runServerUpdate as apps/web's updateServer atom command does.

/** The version this client runs; a server behind it is offered an update to it. */
export const CLIENT_VERSION = (import.meta.env.APP_VERSION as string | undefined) ?? "";

// Marks a client-runtime message so the view resolves it in its own locale.
const keepMarked = ((message: string | null | undefined) => message) as M;

const UpdateStage = Schema.Literals(["downloading", "installing", "resuming"]);

export const ServerUpdateView = Schema.Struct({
  serverVersion: Schema.NullOr(Schema.String),
  selfUpdate: Schema.NullOr(ServerSelfUpdateCapability),
  installation: Schema.NullOr(ServerInstallation),
  desktopAppUpdate: Schema.Boolean,
  canMaintain: Schema.Boolean,
  connected: Schema.Boolean,
  managedPolicy: Schema.NullOr(ManagedPolicySummary),
  /** Why the server refuses this client's version until it restarts; null when it may install. */
  refusal: Schema.NullOr(Schema.String),
  state: Schema.Union([
    Schema.TaggedStruct("Idle", {}),
    Schema.TaggedStruct("Running", { stage: UpdateStage }),
    // `message` may be marked text; resolve it in the view.
    Schema.TaggedStruct("Failed", { message: Schema.String }),
  ]),
});
export type ServerUpdateView = typeof ServerUpdateView.Type;

/** One environment's server update state and what an update needs, from the update fleet. */
export class LiveServerUpdate extends Query.StreamService<LiveServerUpdate>()(
  "settings/connections/LiveServerUpdate",
  { args: { environmentId: EnvironmentId }, success: Schema.NullOr(ServerUpdateView) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ environmentId }) =>
        fleet.machines.pipe(
          Stream.map((machines): ServerUpdateView | null => {
            const machine = machines.find((entry) => entry.environmentId === environmentId);
            if (machine === undefined) return null;
            const config = machine.serverConfig;
            const state = machine.updateState;
            return {
              serverVersion: config?.environment.serverVersion ?? null,
              selfUpdate: config?.environment.capabilities.serverSelfUpdate ?? null,
              installation: config?.environment.capabilities.serverInstallation ?? null,
              desktopAppUpdate: config?.environment.capabilities.desktopAppUpdate === true,
              canMaintain: machine.canMaintain,
              connected: machine.connected,
              managedPolicy: config?.managedPolicy ?? null,
              refusal: refusedUpdateReason(config, CLIENT_VERSION),
              state:
                state.status === "idle"
                  ? { _tag: "Idle" }
                  : state.status === "running"
                    ? { _tag: "Running", stage: state.stage }
                    : { _tag: "Failed", message: serverUpdateFailureText(state, keepMarked) },
            };
          }),
        );
    }),
  );
}

/** apps/web's ServerUpdateErrorText: a server error with its trailing T3 docs link as "More info". */
export const ServerUpdateErrorText = <Msg>(h: Html.H<Msg>, message: string, m: M) => {
  const { text, moreInfoUrl } = splitMoreInfoLink(message);
  return h.span.class("contents").children(
    text,
    moreInfoUrl === null ? null : " ",
    moreInfoUrl === null
      ? null
      : h.a
          .attr("href", moreInfoUrl)
          .attr("target", "_blank")
          .attr("rel", "noreferrer")
          .class("underline underline-offset-2 hover:text-foreground")
          .children(m(msg("More info"))),
  );
};

/** apps/web's resolveServerConfigVersionMismatch, as the client version a server is behind. */
export const updateTargetOf = (view: ServerUpdateView | null) =>
  view !== null && serverIsBehind(view.serverVersion, CLIENT_VERSION) ? CLIENT_VERSION : null;

/** apps/web's manualServerUpdateCommand. */
export function manualServerUpdateCommand(
  targetVersion: string,
  installation: ServerInstallation | null,
): string {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  if (installation?.kind === "npm-global") {
    return `npm install --global --prefix ${quote(installation.prefix)} t3@${targetVersion}`;
  }
  if (installation?.kind === "t3-launcher") {
    return `${quote(installation.launcher)} update --base-dir ${quote(installation.baseDir)} ${targetVersion}`;
  }
  const runner =
    installation?.kind === "pnpm-dlx" ? "pnpm dlx" : installation?.kind === "bunx" ? "bunx" : "npx";
  return `${runner} t3@${targetVersion}`;
}

const STAGE_LABELS = {
  downloading: msg("Downloading…"),
  installing: msg("Downloading…"),
  resuming: msg("Restarting…"),
} as const;

/** apps/web's ServerUpdateProgress; null while no update runs or failed. */
export const ServerUpdateProgress = <Msg>(
  h: Html.H<Msg>,
  view: ServerUpdateView | null,
  m: M,
): View.Content<Msg> | null => {
  if (view === null || view.state._tag === "Idle") return null;
  if (view.state._tag === "Failed") {
    const text = m(view.state.message);
    return h.div
      .attr("role", "alert")
      .class("mt-1 flex min-w-0 items-center gap-2 text-xs text-destructive")
      .children(
        h.span.attr("aria-hidden", "true").class("size-1.5 shrink-0 rounded-full bg-destructive"),
        h.span.attr("title", text).class("min-w-0 truncate").children(text),
      );
  }
  return h.div
    .class("mt-1 flex items-center gap-2 text-xs font-medium text-foreground")
    .children(
      h.span.attr("aria-hidden", "true").class("size-1.5 shrink-0 rounded-full bg-foreground"),
      h.span.children(m(STAGE_LABELS[view.state.stage])),
    );
};

class UpdateServer extends Command.Service<UpdateServer>()("settings/connections/UpdateServer", {
  args: {
    environmentId: EnvironmentId,
    serverLabel: Schema.String,
    selfUpdate: Schema.NullOr(ServerSelfUpdateCapability),
    desktopAppUpdate: Schema.Boolean,
    targetVersion: Schema.String,
    locale: Schema.String,
  },
  success: Schema.Union([
    Schema.TaggedStruct("Updated", {}),
    Schema.TaggedStruct("Skipped", {}),
    Schema.TaggedStruct("Failed", { message: Schema.String }),
  ]),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ locale, ...target }) =>
        fleet
          .updateServer(target, messagesFor(locale))
          .pipe(
            Effect.map((outcome) =>
              outcome.status === "failed"
                ? { _tag: "Failed" as const, message: outcome.message }
                : outcome.status === "updated"
                  ? { _tag: "Updated" as const }
                  : { _tag: "Skipped" as const },
            ),
          );
    }),
  );
}

class CopyUpdateCommand extends Command.Service<CopyUpdateCommand>()(
  "settings/connections/CopyUpdateCommand",
  { args: { text: Schema.String }, success: Schema.Boolean },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ text }) =>
        api.copyText(text).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
    }),
  );
}

export const ServerUpdateActionProps = Schema.Struct({
  environmentId: EnvironmentId,
  /** The machine's name; the action says "{label} server". */
  label: Schema.String,
  /** A failed update's retry says "Retry update". */
  appearance: Schema.Literals(["button", "icon"]),
  /** The button's text when it is not a retry; "Update" when absent. */
  updateLabel: Schema.optionalKey(Schema.String),
  /** A failed update's retry text; "Retry update" when absent. */
  retryLabel: Schema.optionalKey(Schema.String),
  /** The button's look; "outline" when absent. apps/web's composer banner passes "ghost". */
  variant: Schema.optionalKey(Schema.Literals(["outline", "ghost"])),
  /**
   * The name the action's confirmation and toasts use; "{label} server" when absent. apps/web's
   * update notices pass the machine's own label.
   */
  serverLabel: Schema.optionalKey(Schema.String),
  /** `progress` draws apps/web's ServerUpdateProgress line instead of the action. */
  part: Schema.optionalKey(Schema.Literals(["action", "progress"])),
});

const ServerUpdateActionMessage = UiSchema.TaggedEnum({
  PressedUpdate: {},
  ConfirmedDesktopUpdate: {},
  CancelledDesktopUpdate: {},
  CompletedUpdate: {
    outcome: Schema.Union([
      Schema.TaggedStruct("Updated", {}),
      Schema.TaggedStruct("Skipped", {}),
      Schema.TaggedStruct("Failed", { message: Schema.String }),
    ]),
  },
  PressedCopyCommand: { command: Schema.String },
  CompletedCopyCommand: { command: Schema.String, copied: Schema.Boolean },
});
type ActionMsg = typeof ServerUpdateActionMessage.Type;

const serverLabelOf = (label: string, m: M) =>
  m(
    msg({
      context: "names a T3 server inside sentences such as {serverLabel} updated",
    })`${{ label }} server`,
  );

/**
 * apps/web's ServerUpdateAction: "Update" (or the caller's label, or "Retry update" after a
 * failure) for a server behind this client, the copy command where the server cannot update
 * itself, or why it cannot be updated here. Renders nothing while no update is due.
 */
const updateCommand = (
  props: typeof ServerUpdateActionProps.Type,
  view: ServerUpdateView,
  targetVersion: string,
  locale: string,
) =>
  UpdateServer.make({
    environmentId: props.environmentId,
    serverLabel: props.serverLabel ?? serverLabelOf(props.label, messagesFor(locale)),
    selfUpdate: view.selfUpdate,
    desktopAppUpdate: view.desktopAppUpdate,
    targetVersion,
    locale,
  }).pipe(Command.map((outcome) => ServerUpdateActionMessage.CompletedUpdate({ outcome })));

export const ServerUpdateAction = Html.component({
  name: "ServerUpdateAction",
  props: ServerUpdateActionProps,
  model: Schema.Struct({ confirming: Schema.Boolean, pending: Schema.Boolean }),
  message: ServerUpdateActionMessage,
  reads: { i18n: I18n },
  queries: {
    update: {
      query: LiveServerUpdate,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({ confirming: false, pending: false }),
    update: {
      PressedUpdate: ($) => {
        const view = Option.getOrNull(AsyncResult.value($.queries.update));
        const target = updateTargetOf(view);
        if (view === null || target === null || $.model.pending || !view.canMaintain) {
          return $.model;
        }
        // A desktop-managed server's app closes and relaunches, so apps/web asks first.
        return view.selfUpdate === "desktop-managed"
          ? $.evolve({ confirming: true })
          : $.evolve({ pending: true }).run(
              updateCommand($.props, view, target, $.reads.i18n.locale),
            );
      },
      ConfirmedDesktopUpdate: ($) => {
        const view = Option.getOrNull(AsyncResult.value($.queries.update));
        const target = updateTargetOf(view);
        return view === null || target === null || $.model.pending
          ? $.evolve({ confirming: false })
          : $.evolve({ confirming: false, pending: true }).run(
              updateCommand($.props, view, target, $.reads.i18n.locale),
            );
      },
      CancelledDesktopUpdate: ($) => $.evolve({ confirming: false }),
      CompletedUpdate: ($, { outcome }) => {
        const done = $.evolve({ pending: false });
        if (outcome._tag === "Skipped") return done;
        const m = messagesFor($.reads.i18n.locale);
        const serverLabel = $.props.serverLabel ?? serverLabelOf($.props.label, m);
        const view = Option.getOrNull(AsyncResult.value($.queries.update));
        return done.send(
          Toast.Owner,
          Toast.add(
            outcome._tag === "Failed"
              ? {
                  id: `server-update:${$.props.environmentId}`,
                  variant: "error",
                  title: m(msg`${{ serverLabel }} update failed`),
                  description: outcome.message,
                }
              : {
                  id: `server-update:${$.props.environmentId}`,
                  variant: "success",
                  title: m(msg`${{ serverLabel }} updated`),
                  description:
                    view?.selfUpdate === "desktop-managed"
                      ? m(msg`Desktop app relaunched on ${{ version: CLIENT_VERSION }}.`)
                      : m(msg`Reconnected on t3@${{ version: CLIENT_VERSION }}.`),
                },
          ),
        );
      },
      PressedCopyCommand: ($, { command }) =>
        $.run(
          CopyUpdateCommand.make({ text: command }).pipe(
            Command.map((copied) =>
              ServerUpdateActionMessage.CompletedCopyCommand({ command, copied }),
            ),
          ),
        ),
      CompletedCopyCommand: ($, { command, copied }) => {
        const m = messagesFor($.reads.i18n.locale);
        const view = Option.getOrNull(AsyncResult.value($.queries.update));
        const installs =
          view?.installation?.kind === "npm-global" || view?.installation?.kind === "t3-launcher";
        const serverLabel = $.props.serverLabel ?? serverLabelOf($.props.label, m);
        return $.send(
          Toast.Owner,
          Toast.add(
            copied
              ? {
                  id: `server-update-command:${$.props.environmentId}`,
                  variant: "success",
                  title: installs
                    ? m(msg("Update command copied"))
                    : m(msg("Relaunch command copied")),
                  description: installs
                    ? m(
                        msg`Run \`${{ command }}\` on ${{ serverLabel }}, then restart t3 with your usual options.`,
                      )
                    : m(
                        msg`Stop t3 on ${{ serverLabel }}, then relaunch with \`${{ command }}\` using the same subcommand and options. This does not update an installed t3 command.`,
                      ),
                }
              : {
                  id: `server-update-command:${$.props.environmentId}`,
                  variant: "error",
                  title: m(msg("Could not copy update command")),
                },
          ),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const view = Option.getOrNull(AsyncResult.value(h.queries.update));
      const nothing = h.span.class("contents");
      if (h.props.part === "progress") return ServerUpdateProgress(h, view, m) ?? nothing;
      const target = updateTargetOf(view);
      if (view === null || target === null || !view.connected || view.state._tag === "Running") {
        return nothing;
      }
      const serverLabel = h.props.serverLabel ?? serverLabelOf(h.props.label, m);
      const denial = managedUpdatesDenial(view.managedPolicy ?? undefined, m);
      if (denial !== undefined) {
        return h.span.class("text-xs text-muted-foreground").children(denial);
      }
      if (view.refusal !== null) {
        const { text } = splitMoreInfoLink(view.refusal);
        return h.props.appearance === "icon"
          ? Tooltip.Trigger(h, {
              key: "server-update-refused",
              label: text,
              render: (trigger) =>
                Button(h, {
                  size: "icon-xs",
                  variant: "ghost-muted",
                  disabled: true,
                  element: trigger(h.button),
                })
                  .attr("aria-label", text)
                  .children(LucideIcon(h, CircleArrowUp, { size: 14 })),
            })
          : h.span
              .class("text-xs text-muted-foreground")
              .children(ServerUpdateErrorText(h, view.refusal, m));
      }
      if (view.selfUpdate === "desktop-managed" && !view.desktopAppUpdate) {
        return h.span
          .class("text-xs text-muted-foreground")
          .children(m(msg("Update the desktop app on that machine to update this server.")));
      }
      if (
        view.selfUpdate !== null &&
        view.serverVersion !== null &&
        crossesReleaseTrack(view.serverVersion, target)
      ) {
        return h.span
          .class("text-xs text-muted-foreground")
          .children(m(msg("Switch tracks in About → Update track")));
      }
      const installs =
        view.installation?.kind === "npm-global" || view.installation?.kind === "t3-launcher";
      const manual =
        view.selfUpdate === null ? manualServerUpdateCommand(target, view.installation) : null;
      const label =
        manual !== null
          ? installs
            ? m(msg("Copy update command"))
            : m(msg("Copy relaunch command"))
          : view.state._tag === "Failed"
            ? (h.props.retryLabel ?? m(msg("Retry update")))
            : (h.props.updateLabel ?? m(msg({ context: "verb, updates the server" })`Update`));
      const onPress: ActionMsg =
        manual !== null
          ? ServerUpdateActionMessage.PressedCopyCommand({ command: manual })
          : ServerUpdateActionMessage.PressedUpdate();
      const disabled = manual === null && (!view.canMaintain || model.pending);
      return h.span.class("contents").children(
        h.props.appearance === "icon"
          ? Tooltip.Trigger(h, {
              key: "server-update",
              label,
              render: (trigger) =>
                Button(h, {
                  size: "icon-xs",
                  variant: "ghost-muted",
                  disabled,
                  onPress,
                  element: trigger(h.button),
                })
                  .attr("aria-label", m(msg`${{ action: label }} for ${{ serverLabel }}`))
                  .children(LucideIcon(h, CircleArrowUp, { size: 14 })),
            })
          : Button(h, {
              size: "xs",
              variant: h.props.variant ?? "outline",
              disabled,
              onPress,
            }).children(label),
        ConfirmDialog.Root(h, {
          key: "server-update-confirm",
          m,
          state: model.confirming
            ? {
                open: true,
                question: {
                  title: m(
                    msg`Update the T3 Code desktop app that runs the ${{ serverLabel }}? It will close and relaunch on that machine.`,
                  ),
                },
              }
            : null,
          onConfirm: ServerUpdateActionMessage.ConfirmedDesktopUpdate(),
          onCancel: ServerUpdateActionMessage.CancelledDesktopUpdate(),
        }),
      );
    },
  })
  .pipe(Component.provide([LiveServerUpdate.layer, UpdateServer.layer, CopyUpdateCommand.layer]));

class GetOutdatedServerVersion extends Query.Service<GetOutdatedServerVersion>()(
  "settings/connections/GetOutdatedServerVersion",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.NullOr(Schema.String),
    staleTime: "1 minute",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ environmentId }) => fleet.outdatedServerVersion(environmentId);
    }),
  );
}

class UpdateOutdatedServer extends Command.Service<UpdateOutdatedServer>()(
  "settings/connections/UpdateOutdatedServer",
  {
    args: {
      environmentId: EnvironmentId,
      fromVersion: Schema.NullOr(Schema.String),
      locale: Schema.String,
    },
    success: Schema.Union([
      Schema.TaggedStruct("Updated", {}),
      Schema.TaggedStruct("Skipped", {}),
      Schema.TaggedStruct("Failed", { message: Schema.String }),
    ]),
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fleet = yield* UpdateFleet;
      return ({ environmentId, fromVersion, locale }) =>
        fleet
          .updateOutdatedServer(
            { environmentId, targetVersion: CLIENT_VERSION, fromVersion },
            messagesFor(locale),
          )
          .pipe(
            Effect.map((outcome) =>
              outcome.status === "failed"
                ? { _tag: "Failed" as const, message: outcome.message }
                : outcome.status === "updated"
                  ? { _tag: "Updated" as const }
                  : { _tag: "Skipped" as const },
            ),
          );
    }),
  );
}

export const OutdatedMessage = UiSchema.TaggedEnum({
  PressedUpdate: {},
  CompletedUpdate: {
    outcome: Schema.Union([
      Schema.TaggedStruct("Updated", {}),
      Schema.TaggedStruct("Skipped", {}),
      Schema.TaggedStruct("Failed", { message: Schema.String }),
    ]),
  },
});

/**
 * apps/web's OutdatedServerUpdateAction, for a host that refuses this client: it never delivers
 * a server config, so its version comes from its descriptor and the update runs over a bare socket.
 */
export const OutdatedServerUpdateAction = Html.component({
  name: "OutdatedServerUpdateAction",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    label: Schema.String,
    switchedOn: Schema.Boolean,
  }),
  model: Schema.Struct({ pending: Schema.Boolean }),
  message: OutdatedMessage,
  reads: { i18n: I18n },
  queries: {
    update: {
      query: LiveServerUpdate,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    fromVersion: {
      query: GetOutdatedServerVersion,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({ pending: false }),
    update: {
      PressedUpdate: ($) =>
        $.model.pending
          ? $.model
          : $.evolve({ pending: true }).run(
              UpdateOutdatedServer.make({
                environmentId: $.props.environmentId,
                fromVersion: Option.getOrNull(AsyncResult.value($.queries.fromVersion)),
                locale: $.reads.i18n.locale,
              }).pipe(Command.map((outcome) => OutdatedMessage.CompletedUpdate({ outcome }))),
            ),
      CompletedUpdate: ($, { outcome }) => {
        const done = $.evolve({ pending: false });
        if (outcome._tag === "Skipped") return done;
        const m = messagesFor($.reads.i18n.locale);
        const serverLabel = serverLabelOf($.props.label, m);
        return done.send(
          Toast.Owner,
          Toast.add(
            outcome._tag === "Failed"
              ? {
                  id: `server-update:${$.props.environmentId}`,
                  variant: "error",
                  title: m(msg`${{ serverLabel }} update failed`),
                  description: outcome.message,
                }
              : {
                  id: `server-update:${$.props.environmentId}`,
                  variant: "success",
                  title: m(msg`${{ serverLabel }} updated`),
                  ...($.props.switchedOn
                    ? { description: m(msg`Reconnected on t3@${{ version: CLIENT_VERSION }}.`) }
                    : {}),
                },
          ),
        );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const view = Option.getOrNull(AsyncResult.value(h.queries.update));
      const fromVersion = Option.getOrNull(AsyncResult.value(h.queries.fromVersion));
      if (CLIENT_VERSION === "" || view?.state._tag === "Running") return h.span.class("contents");
      if (fromVersion !== null && crossesReleaseTrack(fromVersion, CLIENT_VERSION)) {
        return h.span
          .class("text-xs text-muted-foreground")
          .children(m(msg("Switch tracks in About → Update track")));
      }
      return Button(h, {
        size: "xs",
        variant: "outline",
        disabled: model.pending,
        onPress: OutdatedMessage.PressedUpdate(),
      }).children(
        view?.state._tag === "Failed"
          ? m(msg("Retry update"))
          : m(msg({ context: "verb, updates the server" })`Update`),
      );
    },
  })
  .pipe(
    Component.provide([
      LiveServerUpdate.layer,
      GetOutdatedServerVersion.layer,
      UpdateOutdatedServer.layer,
    ]),
  );
