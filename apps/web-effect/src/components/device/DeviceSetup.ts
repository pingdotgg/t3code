import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { DeviceHostId, DeviceServiceState } from "@t3tools/contracts/device";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as DeviceApi from "../../services/DeviceApi.ts";
import * as Environments from "../../services/Environments.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { Button, Dialog, Spinner, Switch } from "../../ui/index.ts";
import { DeviceIcons } from "./deviceIcons.ts";
import { deviceHubReadiness, platformSetupStatus } from "./deviceLogic.ts";

const deviceHubDescription = msg(
  "Enable this environment to open simulators and emulators, whether they run here or on a remote device host.",
);
const agentDeviceDescription = msg(
  "Allow new agent sessions in this environment to start and control local and remote devices, with required tools set up automatically.",
);

/** Hosts that are installing, starting or failed, with a retry for failures. Ported from DeviceHostUpdates.tsx. */
export const DeviceHostUpdates = <M>(
  h: Html.H<M>,
  options: {
    readonly state: DeviceServiceState;
    readonly retryingHostId: DeviceHostId | null;
    readonly onRetry: (hostId: DeviceHostId) => M;
    readonly m: Messages;
    /** Host of the device on screen; other hosts' updates stay in the picker. */
    readonly activeHostId?: DeviceHostId | undefined;
  },
) => {
  const { state, m } = options;
  if (state.hostStatus === "disabled") return null;
  const rows = state.hosts.flatMap((host) => {
    if (options.activeHostId !== undefined && host.id !== options.activeHostId) return [];
    const status = state.hostStatuses[host.id];
    if (!status || !["installing", "starting", "failed"].includes(status.status)) return [];
    const failed = status.status === "failed";
    // A platform's own reason (such as missing Android tools) says what to fix already.
    const platformFailure =
      status.detail !== undefined &&
      host.platforms.some((platform) => !platform.available && platform.reason === status.detail);
    return [
      h.div
        .key(host.id)
        .attr("role", failed ? "alert" : "status")
        .class("flex items-start gap-3 rounded-md border border-border/60 px-3 py-2 text-xs")
        .children(
          h.div
            .class("min-w-0 flex-1")
            .children(
              h.p.class("font-medium").children(host.label),
              h.p
                .class("whitespace-pre-wrap break-words text-muted-foreground")
                .children(
                  status.detail ??
                    (failed
                      ? m(msg("Device support could not start."))
                      : status.status === "installing"
                        ? m(msg("Installing device tools…"))
                        : m(msg("Starting device tools…"))),
                ),
              failed && !platformFailure
                ? h.p
                    .class("mt-1 text-muted-foreground")
                    .children(
                      m(
                        msg(
                          "Check the host connection and network access, then retry. Your device settings are saved.",
                        ),
                      ),
                    )
                : null,
            ),
          failed && state.supportsHostRetry
            ? Button(h, {
                size: "compact",
                variant: "outline",
                disabled: options.retryingHostId !== null,
                onPress: options.onRetry(host.id),
              }).children(
                options.retryingHostId === host.id ? m(msg("Retrying…")) : m(msg("Retry")),
              )
            : null,
        ),
    ];
  });
  return rows.length === 0 ? null : h.div.class("space-y-2").children(rows);
};

export const DeviceSetupProps = Schema.Struct({ state: DeviceServiceState });
export type DeviceSetupProps = typeof DeviceSetupProps.Type;

const Pending = Schema.NullOr(Schema.Literals(["hub", "check", "agent", "complete"]));

export const DeviceSetupModel = Schema.Struct({
  step: Schema.Number,
  pending: Pending,
  retryingHostId: Schema.NullOr(DeviceHostId),
  error: Schema.NullOr(Schema.String),
  /** apps/web `AuthSettingsWriteScope`: allowed until the host answers; the server checks again. */
  canConfigure: Schema.Boolean,
});
export type DeviceSetupModel = typeof DeviceSetupModel.Type;

