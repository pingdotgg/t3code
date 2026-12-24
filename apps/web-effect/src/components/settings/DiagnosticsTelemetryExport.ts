import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ObservabilitySettings } from "@t3tools/contracts/settings";
import {
  OtlpEndpointCheckResult,
  OtlpSignal,
  ServerObservability,
} from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { Button, Input, Settings } from "../../ui/index.ts";
import { EnvironmentScopeNotice } from "./SettingsScopeNotice.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { sparseSettingsReply } from "../../services/serverSettingsWire.ts";

// apps/web's TelemetryExportSettings.tsx: OTLP endpoints saved on the scoped environment.

const SIGNALS = [
  {
    key: "otlpTracesUrl",
    sourceKey: "otlpTracesSource",
    variableKey: "otlpTracesVariable",
    label: msg("Traces endpoint"),
    signal: "traces",
  },
  {
    key: "otlpMetricsUrl",
    sourceKey: "otlpMetricsSource",
    variableKey: "otlpMetricsVariable",
    label: msg("Metrics endpoint"),
    signal: "metrics",
  },
  {
    key: "otlpLogsUrl",
    sourceKey: "otlpLogsSource",
    variableKey: "otlpLogsVariable",
    label: msg("Logs endpoint"),
    signal: "logs",
  },
] as const;

type SignalDescriptor = (typeof SIGNALS)[number];
const SignalKey = Schema.Literals(["otlpTracesUrl", "otlpMetricsUrl", "otlpLogsUrl"]);
type SignalKey = typeof SignalKey.Type;

const EndpointCheck = Schema.Struct({
  url: Schema.String,
  result: Schema.NullOr(OtlpEndpointCheckResult),
});
type EndpointCheck = typeof EndpointCheck.Type;

const isHttpUrl = (url: string) => /^https?:\/\/./i.test(url);

export const TelemetryExportProps = Schema.Struct({
  environmentId: Schema.NullOr(EnvironmentId),
  environments: SettingsSectionProps.fields.environments,
});

export const TelemetryExportEvents = UiSchema.TaggedEnum({
  SelectedEnvironment: { environmentId: EnvironmentId },
});

const TelemetryExportModel = Schema.Struct({
  saved: Schema.NullOr(ObservabilitySettings),
  running: Schema.NullOr(ServerObservability),
  canCheck: Schema.Boolean,
  /** Pending checks for the endpoints the page opened with have been sent. */
  checkedInitial: Schema.Boolean,
  drafts: Schema.Record(Schema.String, Schema.String),
  checks: Schema.Record(Schema.String, EndpointCheck),
  saving: Schema.Boolean,
  savedNotice: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
});
type TelemetryExportModel = typeof TelemetryExportModel.Type;

export const TelemetryExportMessage = UiSchema.TaggedEnum({
  PickedEnvironment: { environmentId: EnvironmentId },
  ReceivedConfig: {
    saved: ObservabilitySettings,
    running: ServerObservability,
    canCheck: Schema.Boolean,
  },
  EditedUrl: { key: SignalKey, value: Schema.String },
  PressedTest: { key: SignalKey },
  CompletedCheck: {
    key: SignalKey,
    url: Schema.String,
    result: Schema.NullOr(OtlpEndpointCheckResult),
  },
  PressedSave: {},
  CompletedSave: { error: Schema.NullOr(Schema.String) },
  PressedDiscard: {},
});
type TelemetryExportMessage = typeof TelemetryExportMessage.Type;

class CheckOtlpEndpoint extends Command.Service<CheckOtlpEndpoint>()(
  "settingsData/CheckOtlpEndpoint",
  {
    args: { key: SignalKey, signal: OtlpSignal, url: Schema.String },
    success: TelemetryExportMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      return ({ key, signal, url }) =>
        rpc.client.pipe(
          Effect.flatMap((client) => client[WS_METHODS.serverCheckOtlpEndpoint]({ signal, url })),
          Effect.match({
            onSuccess: (result) => TelemetryExportMessage.CompletedCheck({ key, url, result }),
            onFailure: () => TelemetryExportMessage.CompletedCheck({ key, url, result: null }),
          }),
        );
    }),
  );
}

