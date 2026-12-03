import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
const DeviceAction = Schema.Literals([
  "enableHub",
  "disableHub",
  "enableAgent",
  "disableAgent",
  "inspect",
  "updateHub",
  "updateAgent",
]);
import type { AgentsDeviceState, AgentsToolVersion } from "../../domain/settings/AgentsModel.ts";
import { GetAgentsDevices } from "../../queries/settings/GetAgentsDevices.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { AgentsDeviceSources } from "./AgentsDevicesSources.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { InheritanceBadge } from "./DataSettingInheritance.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Button, inlineButtonClass, Popover, Settings, Switch } from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsEnvironmentTag, AgentsDevicesTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

const ToolKind = Schema.Literals(["hub", "agent"]);

class RunDeviceAction extends Command.Service<RunDeviceAction>()(
  "settings/DevicesSettings/RunDeviceAction",
  {
    args: { action: DeviceAction },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsDevicesTag, AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ action }) => {
        switch (action) {
          case "enableHub":
            return api.configureDevices({ enabled: true }).pipe(Effect.asVoid);
          case "disableHub":
            return api
              .configureDevices({ enabled: false, agentAccessEnabled: false })
              .pipe(Effect.asVoid);
          case "enableAgent":
            return api.configureDevices({ agentAccessEnabled: true }).pipe(Effect.asVoid);
          case "disableAgent":
            return api.configureDevices({ agentAccessEnabled: false }).pipe(Effect.asVoid);
          case "inspect":
            return api.inspectDeviceTools.pipe(Effect.asVoid);
          case "updateHub":
            return api.updateDeviceTool("hub").pipe(Effect.asVoid);
          case "updateAgent":
            return api.updateDeviceTool("agent").pipe(Effect.asVoid);
        }
      };
    }),
  );
}

const DevicesSettingsMessage = UiSchema.TaggedEnum({
  RequestedOpenToolVersions: { tool: ToolKind },
  RequestedCloseToolVersions: {},
  PressedDeviceAction: { action: DeviceAction },
  CompletedDeviceAction: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
});
type Msg = typeof DevicesSettingsMessage.Type;

const BUSY_STATUSES = new Set(["installing", "starting"]);

/** apps/web's DeviceToolVersions trigger text: the running or installed version, else why not. */
function toolText(version: AgentsToolVersion | null, m: M): string {
  if (version === null) return m(msg("Version unknown"));
  const installed = version.runningVersion
    ? version.runningVersion
    : version.installedVersions.includes(version.requiredVersion)
      ? version.requiredVersion
      : version.installedVersions
          .toSorted((a, b) => a.localeCompare(b, undefined, { numeric: true }))
          .at(-1);
  return installed ? `v${installed}` : m(msg("Not installed"));
}

const toolAriaLabel = (version: AgentsToolVersion | null, tool: string, m: M) => {
  const text = toolText(version, m);
  return version === null
    ? m(msg`${{ tool }}: version unknown. Show details`)
    : text.startsWith("v")
      ? m(msg`${{ tool }}: version ${{ version: text.slice(1) }}. Show details`)
      : m(msg`${{ tool }}: not installed. Show details`);
};