export const DeviceSetupMessage = UiSchema.TaggedEnum({
  ToggledHub: { enabled: Schema.Boolean },
  ToggledAgentAccess: { enabled: Schema.Boolean },
  PressedCheck: {},
  PressedRetryHost: { hostId: DeviceHostId },
  PressedStep: { step: Schema.Number },
  PressedBack: {},
  PressedContinue: {},
  PressedDone: {},
  PressedCancel: {},
  CompletedConfigure: { error: Schema.NullOr(Schema.String) },
  CompletedList: { error: Schema.NullOr(Schema.String) },
  ReadSettingsAccess: { canConfigure: Schema.Boolean },
});
export type DeviceSetupMessage = typeof DeviceSetupMessage.Type;

export const DeviceSetupEvents = UiSchema.TaggedEnum({ RequestedClose: {} });
export type DeviceSetupEvents = typeof DeviceSetupEvents.Type;

/** Whether this session may change the environment's device settings. */
class ReadSettingsAccess extends Command.Service<ReadSettingsAccess>()(
  "t3/device/ReadSettingsAccess",
  { success: DeviceSetupMessage },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      const environments = yield* Environments.Environments;
      return () =>
        rpc.environmentId.pipe(
          Effect.flatMap(environments.sessionGrants),
          Effect.map(
            (grants) => grants.authenticated && grants.scopes.includes(AuthSettingsWriteScope),
          ),
          Effect.orElseSucceed(() => false),
          Effect.map((canConfigure) => DeviceSetupMessage.ReadSettingsAccess({ canConfigure })),
        );
    }),
  );
}

class ConfigureDevices extends Command.Service<ConfigureDevices>()("t3/device/ConfigureDevices", {
  args: {
    enabled: Schema.optional(Schema.Boolean),
    agentAccessEnabled: Schema.optional(Schema.Boolean),
    onboardingCompleted: Schema.optional(Schema.Boolean),
  },
  success: DeviceSetupMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return (input) =>
        api.configure(input).pipe(
          Effect.match({
            onSuccess: () => DeviceSetupMessage.CompletedConfigure({ error: null }),
            onFailure: (error) =>
              DeviceSetupMessage.CompletedConfigure({ error: DeviceApi.deviceErrorText(error) }),
          }),
        );
    }),
  );
}

class CheckDevices extends Command.Service<CheckDevices>()("t3/device/CheckDevices", {
  args: { retryHostId: Schema.optional(DeviceHostId) },
  success: DeviceSetupMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* DeviceApi.DeviceApi;
      return ({ retryHostId }) =>
        api.list(retryHostId === undefined ? {} : { retryHostId }).pipe(
          Effect.match({
            onSuccess: () => DeviceSetupMessage.CompletedList({ error: null }),
            onFailure: (error) =>
              DeviceSetupMessage.CompletedList({ error: DeviceApi.deviceErrorText(error) }),
          }),
        );
    }),
  );
}

const STEP_LABELS = [msg("Device hub"), msg("Simulators"), msg("Agent access")] as const;

const StatusLine = <M>(
  h: Html.H<M>,
  options: { readonly pending: boolean; readonly text: string; readonly m: Messages },
) =>
  h.p
    .attr("role", "status")
    .class("flex items-center gap-2 text-xs text-muted-foreground")
    .children(
      options.pending
        ? Spinner(h, { size: 12, resolve: options.m })
        : h.span.class("text-success").children(DeviceIcons.check(h, 12)),
      options.text,
    );

