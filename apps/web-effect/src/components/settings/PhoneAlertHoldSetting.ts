import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Query from "effect/ui/Query";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import {
  PHONE_ALERT_HOLD_DESCRIPTION,
  phoneAlertHoldTargets,
} from "@t3tools/client-runtime/phone-alert-hold";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ServerConfig as ServerConfigSchema } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";

import { hasCloudPublicConfig } from "../../cloud/publicConfig.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetManagedTunnel } from "../../queries/settings/GetManagedTunnel.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as ServerSettingsApi from "../../services/ServerSettingsApi.ts";
import { Settings, Switch, Toast } from "../../ui/index.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";

// Port of apps/web/src/components/settings/PhoneAlertHoldSetting.tsx.

const PhoneAlertEnvironment = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  primary: Schema.Boolean,
  serverConfig: Schema.NullOr(ServerConfigSchema.mapFields(Struct.omit(["providers"]))),
  /** The session grants `settings:write` there. */
  canWrite: Schema.Boolean,
});
type PhoneAlertEnvironment = typeof PhoneAlertEnvironment.Type;

/** Each connected environment's config and whether this session may write its settings. */
export class GetPhoneAlertHoldEnvironments extends Query.StreamService<GetPhoneAlertHoldEnvironments>()(
  "settings/GetPhoneAlertHoldEnvironments",
  { success: Schema.Array(PhoneAlertEnvironment) },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        ServerConfig.ServerConfig | EnvironmentServices.EnvironmentServices
      >();
      const follow = (entry: Environments.EnvironmentEntry) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const grants = yield* Effect.result(environments.sessionGrants(entry.environmentId));
            const canWrite =
              grants._tag === "Success" &&
              grants.success.authenticated &&
              grants.success.scopes.includes(AuthSettingsWriteScope);
            return Stream.unwrap(
              EnvironmentServices.inEnvironment(entry.environmentId)(
                Effect.map(ServerConfig.ServerConfig, (service) => service.config),
              ),
            ).pipe(
              Stream.provideContext(context),
              Stream.map(({ providers: _, ...rest }) => rest),
              Stream.catchCause(() => Stream.succeed(null)),
              Stream.map((serverConfig): PhoneAlertEnvironment => ({
                environmentId: entry.environmentId,
                label: entry.label,
                primary: entry.primary,
                serverConfig,
                canWrite,
              })),
            );
          }),
        );
      return () =>
        environments.entries.pipe(
          Stream.map((entries) => entries.filter((entry) => entry.phase === "connected")),
          Stream.changesWith(
            (left, right) =>
              left.length === right.length &&
              left.every(
                (entry, index) =>
                  entry.environmentId === right[index]!.environmentId &&
                  entry.label === right[index]!.label,
              ),
          ),
          Stream.switchMap((connected) =>
            connected.length === 0
              ? Stream.succeed<ReadonlyArray<PhoneAlertEnvironment>>([])
              : Stream.zipLatestAll(...connected.map(follow)),
          ),
        );
    }),
  );
}

const SaveResult = Schema.Struct({
  saved: Schema.Array(EnvironmentId),
  failed: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, reason: Schema.String })),
});

/** One write per environment, all at once; one that fails doesn't stop the others. */
class SavePhoneAlertHold extends Command.Service<SavePhoneAlertHold>()(
  "settings/SavePhoneAlertHold",
  {
    args: { on: Schema.Boolean, environmentIds: Schema.Array(EnvironmentId) },
    success: SaveResult,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServices | ServerSettingsApi.ServerSettingsApi
      >();
      return ({ on, environmentIds }) =>
        Effect.forEach(
          environmentIds,
          (environmentId) =>
            EnvironmentServices.inEnvironment(environmentId)(
              Effect.flatMap(Effect.service(ServerSettingsApi.ServerSettingsApi), (api) =>
                api.updateServerSettings({ holdPhoneAlertsAtComputer: on }),
              ),
            ).pipe(
              Effect.provideContext(context),
              Effect.as({ environmentId, reason: null }),
              Effect.catch((error) =>
                Effect.succeed({
                  environmentId,
                  reason: ServerSettingsApi.serverSettingsErrorText(error),
                }),
              ),
            ),
          { concurrency: "unbounded" },
        ).pipe(
          Effect.map((results) => ({
            saved: results.flatMap(({ environmentId, reason }) =>
              reason === null ? [environmentId] : [],
            ),
            failed: results.flatMap(({ environmentId, reason }) =>
              reason === null ? [] : [{ environmentId, reason }],
            ),
          })),
        );
    }),
  );
}