class SaveObservability extends Command.Service<SaveObservability>()(
  "settingsData/SaveObservability",
  {
    args: {
      patch: Schema.Struct({
        otlpTracesUrl: Schema.optionalKey(Schema.String),
        otlpMetricsUrl: Schema.optionalKey(Schema.String),
        otlpLogsUrl: Schema.optionalKey(Schema.String),
      }),
    },
    success: TelemetryExportMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const rpc = yield* T3Rpc.T3Rpc;
      return ({ patch }) =>
        rpc.client.pipe(
          Effect.flatMap((client) =>
            client[WS_METHODS.serverUpdateSettings]({
              patch: { observability: patch },
              ...sparseSettingsReply,
            }),
          ),
          Effect.match({
            onSuccess: () => TelemetryExportMessage.CompletedSave({ error: null }),
            onFailure: (cause) =>
              TelemetryExportMessage.CompletedSave({
                error: cause instanceof Error ? cause.message : String(cause),
              }),
          }),
        );
    }),
  );
}

function runningOverride(
  running: ServerObservability | null,
  { key, sourceKey, variableKey }: SignalDescriptor,
  m: M,
) {
  const url = running?.[key];
  const source = running?.[sourceKey];
  if (url === undefined || (source !== "environment" && source !== "bootstrap")) return undefined;
  return {
    url,
    label: source === "environment" ? m(msg("Set by environment")) : m(msg("Set by desktop")),
    variable: running?.[variableKey],
  };
}

function endpointStatus(url: string, check: EndpointCheck | undefined, m: M) {
  if (url === "") {
    return { label: m(msg({ context: "export disabled" })`Off`), dot: "bg-muted-foreground/40" };
  }
  if (check?.url !== url) return { label: m(msg("Not checked")), dot: "bg-muted-foreground/40" };
  const { result } = check;
  if (result === null) return { label: m(msg("Checking…")), dot: "bg-warning" };
  switch (result._tag) {
    case "Accepted":
      return {
        label: m(msg`Connected · ${{ ms: Math.round(result.latencyMs) }} ms`),
        dot: "bg-success",
      };
    case "Rejected":
      return {
        label: m(msg`Rejected · HTTP ${{ status: result.status }}`),
        dot: "bg-destructive",
      };
    case "Unreachable":
      return {
        label: result.timedOut ? m(msg("Timed out")) : m(msg("Unreachable")),
        dot: "bg-destructive",
      };
  }
}

const values = (model: TelemetryExportModel) => {
  const saved = model.saved ?? { otlpTracesUrl: "", otlpMetricsUrl: "", otlpLogsUrl: "" };
  return {
    saved,
    value: (key: SignalKey) => model.drafts[key] ?? saved[key],
  };
};

const changedKeys = (model: TelemetryExportModel) => {
  const { saved, value } = values(model);
  return SIGNALS.filter(({ key }) => value(key).trim() !== saved[key]).map(({ key }) => key);
};

const signalOf = (key: SignalKey) => SIGNALS.find((descriptor) => descriptor.key === key)!;