/** apps/web's DeviceToolVersions: an inline version that opens the tool's details. */
const ToolVersions = (
  h: Html.H<Msg>,
  options: {
    readonly tool: "hub" | "agent";
    readonly state: AgentsDeviceState | null;
    readonly open: boolean;
    readonly pending: string | null;
    readonly m: M;
  },
) => {
  const { tool, state, m } = options;
  const local = state?.hosts.find((host) => host.kind === "local") ?? null;
  const version = local ? local[tool] : null;
  const label = tool === "hub" ? m(msg("Device hub")) : m(msg("Agent device"));
  const actions = state ? ToolActions(h, state, tool, options.pending, m) : [];
  return Popover.Root(h, {
    key: `tool-${tool}`,
    props: { open: options.open, side: "bottom", align: "end" },
    onEmit: Popover.events(h, {
      onOpen: () => DevicesSettingsMessage.RequestedOpenToolVersions({ tool }),
      onClose: () => DevicesSettingsMessage.RequestedCloseToolVersions(),
    }),
    view: (popover) =>
      h.span.class("contents").children(
        popover
          .trigger({
            element: h.button
              .attr("data-slot", "inline-button")
              .class(inlineButtonClass({ tone: "muted" })),
          })
          .attr("aria-label", toolAriaLabel(version, label, m))
          .children(toolText(version, m)),
        Popover.Content(h, popover, {
          popupClass: "w-80",
          children: [
            Popover.Title(h, popover).children(label),
            version
              ? h.div
                  .class("mt-4 divide-y divide-border/50")
                  .children(
                    h.div
                      .class("space-y-2 py-3 first:pt-0 last:pb-0")
                      .children(
                        h.dl
                          .class("grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-xs")
                          .children(
                            h.dt
                              .class("text-muted-foreground")
                              .children(m(msg({ context: "running tool version" })`Running`)),
                            h.dd
                              .class("text-right font-mono")
                              .children(version.runningVersion ?? m(msg("Not running"))),
                            h.dt
                              .class("text-muted-foreground")
                              .children(m(msg({ context: "required tool version" })`Required`)),
                            h.dd.class("text-right font-mono").children(version.requiredVersion),
                            h.dt
                              .class("text-muted-foreground")
                              .children(m(msg({ context: "installed tool versions" })`Installed`)),
                            h.dd
                              .class("text-right font-mono break-words")
                              .children(
                                version.installedVersions.join(", ") ||
                                  m(msg({ context: "no versions" })`None`),
                              ),
                          ),
                      ),
                  )
              : h.p
                  .class("mt-3 text-xs text-muted-foreground")
                  .children(m(msg("Versions have not been checked."))),
            h.p
              .class("mt-4 border-t border-border/50 pt-3 text-xs text-muted-foreground")
              .children(m(msg("Tools update automatically on this host when needed."))),
            actions.some((action) => action !== null)
              ? h.div.class("mt-3 flex flex-wrap gap-2").children(actions)
              : null,
          ],
        }),
      ),
  });
};

const needsUpdate = (version: AgentsToolVersion | null) =>
  version !== null && !version.installedVersions.includes(version.requiredVersion);

const ToolActions = (
  h: Html.H<Msg>,
  state: AgentsDeviceState,
  tool: "hub" | "agent",
  pending: string | null,
  m: M,
) => {
  const local = state.hosts.find((host) => host.kind === "local");
  const version = local ? local[tool] : null;
  const busy = pending !== null || BUSY_STATUSES.has(state.hostStatus);
  return [
    state.supportsToolUpdate && needsUpdate(version)
      ? Button(h, {
          variant: "default",
          disabled: busy,
          onPress: DevicesSettingsMessage.PressedDeviceAction({
            action: tool === "hub" ? "updateHub" : "updateAgent",
          }),
          size: "sm",
        }).children(
          pending === `update-${tool}` ? m(msg("Updating…")) : m(msg({ context: "verb" })`Update`),
        )
      : null,
    state.supportsToolInspection
      ? Button(h, {
          disabled: busy,
          onPress: DevicesSettingsMessage.PressedDeviceAction({ action: "inspect" }),
          variant: "outline",
          size: "sm",
        }).children(pending === "inspect" ? m(msg("Checking…")) : m(msg("Check versions")))
      : null,
  ];
};