const PhoneAlertHoldMessage = UiSchema.TaggedEnum({
  Toggled: { on: Schema.Boolean },
  Saved: { result: SaveResult },
});

/** apps/web's publishes: the primary's T3 Connect link publishes agent activity. */
const publishingIdOf = (
  environments: ReadonlyArray<PhoneAlertEnvironment>,
  tunnel: AsyncResult.AsyncResult<{ readonly publishAgentActivity?: boolean } | null, unknown>,
) => {
  const link = Option.getOrNull(AsyncResult.value(tunnel));
  return link?.publishAgentActivity === true
    ? (environments.find((environment) => environment.primary)?.environmentId ?? null)
    : null;
};

const targetsOf = (
  environments: ReadonlyArray<PhoneAlertEnvironment>,
  publishingId: EnvironmentId | null,
) =>
  phoneAlertHoldTargets(
    environments.map((environment) => ({
      ...environment,
      connection: { phase: "connected" as const },
    })),
    (id) =>
      environments.some((environment) => environment.environmentId === id && environment.canWrite),
    publishingId,
  );

/** One switch for every environment that publishes activity to phones. */
export const PhoneAlertHoldSetting = Html.component({
  name: "PhoneAlertHoldSetting",
  model: Schema.Struct({ saving: Schema.NullOr(Schema.Boolean) }),
  message: PhoneAlertHoldMessage,
  reads: { i18n: I18n },
  queries: {
    environments: { query: GetPhoneAlertHoldEnvironments, args: () => ({}) },
    tunnel: {
      query: GetManagedTunnel,
      args: ({ queries }) => {
        const primary = Option.getOrElse(AsyncResult.value(queries.environments), () => []).find(
          (environment) => environment.primary,
        );
        return hasCloudPublicConfig() && primary !== undefined
          ? { environmentId: primary.environmentId }
          : undefined;
      },
    },
  },
  restore: () => ({ saving: null }),
})
  .make({
    init: () => ({ saving: null }),
    update: {
      Toggled: ($, { on }) => {
        if ($.model.saving !== null) return $.model;
        const environments = Option.getOrElse(AsyncResult.value($.queries.environments), () => []);
        const targets = targetsOf(environments, publishingIdOf(environments, $.queries.tunnel));
        const m = messagesFor($.reads.i18n.locale);
        const environmentIds = scopedSwitch(targets, m)
          .writes(on)
          .map(({ environmentId }) => environmentId);
        if (environmentIds.length === 0) return $.model;
        return $.evolve({ saving: on }).run(
          SavePhoneAlertHold.make({ on, environmentIds }).pipe(
            Command.map((result) => PhoneAlertHoldMessage.Saved({ result })),
          ),
        );
      },
      Saved: ($, { result }) => {
        const m = messagesFor($.reads.i18n.locale);
        const environments = Option.getOrElse(AsyncResult.value($.queries.environments), () => []);
        const environment = (environmentId: EnvironmentId) => ({
          environmentId,
          label:
            environments.find((candidate) => candidate.environmentId === environmentId)?.label ??
            "",
          machine: "server" as const,
          online: true,
        });
        const failure = environmentWriteFailure(
          {
            saved: result.saved.map(environment),
            failed: result.failed.map(({ environmentId, reason }) => ({
              environment: environment(environmentId),
              reason: () => reason,
            })),
          },
          m,
        );
        const next = $.evolve({ saving: null });
        return failure === null
          ? next
          : next.send(
              Toast.Owner,
              Toast.add({
                id: "phone-alert-hold:save-failed",
                variant: "error",
                title: failure.title,
                description: failure.message,
              }),
            );
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const environments = Option.getOrElse(AsyncResult.value(h.queries.environments), () => []);
      const targets = targetsOf(environments, publishingIdOf(environments, h.queries.tunnel));
      if (targets.length === 0) return h.span.class("hidden");
      const state = scopedSwitch(targets, m);
      const saving = model.saving;
      const title = settingTitle("phone-alert-hold", m);
      return Settings.Row(h, {
        id: "phone-alert-hold",
        title,
        description: m(PHONE_ALERT_HOLD_DESCRIPTION),
        status: state.note,
        control: Switch(h, {
          checked: saving ?? state.value,
          mixed: saving === null && state.mixed,
          disabled: state.disabled || saving !== null,
          label: title,
          onCheckedChange: (on) => PhoneAlertHoldMessage.Toggled({ on }),
        }),
      });
    },
  })
  .pipe(
    Component.provide([
      GetPhoneAlertHoldEnvironments.layer,
      GetManagedTunnel.layer,
      SavePhoneAlertHold.layer,
    ]),
  );