/** The onboarding wizard apps/web shows before the first device opens. Ported from DeviceSetup.tsx. */
export const DeviceSetup = Html.component({
  name: "DeviceSetup",
  props: DeviceSetupProps,
  model: DeviceSetupModel,
  message: DeviceSetupMessage,
  events: DeviceSetupEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ($) =>
      $.set({ step: 0, pending: null, retryingHostId: null, error: null, canConfigure: true }).run(
        ReadSettingsAccess.make(),
      ),
    update: {
      ToggledHub: ($, { enabled }) =>
        $.model.pending !== null || !$.model.canConfigure
          ? $.model
          : $.evolve({ pending: "hub", error: null }).run(
              ConfigureDevices.make({ enabled, ...(enabled ? {} : { agentAccessEnabled: false }) }),
            ),
      ToggledAgentAccess: ($, { enabled }) =>
        $.model.pending !== null || !$.model.canConfigure
          ? $.model
          : $.evolve({ pending: "agent", error: null }).run(
              ConfigureDevices.make({ agentAccessEnabled: enabled }),
            ),
      PressedCheck: ($) =>
        $.model.pending !== null
          ? $.model
          : $.evolve({ pending: "check" }).run(CheckDevices.make({})),
      PressedRetryHost: ($, { hostId }) =>
        $.model.retryingHostId !== null
          ? $.model
          : $.evolve({ retryingHostId: hostId }).run(CheckDevices.make({ retryHostId: hostId })),
      PressedStep: ($, { step }) => (step < $.model.step ? $.evolve({ step }) : $.model),
      PressedBack: ($) => $.evolve({ step: (step) => Math.max(0, step - 1) }),
      PressedContinue: ($) => $.evolve({ step: (step) => Math.min(2, step + 1) }),
      PressedDone: ($) =>
        $.model.pending !== null || !$.model.canConfigure
          ? $.model
          : $.evolve({ pending: "complete", error: null }).run(
              ConfigureDevices.make({ onboardingCompleted: true }),
            ),
      PressedCancel: ($) => $.emit(DeviceSetupEvents.RequestedClose()),
      CompletedConfigure: ($, { error }) => $.evolve({ pending: null, error }),
      CompletedList: ($) => $.evolve({ pending: null, retryingHostId: null }),
      ReadSettingsAccess: ($, { canConfigure }) => $.evolve({ canConfigure }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const state = h.props.state;
      const enabled = state.hostStatus !== "disabled";
      const { ready, busy } = deviceHubReadiness(state);
      const locked = busy || model.pending !== null;
      const localPlatformsUnavailable = state.hosts.some(
        (host) => host.kind === "local" && !host.platforms.some((platform) => platform.available),
      );
      const hubStatus = () => {
        const pending = model.pending === "hub" || (busy && model.pending !== "agent");
        if (!pending && !ready) return null;
        return StatusLine(h, {
          pending,
          m,
          text: pending
            ? state.hostStatus === "installing"
              ? m(msg("Installing device hub…"))
              : state.hostStatus === "starting"
                ? m(msg("Starting device hub…"))
                : m(msg("Updating device hub…"))
            : m(msg("Device hub is ready.")),
        });
      };
      const agentStatus = () => {
        if (model.pending === "agent")
          return StatusLine(h, {
            pending: true,
            m,
            text:
              state.hostStatus === "installing"
                ? m(msg("Installing agent tools…"))
                : state.hostStatus === "starting"
                  ? m(msg("Starting agent tools…"))
                  : m(msg("Updating agent access…")),
          });
        return state.agentAccessEnabled &&
          ready &&
          state.hosts.some((host) => host.agentDeviceInstalled)
          ? StatusLine(h, { pending: false, m, text: m(msg("Agent tools are ready.")) })
          : null;
      };
      const platformStatus = (label: string, platform: "ios" | "android") => {
        const status = platformSetupStatus(state, platform, m);
        return h.div
          .key(platform)
          .class("flex gap-2 rounded-md border border-border/60 px-3 py-2")
          .children(
            h.span
              .class(
                "mt-0.5 inline-flex shrink-0",
                status.ready ? "text-success" : "text-muted-foreground",
              )
              .children(status.ready ? DeviceIcons.check(h, 16) : DeviceIcons.circleAlert(h, 16)),
            h.div.children(
              h.p.class("font-medium").children(label),
              h.p.class("text-xs text-muted-foreground").children(status.message),
            ),
          );
      };
      const diagnostics = state.hosts.flatMap((host) => {
        const status = state.hostStatuses[host.id];
        return status?.status === "ready" && status.detail
          ? [
              h.p
                .key(host.id)
                .class("whitespace-pre-line break-words")
                .children(m(msg`${{ label: host.label }}: ${{ detail: status.detail }}`)),
            ]
          : [];
      });
      const checkSection = h.section
        .class("space-y-3 text-sm", model.step === 0 ? "mt-4" : "")
        .children(
          h.h3.class("font-medium").children(m(msg("Check simulator support"))),
          h.div.class("space-y-3").children(
            platformStatus("iOS", "ios"),
            platformStatus("Android", "android"),
            diagnostics.length > 0
              ? h.div
                  .attr("role", "status")
                  .class("space-y-1 text-xs text-muted-foreground")
                  .children(diagnostics)
              : null,
            h.p
              .class("text-xs text-muted-foreground")
              .children(
                m(
                  msg(
                    "You can use either platform. Fixing a missing platform does not block the other one.",
                  ),
                ),
              ),
            Button(h, {
              size: "compact",
              variant: "outline",
              disabled: !enabled || locked,
              onPress: DeviceSetupMessage.PressedCheck(),
            }).children(
              model.pending === "check" ? Spinner(h, { size: 12, resolve: m }) : null,
              model.pending === "check" ? m(msg("Checking…")) : m(msg("Check again")),
            ),
          ),
        );

      return Dialog.Root(h, {
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => DeviceSetupMessage.PressedCancel() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "xl",
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg("Set up devices"))),
                Dialog.Description(h, dialog).children(
                  m(
                    msg(
                      "Review what runs on this environment before using simulators and emulators.",
                    ),
                  ),
                ),
                // apps/web's WizardSteps: a segmented track with numbered steps.
                h.ol
                  .attr("role", "list")
                  .attr("aria-label", m(msg("Setup progress")))
                  .class(
                    "grid auto-cols-fr grid-flow-col gap-1 rounded-xl bg-background p-1 ring-1 ring-black/5 dark:bg-white/4 dark:ring-white/5",
                  )
                  .children(
                    STEP_LABELS.map((label, index) =>
                      h.li
                        .key(String(index))
                        .class("min-w-0")
                        .children(
                          h.button
                            .attr("type", "button")
                            .attr("aria-current", index === model.step ? "step" : undefined)
                            .attr(
                              "aria-label",
                              m(msg`${{ step: m(label) }}, step ${{ number: index + 1 }}`),
                            )
                            .disabled(locked || index > model.step)
                            .class(
                              "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left outline-none hover:bg-card focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default disabled:hover:bg-transparent max-sm:justify-center max-sm:px-2",
                              index === model.step
                                ? "bg-card text-foreground shadow-xs ring-1 ring-inset ring-black/5 hover:bg-card dark:shadow-none dark:ring-white/5 forced-colors:bg-[Highlight]! forced-colors:text-[HighlightText]! forced-colors:forced-color-adjust-none forced-colors:[&_*]:text-[HighlightText]! forced-colors:[&_*]:bg-transparent!"
                                : "",
                            )
                            .on("click", () => DeviceSetupMessage.PressedStep({ step: index }))
                            .children(
                              h.span
                                .attr("aria-hidden", "true")
                                .class(
                                  "grid size-5 shrink-0 place-items-center rounded-full text-sm font-medium ring-1",
                                  index < model.step
                                    ? "bg-primary text-primary-foreground ring-primary"
                                    : index === model.step
                                      ? "bg-primary/10 text-primary ring-primary/30"
                                      : "bg-card text-muted-foreground ring-black/10 dark:bg-white/5 dark:ring-white/10",
                                )
                                .children(
                                  index < model.step ? DeviceIcons.check(h, 16) : String(index + 1),
                                ),
                              h.span
                                .class(
                                  "min-w-0 truncate text-sm font-medium max-sm:hidden",
                                  index === model.step
                                    ? "text-foreground"
                                    : "text-muted-foreground",
                                )
                                .children(m(label)),
                            ),
                        ),
                    ),
                  ),
              ),
              Dialog.Panel(h, { variant: "wizard" }).children(
                DeviceHostUpdates(h, {
                  state,
                  retryingHostId: model.retryingHostId,
                  onRetry: (hostId) => DeviceSetupMessage.PressedRetryHost({ hostId }),
                  m,
                }),
                model.step === 0
                  ? h.section.class("space-y-3 text-sm").children(
                      h.h3.class("font-medium").children(m(msg("Enable the device hub"))),
                      h.div.class("flex items-start justify-between gap-4").children(
                        h.p.class("text-muted-foreground").children(m(deviceHubDescription)),
                        Switch(h, {
                          checked: enabled,
                          label: m(msg("Enable device hub")),
                          disabled: !model.canConfigure || locked,
                          onCheckedChange: (checked) =>
                            DeviceSetupMessage.ToggledHub({ enabled: checked }),
                        }),
                      ),
                      hubStatus(),
                    )
                  : null,
                model.step === 1 || (model.step === 0 && enabled && localPlatformsUnavailable)
                  ? checkSection
                  : null,
                model.step === 2
                  ? h.section.class("space-y-3 text-sm").children(
                      h.h3.class("font-medium").children(m(msg("Allow agent control"))),
                      h.div.class("flex items-start justify-between gap-4").children(
                        h.p.class("text-muted-foreground").children(m(agentDeviceDescription)),
                        Switch(h, {
                          checked: state.agentAccessEnabled,
                          label: m(msg("Allow agents to control devices")),
                          disabled: !model.canConfigure || !enabled || locked,
                          onCheckedChange: (checked) =>
                            DeviceSetupMessage.ToggledAgentAccess({ enabled: checked }),
                        }),
                      ),
                      agentStatus(),
                      h.p
                        .class("text-xs text-muted-foreground")
                        .children(
                          m(
                            msg(
                              "Leave this off to keep manual device controls without giving agents access.",
                            ),
                          ),
                        ),
                    )
                  : null,
                model.error
                  ? h.p
                      .attr("role", "alert")
                      .class("mt-3 text-xs text-destructive")
                      .children(model.error)
                  : state.hostStatus === "failed" && state.hostStatusDetail
                    ? h.p
                        .attr("role", "alert")
                        .class("mt-3 text-xs text-destructive")
                        .children(state.hostStatusDetail)
                    : null,
              ),
              Dialog.Footer(h).children(
                model.step === 0
                  ? Button(h, {
                      variant: "outline",
                      onPress: DeviceSetupMessage.PressedCancel(),
                    }).children(m(msg("Cancel")))
                  : Button(h, {
                      variant: "outline",
                      disabled: locked,
                      onPress: DeviceSetupMessage.PressedBack(),
                    }).children(m(msg("Back"))),
                model.step < 2
                  ? Button(h, {
                      disabled: !ready || model.pending !== null,
                      onPress: DeviceSetupMessage.PressedContinue(),
                    }).children(m(msg("Continue")))
                  : Button(h, {
                      disabled: !model.canConfigure || !ready || model.pending !== null,
                      onPress: DeviceSetupMessage.PressedDone(),
                    }).children(model.pending === "complete" ? m(msg("Saving…")) : m(msg("Done"))),
              ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide(
      Layer.mergeAll(ConfigureDevices.layer, CheckDevices.layer, ReadSettingsAccess.layer),
    ),
  );
