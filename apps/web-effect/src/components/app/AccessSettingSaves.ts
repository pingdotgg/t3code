import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import { environmentWriteFailure } from "@t3tools/client-runtime/environment-matrix";
import { MarkedText, resolveMarkedText } from "@t3tools/client-runtime/errors";
import { isManagedTunnelActive } from "@t3tools/client-runtime/t3-connect-state";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import * as T3Connect from "../../services/T3Connect.ts";
import { Toast } from "../../ui/index.ts";
import { CloudLinkTag } from "../cloud/t3ConnectCommands.ts";
import {
  AccessSaveEvent,
  AccessSaveRequest,
  AccessSaveResult,
  AccessSettingId,
  AccessSettingSaves as SavesService,
  accessSettingRetryToastId,
} from "../settings/accessSettingSaves.ts";

const OUT_OF_TUNNELS: MarkedText = [msg("Your T3 Connect account is out of tunnels.")];
const UNREAD: MarkedText = [msg("Wait until the current T3 Connect settings can be read.")];
/** Failed saves kept for their toast's Try again; a toast closed without it leaves one behind. */
const KEPT_FAILURES = 20;

/** apps/web's createAccessSettingWriter: one write per environment, all at once. */
class SaveAccessSetting extends Command.Service<SaveAccessSetting>()(
  "app/AccessSettingSaves/SaveAccessSetting",
  {
    args: AccessSaveRequest.fields,
    success: AccessSaveResult,
    // A link write sends the settings it doesn't change too, so each waits for the one before.
    mode: "queue",
    invalidates: () => [CloudLinkTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const connect = yield* T3Connect.T3Connect;
      const context = yield* Effect.context<
        EnvironmentServices.EnvironmentServices | SettingsAgentsApi.SettingsAgentsApi
      >();
      const saveSetting = (environmentId: EnvironmentId, id: "approval" | "preview", on: boolean) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(Effect.service(SettingsAgentsApi.SettingsAgentsApi), (api) =>
            api.saveServerSettings(
              id === "approval"
                ? { requireConnectDeviceApproval: on }
                : { enablePreviewTunnel: on },
            ),
          ),
        ).pipe(
          Effect.provideContext(context),
          Effect.as(null),
          Effect.catch((error) =>
            Effect.succeed<MarkedText>([SettingsAgentsApi.settingsAgentsErrorText(error)]),
          ),
        );
      const saveLink = Effect.fn("SaveAccessSetting.saveLink")(function* (
        environmentId: EnvironmentId,
        id: "tunnel" | "activity" | "webhooks",
        on: boolean,
        throughTunnel: boolean,
      ) {
        // Read again first, so the write can't put back what another device changed.
        const link = Option.getOrNull(yield* connect.linkState(environmentId).pipe(Effect.option));
        if (link === null) return UNREAD;
        const discovered = Option.getOrNull(yield* Stream.runHead(connect.discovery));
        const kind = discovered?.environments.get(environmentId)?.environment.endpoint.providerKind;
        const outcome = yield* connect.reconcile(environmentId, {
          managedTunnel: id === "tunnel" ? on : isManagedTunnelActive(link, kind),
          publish: id === "activity" ? on : link.publishAgentActivity,
          ...(id === "webhooks" ? { holdWebhooksWhileOffline: on } : {}),
          throughTunnel: id === "tunnel" && !on && throughTunnel,
        });
        if (outcome.ok) return null;
        if (outcome.tunnelLimit !== null) return OUT_OF_TUNNELS;
        return outcome.reason ?? outcome.error ?? [msg("Could not update T3 Connect access.")];
      });
      return ({ id, on, targets }) =>
        Effect.forEach(
          targets,
          ({ environmentId, throughTunnel }) =>
            Effect.map(
              id === "approval" || id === "preview"
                ? saveSetting(environmentId, id, on)
                : saveLink(environmentId, id, on, throughTunnel),
              (reason) => ({ environmentId, reason }),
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

class PublishAccessSaveEvent extends Command.Service<PublishAccessSaveEvent>()(
  "app/AccessSettingSaves/Publish",
  { args: { event: AccessSaveEvent }, success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(SavesService),
      (saves) =>
        ({ event }) =>
          Effect.as(saves.publish(event), Component.noop),
    ),
  );
}

const AccessSettingSavesMessage = UiSchema.TaggedEnum({
  ReceivedRequest: { request: AccessSaveRequest },
  ReceivedRetry: { toastId: Schema.String },
  CompletedSave: { save: Schema.Number, request: AccessSaveRequest, result: AccessSaveResult },
});
const Msg = AccessSettingSavesMessage;

const Model = Schema.Struct({
  saves: Schema.Number,
  running: Schema.Array(Schema.Struct({ save: Schema.Number, id: AccessSettingId })),
  /** Each switch's newest save: an older one's failure would only undo what was picked after. */
  latest: Schema.Array(Schema.Struct({ save: Schema.Number, id: AccessSettingId })),
  failed: Schema.Array(Schema.Struct({ toastId: Schema.String, request: AccessSaveRequest })),
});
type Model = typeof Model.Type;

const start = (model: Model, request: AccessSaveRequest) => {
  const save = model.saves + 1;
  // Each start drops its switch's failure, so there is at most one.
  const superseded = model.failed.find((entry) => entry.request.id === request.id);
  return {
    model: {
      ...model,
      saves: save,
      running: [...model.running, { save, id: request.id }],
      latest: [...model.latest.filter(({ id }) => id !== request.id), { save, id: request.id }],
      failed: model.failed.filter((entry) => entry !== superseded),
    },
    close: superseded?.toastId ?? null,
    commands: [
      PublishAccessSaveEvent.make({
        event: {
          _tag: "Started",
          save,
          id: request.id,
          on: request.on,
          environmentIds: request.targets.map(({ environmentId }) => environmentId),
        },
      }),
      SaveAccessSetting.make(request).pipe(
        Command.map((result) => Msg.CompletedSave({ save, request, result })),
      ),
    ] as const,
  };
};

/** Runs Sharing & access saves for the whole app, and owns their failure toasts. */
export const AccessSettingSaves = Html.component({
  name: "AccessSettingSaves",
  model: Model,
  message: AccessSettingSavesMessage,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: () => ({ saves: 0, running: [], latest: [], failed: [] }),
    update: {
      ReceivedRequest: ($, { request }) => {
        const started = start($.model, request);
        const next = $.evolve(started.model).run(...started.commands);
        return started.close === null ? next : next.send(Toast.Owner, Toast.close(started.close));
      },
      ReceivedRetry: ($, { toastId }) => {
        const failure = $.model.failed.find((entry) => entry.toastId === toastId);
        const closed = $.send(Toast.Owner, Toast.close(toastId));
        if (failure === undefined) return closed;
        const model = {
          ...$.model,
          failed: $.model.failed.filter((entry) => entry !== failure),
        };
        if (model.running.some(({ id }) => id === failure.request.id)) {
          return closed.evolve(model);
        }
        const started = start(model, failure.request);
        const next = closed.evolve(started.model).run(...started.commands);
        return started.close === null ? next : next.send(Toast.Owner, Toast.close(started.close));
      },
      CompletedSave: ($, { save, request, result }) => {
        const m = messagesFor($.reads.i18n.locale);
        const { id, on, targets } = request;
        const environment = (environmentId: EnvironmentId) => ({
          environmentId,
          label: targets.find((target) => target.environmentId === environmentId)?.label ?? "",
          machine: "server" as const,
          online: true,
        });
        const failure = environmentWriteFailure(
          {
            saved: result.saved.map(environment),
            failed: result.failed.map(({ environmentId, reason }) => ({
              environment: environment(environmentId),
              reason: (resolve) => resolveMarkedText(reason, resolve),
            })),
          },
          m,
        );
        const toastId = accessSettingRetryToastId(save);
        const newest = $.model.latest.some((entry) => entry.id === id && entry.save === save);
        const kept = failure === null || !newest ? null : failure;
        const next = $.evolve({
          running: (running) => running.filter((entry) => entry.save !== save),
          failed: (failed) =>
            kept === null
              ? failed
              : [
                  ...failed,
                  {
                    toastId,
                    request: {
                      id,
                      on,
                      targets: targets.filter((target) =>
                        result.failed.some(
                          ({ environmentId }) => environmentId === target.environmentId,
                        ),
                      ),
                    },
                  },
                ].slice(-KEPT_FAILURES),
        }).run(PublishAccessSaveEvent.make({ event: { _tag: "Completed", save, id, on, result } }));
        return kept === null
          ? next
          : next.send(
              Toast.Owner,
              Toast.add({
                id: toastId,
                variant: "error",
                title: kept.title,
                description: kept.message,
              }),
            );
      },
    },
    subscriptions: () => [
      Subscription.make(
        "access-setting-saves:requests",
        Stream.unwrap(
          Effect.map(Effect.service(SavesService), (saves) =>
            saves.requests.pipe(Stream.map((request) => Msg.ReceivedRequest({ request }))),
          ),
        ),
      ),
      Subscription.make(
        "access-setting-saves:retries",
        Stream.unwrap(
          Effect.map(Effect.service(SavesService), (saves) =>
            saves.retries.pipe(Stream.map((toastId) => Msg.ReceivedRetry({ toastId }))),
          ),
        ),
      ),
    ],
    view: (h) => h.span.class("hidden"),
  })
  .pipe(Component.provide([SaveAccessSetting.layer, PublishAccessSaveEvent.layer]));