export const DevicesSettings = Html.component({
  name: "DevicesSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    openTool: Schema.NullOr(ToolKind),
    pending: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  }),
  message: DevicesSettingsMessage,
  reads: { i18n: I18n },
  queries: {
    devices: {
      query: GetAgentsDevices,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
})
  .make({
    init: () => ({ openTool: null, pending: null, error: null }),
    update: {
      RequestedOpenToolVersions: ($, { tool }) => $.evolve({ openTool: tool }),
      RequestedCloseToolVersions: ($) => $.evolve({ openTool: null }),
      PressedDeviceAction: ($, { action }) =>
        $.model.pending !== null
          ? $.model
          : $.evolve({
              pending:
                action === "updateHub"
                  ? "update-hub"
                  : action === "updateAgent"
                    ? "update-agent"
                    : action,
              error: null,
            }).run(
              RunDeviceAction.make({ action }).pipe(
                agentsResult((error) => DevicesSettingsMessage.CompletedDeviceAction({ error })),
              ),
            ),
      CompletedDeviceAction: ($, { error }) => $.evolve({ pending: null, error }),
      DismissedError: ($) => $.evolve({ error: null }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      return Settings.Page(h).children(
        Settings.Section(h, {
          id: "devices",
          title: m(msg("Devices")),
          headerAction: null,
          children: AsyncResult.match(h.queries.environment, {
            onInitial: () => [
              Settings.SkeletonRows(h, {
                label: m(msg("Loading…")),
                controls: ["switch", "switch"],
              }),
            ],
            onFailure: () => [
              Settings.Note(h).children(m(msg("Connect an environment to set up devices."))),
            ],
            onSuccess: ({ value: environment }) => {
              const state = AsyncResult.isSuccess(h.queries.devices)
                ? h.queries.devices.value
                : null;
              const busy = state !== null && BUSY_STATUSES.has(state.hostStatus);
              return [
                Settings.Row(h, {
                  id: "device-hub",
                  title: m(msg("Use devices")),
                  badge: InheritanceBadge(h, m, h.props, environment, "enableDeviceSupport"),
                  description: [
                    m(msg("Open simulators and emulators in the Device panel. Hub:")),
                    " ",
                    ToolVersions(h, {
                      tool: "hub",
                      state,
                      open: model.openTool === "hub",
                      pending: model.pending,
                      m,
                    }),
                  ],
                  status: state?.hostStatusDetail ?? undefined,
                  control: Switch(h, {
                    checked: environment.enableDeviceSupport,
                    label: m(msg("Device hub")),
                    disabled: state === null || busy || model.pending !== null,
                    onToggle: DevicesSettingsMessage.PressedDeviceAction({
                      action: environment.enableDeviceSupport ? "disableHub" : "enableHub",
                    }),
                  }),
                }),
                Settings.Row(h, {
                  id: "agent-device-access",
                  title: m(msg("Agents can use devices")),
                  badge: InheritanceBadge(h, m, h.props, environment, "enableAgentDeviceAccess"),
                  description: [
                    m(msg("New agent sessions can open and drive these devices. agent-device:")),
                    " ",
                    ToolVersions(h, {
                      tool: "agent",
                      state,
                      open: model.openTool === "agent",
                      pending: model.pending,
                      m,
                    }),
                  ],
                  control: Switch(h, {
                    checked: environment.enableAgentDeviceAccess,
                    label: m(msg("Agent device access")),
                    disabled:
                      state === null ||
                      !environment.enableDeviceSupport ||
                      busy ||
                      model.pending !== null,
                    onToggle: DevicesSettingsMessage.PressedDeviceAction({
                      action: environment.enableAgentDeviceAccess ? "disableAgent" : "enableAgent",
                    }),
                  }),
                }),
              ];
            },
          }),
        }),
        AgentsDeviceSources(h, {
          props: {
            environmentId: h.props.environmentId,
            environmentLabel:
              h.props.environmentId === null ||
              h.props.environmentId === h.props.serverSummary?.environmentId
                ? (h.props.serverSummary?.environmentLabel ?? null)
                : null,
            devicesEnabled:
              AsyncResult.isSuccess(h.queries.environment) &&
              h.queries.environment.value.enableDeviceSupport,
          },
        }),
        model.error === null
          ? null
          : AgentsBanner(h, {
              tone: "error",
              text: model.error,
              onDismiss: DevicesSettingsMessage.DismissedError(),
            }),
      );
    },
  })
  .pipe(
    Component.provide([GetAgentsDevices.layer, GetAgentsEnvironment.layer, RunDeviceAction.layer]),
  );