export const DiagnosticsTelemetryExport = Html.component({
  name: "DiagnosticsTelemetryExport",
  props: TelemetryExportProps,
  model: TelemetryExportModel,
  message: TelemetryExportMessage,
  events: TelemetryExportEvents,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({
      saved: null,
      running: null,
      canCheck: false,
      checkedInitial: false,
      drafts: {},
      checks: {},
      saving: false,
      savedNotice: false,
      error: null,
    }),
    update: {
      PickedEnvironment: ($, { environmentId }) =>
        $.emit(TelemetryExportEvents.SelectedEnvironment({ environmentId })),
      ReceivedConfig: ($, { saved, running, canCheck }) => {
        const step = $.evolve({ saved, running, canCheck });
        if ($.model.checkedInitial || !canCheck) return step;
        const m = messagesFor($.reads.i18n.locale);
        const pending = SIGNALS.flatMap((descriptor) => {
          const url = runningOverride(running, descriptor, m)?.url ?? saved[descriptor.key];
          return isHttpUrl(url) ? [{ key: descriptor.key, signal: descriptor.signal, url }] : [];
        });
        return $.evolve({
          saved,
          running,
          canCheck,
          checkedInitial: true,
          checks: Object.fromEntries(pending.map(({ key, url }) => [key, { url, result: null }])),
        }).run(...pending.map((check) => CheckOtlpEndpoint.make(check)));
      },
      EditedUrl: ($, { key, value }) => {
        const saved = values($.model).saved;
        const { [key]: _dropped, ...rest } = $.model.drafts;
        // Clear restored drafts so later saves cannot overwrite another client's changes.
        return $.evolve({
          drafts: value.trim() === saved[key] ? rest : { ...rest, [key]: value },
          savedNotice: false,
          error: null,
        });
      },
      PressedTest: ($, { key }) => {
        const m = messagesFor($.reads.i18n.locale);
        const descriptor = signalOf(key);
        const url =
          runningOverride($.model.running, descriptor, m)?.url ?? values($.model).value(key).trim();
        if (!isHttpUrl(url)) return $.model;
        return $.evolve({ checks: { ...$.model.checks, [key]: { url, result: null } } }).run(
          CheckOtlpEndpoint.make({ key, signal: descriptor.signal, url }),
        );
      },
      CompletedCheck: ($, { key, url, result }) => {
        if ($.model.checks[key]?.url !== url) return $.model;
        const { [key]: _dropped, ...rest } = $.model.checks;
        return $.evolve({ checks: result === null ? rest : { ...rest, [key]: { url, result } } });
      },
      PressedSave: ($) => {
        const keys = changedKeys($.model);
        if ($.model.saving || keys.length === 0) return $.model;
        const { value } = values($.model);
        return $.evolve({ saving: true, savedNotice: false, error: null }).run(
          SaveObservability.make({
            patch: Object.fromEntries(keys.map((key) => [key, value(key).trim()])),
          }),
        );
      },
      CompletedSave: ($, { error }) =>
        error === null
          ? $.evolve({ saving: false, drafts: {}, savedNotice: true })
          : $.evolve({ saving: false, error }),
      PressedDiscard: ($) => {
        const step = $.evolve({ drafts: {}, savedNotice: false, error: null });
        if (!$.model.canCheck) return step;
        const m = messagesFor($.reads.i18n.locale);
        const { saved } = values($.model);
        const recheck = SIGNALS.filter(
          (descriptor) =>
            !runningOverride($.model.running, descriptor, m) &&
            isHttpUrl(saved[descriptor.key]) &&
            $.model.checks[descriptor.key]?.url !== saved[descriptor.key],
        );
        return $.evolve({
          drafts: {},
          savedNotice: false,
          error: null,
          checks: {
            ...$.model.checks,
            ...Object.fromEntries(
              recheck.map(({ key }) => [key, { url: saved[key], result: null }]),
            ),
          },
        }).run(
          ...recheck.map(({ key, signal }) =>
            CheckOtlpEndpoint.make({ key, signal, url: saved[key] }),
          ),
        );
      },
    },
    subscriptions: ({ props }) =>
      props.environmentId === null
        ? []
        : [
            Subscription.make(
              `telemetry-export:${props.environmentId}`,
              Stream.unwrap(
                Effect.map(ServerConfig.ServerConfig, (service) =>
                  service.config.pipe(
                    ServerConfig.selectConfig(
                      ["settings", "observability", "environment"],
                      (config) =>
                        TelemetryExportMessage.ReceivedConfig({
                          saved: config.settings.observability,
                          running: config.observability,
                          canCheck: config.environment.capabilities.otlpEndpointCheck === true,
                        }),
                    ),
                    Stream.catch(() => Stream.empty),
                  ),
                ),
              ),
            ),
          ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const title = m(msg("OpenTelemetry export"));
      if (h.props.environmentId === null) {
        return Settings.Section(h, {
          title,
          id: "telemetry-export",
          children: [
            EnvironmentScopeNotice(h, {
              message: m(msg("Choose one environment to configure its telemetry exports.")),
              environments: h.props.environments ?? [],
              onPick: (environmentId) =>
                TelemetryExportMessage.PickedEnvironment({ environmentId }),
            }),
          ],
        });
      }
      const { saved, value } = values(model);
      const changed = changedKeys(model).length > 0;
      const disabled = model.saving || model.saved === null;
      return Settings.Section(h, {
        title,
        id: "telemetry-export",
        children: [
          h.form
            .class("grid gap-4 px-4 py-4 sm:px-5")
            .on("submit", () => TelemetryExportMessage.PressedSave(), { preventDefault: true })
            .children(
              h.p
                .class("text-xs text-muted-foreground")
                .children(
                  m(
                    msg(
                      "Send traces, metrics, and logs to an OTLP HTTP receiver. Restart the server to apply. Environment variables override these settings.",
                    ),
                  ),
                ),
              ...SIGNALS.map((descriptor) => {
                const { key, signal } = descriptor;
                const running = model.running?.[key] ?? "";
                const override = runningOverride(model.running, descriptor, m);
                const url = override?.url ?? value(key).trim();
                const check = model.canCheck ? endpointStatus(url, model.checks[key], m) : null;
                const status = override
                  ? {
                      label: check ? `${override.label} · ${check.label}` : override.label,
                      dot: check?.dot ?? "bg-muted-foreground/40",
                    }
                  : check;
                const runningNote =
                  saved[key] !== running || override?.variable
                    ? override?.variable
                      ? running
                        ? m(
                            msg`Running: ${{ url: running }} from ${{ variable: override.variable }}`,
                          )
                        : m(msg`Running: Disabled from ${{ variable: override.variable }}`)
                      : running
                        ? m(msg`Running: ${{ url: running }}`)
                        : m(msg("Running: Disabled"))
                    : null;
                const pending =
                  model.checks[key]?.url === url && model.checks[key]?.result === null;
                return h.div
                  .key(key)
                  .class("grid gap-1.5")
                  .children(
                    h.div
                      .class("flex items-center justify-between gap-3")
                      .children(
                        h.div
                          .class("flex items-center gap-1.5")
                          .children(
                            status
                              ? h.span.class(`size-1.5 shrink-0 rounded-full ${status.dot}`)
                              : null,
                            h.label
                              .attr("for", key)
                              .class("text-sm font-medium text-foreground")
                              .children(m(descriptor.label)),
                          ),
                        status
                          ? h.span.class("text-xs text-muted-foreground").children(status.label)
                          : null,
                      ),
                    h.div.class("flex gap-2").children(
                      Input(h, {
                        value: value(key),
                        size: "sm",
                        disabled,
                        onUpdate: (next) => TelemetryExportMessage.EditedUrl({ key, value: next }),
                      })
                        .attr("id", key)
                        .attr("type", "url")
                        .attr("pattern", "[Hh][Tt][Tt][Pp][Ss]?://.*")
                        .attr(
                          "title",
                          m(
                            msg(
                              "Enter an HTTP or HTTPS endpoint, or leave empty to disable export.",
                            ),
                          ),
                        )
                        .attr("placeholder", `http://localhost:4318/v1/${signal}`),
                      model.canCheck
                        ? Button(h, {
                            size: "sm",
                            variant: "outline",
                            disabled: !isHttpUrl(url) || pending,
                            onPress: TelemetryExportMessage.PressedTest({ key }),
                          }).children(m(msg("Test")))
                        : null,
                    ),
                    runningNote
                      ? h.p.class("break-all text-xs text-muted-foreground").children(runningNote)
                      : null,
                  );
              }),
              h.div.class("flex items-center justify-between gap-3").children(
                h.p
                  .attr("role", "status")
                  .class(model.error ? "text-xs text-destructive" : "text-xs text-muted-foreground")
                  .children(
                    model.error ??
                      (model.savedNotice ? m(msg("Saved. Restart the server to apply.")) : null),
                  ),
                h.div.class("flex shrink-0 gap-2").children(
                  Button(h, {
                    size: "xs",
                    variant: "outline",
                    disabled: !changed || model.saving,
                    onPress: TelemetryExportMessage.PressedDiscard(),
                  }).children(m(msg("Discard"))),
                  Button(h, {
                    size: "xs",
                    type: "submit",
                    disabled: !changed || model.saving,
                  }).children(model.saving ? m(msg("Saving…")) : m(msg("Save"))),
                ),
              ),
            ),
        ],
      });
    },
  })
  .pipe(Component.provide(CheckOtlpEndpoint.layer), Component.provide(SaveObservability.layer));
