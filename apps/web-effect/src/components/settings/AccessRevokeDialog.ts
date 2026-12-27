import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  type AccessEnvironment,
  accessFailureMessage,
  type DeviceRevocation,
  deviceRevocationFailure,
  otherClientsRevocationFailure,
  revokeDevice,
  revokeOnEnvironments,
} from "@t3tools/client-runtime/access-matrix";
import { revokedOtherClientsMessage } from "@t3tools/client-runtime/environment-access";
import { AuthAccessWriteScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { textDirection } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";

import { AgentsAccessTag, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import * as Environments from "../../services/Environments.ts";
import * as EnvironmentServices from "../../services/EnvironmentServices.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { Button, Checkbox, Dialog, Spinner, Toast } from "../../ui/index.ts";

/** What a confirmed revoke writes. */
export const RevokeRun = Schema.Union([
  Schema.TaggedStruct("Device", {
    proofKey: Schema.String,
    name: Schema.String,
    targets: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  }),
  Schema.TaggedStruct("Session", {
    environmentId: EnvironmentId,
    label: Schema.String,
    sessionId: AuthSessionId,
  }),
  Schema.TaggedStruct("Others", {
    targets: Schema.Array(Schema.Struct({ environmentId: EnvironmentId, label: Schema.String })),
  }),
]);
export type RevokeRun = typeof RevokeRun.Type;

/** apps/web's RevokeStep: a question, or what went wrong with a way to try the rest again. */
export const RevokeStep = Schema.Struct({
  title: Schema.String,
  message: Schema.String,
  confirm: Schema.String,
  failed: Schema.Boolean,
  /**
   * The environment whose approval for new devices the dialog offers to turn on first: without it
   * a revoked T3 Connect device signs straight back in.
   */
  requireApproval: Schema.NullOr(EnvironmentId),
  run: RevokeRun,
});
export type RevokeStep = typeof RevokeStep.Type;

const RevokeOutcome = Schema.Union([
  /** `revoked` counts what Sign out all other clients ended; null for the other revokes. */
  Schema.TaggedStruct("Done", { revoked: Schema.NullOr(Schema.Number) }),
  Schema.TaggedStruct("Failed", {
    title: Schema.String,
    message: Schema.String,
    run: RevokeRun,
  }),
]);

const errorCause = (error: SettingsAgentsApi.SettingsAgentsError) =>
  error._tag === "SettingsAgentsRequestError" ? error.cause : error;

const failedMessage = (
  result: Exit.Exit<unknown, SettingsAgentsApi.SettingsAgentsError>,
  label: string,
  m: ReturnType<typeof messagesFor>,
) =>
  (Exit.isFailure(result)
    ? Option.match(Exit.findErrorOption(result), {
        onNone: () => null,
        onSome: (error) => accessFailureMessage(errorCause(error), label, m),
      })
    : null) ?? m(msg("The action could not be completed. Try again."));

class RunRevoke extends Command.Service<RunRevoke>()("settings/AccessRevokeDialog/RunRevoke", {
  args: { run: RevokeRun, locale: Schema.String },
  success: RevokeOutcome,
  invalidates: () => [AgentsAccessTag],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const environments = yield* Environments.Environments;
      const context = yield* Effect.context<
        SettingsAgentsApi.SettingsAgentsApi | EnvironmentServices.EnvironmentServices
      >();
      const inEnvironment = <A>(
        environmentId: EnvironmentId,
        use: (
          api: SettingsAgentsApi.SettingsAgentsApi["Service"],
        ) => Effect.Effect<A, SettingsAgentsApi.SettingsAgentsError>,
      ) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, use),
        ).pipe(Effect.provideContext(context));
      // Read when the revoke runs, as apps/web's readEnvironmentScope.
      const canWrite = (environmentId: EnvironmentId) =>
        environments.sessionGrants(environmentId).pipe(
          Effect.map(
            (grants) => grants.authenticated && grants.scopes.includes(AuthAccessWriteScope),
          ),
          Effect.orElseSucceed(() => false),
        );
      return ({ run, locale }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          if (run._tag === "Session") {
            const title = m(msg("Could not revoke client access"));
            const failed = (message: string) => ({ _tag: "Failed", title, message, run }) as const;
            if (!(yield* canWrite(run.environmentId))) {
              return failed(m(msg("This connection does not have permission to manage access.")));
            }
            const result = yield* Effect.exit(
              inEnvironment(run.environmentId, (api) => api.revokeClientSession(run.sessionId)),
            );
            return Exit.isSuccess(result)
              ? ({ _tag: "Done", revoked: null } as const)
              : failed(failedMessage(result, run.label, m));
          }
          const runPromiseExit = Effect.runPromiseExitWith(yield* Effect.context<never>());
          const connected = new Set(
            Option.getOrElse(yield* Stream.runHead(environments.entries), () => [])
              .filter((entry) => entry.phase === "connected")
              .map((entry) => entry.environmentId),
          );
          const writable = new Set(
            (yield* Effect.forEach(run.targets, ({ environmentId }) =>
              Effect.map(canWrite(environmentId), (can) => (can ? [environmentId] : [])),
            )).flat(),
          );
          const left = (failed: ReadonlyArray<{ readonly environment: AccessEnvironment }>) => {
            const ids = new Set(failed.map(({ environment }) => environment.environmentId));
            return run.targets.filter(({ environmentId }) => ids.has(environmentId));
          };
          if (run._tag === "Others") {
            let revoked = 0;
            // revokeOnEnvironments reads only the id and label of each target.
            const outcome = yield* Effect.promise(() =>
              revokeOnEnvironments(run.targets as ReadonlyArray<AccessEnvironment>, {
                isConnected: (environmentId) => connected.has(environmentId),
                canWrite: (environmentId) => writable.has(environmentId),
                revoke: (environmentId) =>
                  runPromiseExit(
                    inEnvironment(environmentId, (api) => api.revokeOtherClientSessions),
                  ).then((exit) => {
                    if (Exit.isSuccess(exit)) revoked += exit.value;
                    return AsyncResult.fromExit(Exit.mapError(exit, errorCause));
                  }),
              }),
            );
            const failure = otherClientsRevocationFailure(outcome, m);
            // A partial failure names what was revoked itself.
            return failure === null
              ? ({ _tag: "Done", revoked } as const)
              : ({
                  _tag: "Failed",
                  ...failure,
                  run: { ...run, targets: left(outcome.failed) },
                } as const);
          }
          // revokeDevice reads only the id and label of each target.
          const targets = run.targets as ReadonlyArray<AccessEnvironment>;
          const revocation: DeviceRevocation = {
            proofKey: run.proofKey,
            name: run.name,
            targets,
            locked: [],
            unknown: [],
          };
          const outcome = yield* Effect.promise(() =>
            revokeDevice(revocation, targets, {
              isConnected: (environmentId) => connected.has(environmentId),
              canWrite: (environmentId) => writable.has(environmentId),
              revoke: (environmentId, proofKey) =>
                runPromiseExit(
                  inEnvironment(environmentId, (api) => api.revokeConnectDevice(proofKey)),
                ).then((exit) => AsyncResult.fromExit(Exit.mapError(exit, errorCause))),
            }),
          );
          const failure = deviceRevocationFailure(outcome, run.name, m);
          if (failure === null) return { _tag: "Done", revoked: null } as const;
          return {
            _tag: "Failed",
            ...failure,
            run: { ...run, targets: left(outcome.failed) },
          } as const;
        });
    }),
  );
}

/** Turns on approval for new T3 Connect devices; fails with why it wasn't saved. */
class RequireApproval extends Command.Service<RequireApproval>()(
  "settings/AccessRevokeDialog/RequireApproval",
  {
    args: { environmentId: EnvironmentId },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const context = yield* Effect.context<
        SettingsAgentsApi.SettingsAgentsApi | EnvironmentServices.EnvironmentServices
      >();
      return ({ environmentId }) =>
        EnvironmentServices.inEnvironment(environmentId)(
          Effect.flatMap(SettingsAgentsApi.SettingsAgentsApi, (api) =>
            api.saveServerSettings({ requireConnectDeviceApproval: true }),
          ),
        ).pipe(Effect.asVoid, Effect.provideContext(context));
    }),
  );
}

export const AccessRevokeDialogEvents = UiSchema.TaggedEnum({
  /** Closed without finishing: cancelled, or closed on a failure. */
  Closed: {},
  /** Everything it was asked to revoke is revoked. */
  Revoked: {},
});

const AccessRevokeMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  ToggledApproval: { checked: Schema.Boolean },
  PressedConfirm: {},
  CompletedRequireApproval: { error: Schema.NullOr(Schema.String) },
  CompletedRevoke: { outcome: RevokeOutcome },
});

/** apps/web's AccessRevokeDialog: asks before anything is revoked, and stays open to try again. */
export const AccessRevokeDialog = Html.component({
  name: "AccessRevokeDialog",
  props: Schema.Struct({ step: RevokeStep }),
  model: Schema.Struct({ step: RevokeStep, busy: Schema.Boolean, approval: Schema.Boolean }),
  message: AccessRevokeMessage,
  events: AccessRevokeDialogEvents,
  reads: { i18n: I18n },
  restore: false,
})
  .make({
    init: ({ props }) => ({ step: props.step, busy: false, approval: true }),
    update: {
      RequestedClose: ($) => ($.model.busy ? $.model : $.emit(AccessRevokeDialogEvents.Closed())),
      ToggledApproval: ($, { checked }) => $.evolve({ approval: checked }),
      PressedConfirm: ($) => {
        const { step, busy, approval } = $.model;
        if (busy) return $.model;
        const started = $.evolve({ busy: true });
        if (approval && step.requireApproval !== null) {
          return started.run(
            RequireApproval.make({ environmentId: step.requireApproval }).pipe(
              Command.match({
                onSuccess: () => AccessRevokeMessage.CompletedRequireApproval({ error: null }),
                onFailure: (error) =>
                  AccessRevokeMessage.CompletedRequireApproval({
                    error: SettingsAgentsApi.settingsAgentsErrorText(error),
                  }),
              }),
            ),
          );
        }
        return started.run(
          RunRevoke.make({ run: step.run, locale: $.reads.i18n.locale }).pipe(
            Command.map((outcome) => AccessRevokeMessage.CompletedRevoke({ outcome })),
          ),
        );
      },
      CompletedRequireApproval: ($, { error }) => {
        if (error === null) {
          return $.run(
            RunRevoke.make({ run: $.model.step.run, locale: $.reads.i18n.locale }).pipe(
              Command.map((outcome) => AccessRevokeMessage.CompletedRevoke({ outcome })),
            ),
          );
        }
        const m = messagesFor($.reads.i18n.locale);
        return $.evolve({ busy: false }).send(
          Toast.Owner,
          Toast.add({
            id: "access-revoke:approval",
            variant: "error",
            title: m(msg("Setting not saved")),
            description: error,
          }),
        );
      },
      CompletedRevoke: ($, { outcome }) => {
        const m = messagesFor($.reads.i18n.locale);
        if (outcome._tag === "Done") {
          const done = $.emit(AccessRevokeDialogEvents.Revoked());
          return outcome.revoked === null
            ? done
            : done.send(
                Toast.Owner,
                Toast.add({
                  id: "access:revoke-others",
                  variant: "success",
                  title: revokedOtherClientsMessage(outcome.revoked, m),
                  description: m(
                    msg("Other paired clients will need a new pairing link before reconnecting."),
                  ),
                }),
              );
        }
        return $.evolve({
          busy: false,
          step: {
            ...$.model.step,
            title: outcome.title,
            message: outcome.message,
            confirm: m(msg("Try again")),
            failed: true,
            run: outcome.run,
          },
        });
      },
    },
    view: (h, { step, busy, approval }) => {
      const m = messagesFor(h.reads.i18n.locale);
      return Dialog.AlertRoot(h, {
        key: "access-revoke",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => AccessRevokeMessage.RequestedClose() }),
        view: (dialog) =>
          Dialog.AlertContent(h, dialog, {
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).attr("dir", textDirection(step.title)).children(step.title),
                Dialog.Description(h, dialog).children(
                  h.span
                    .class("block whitespace-pre-line")
                    .attr("dir", textDirection(step.message))
                    .children(step.message),
                ),
                step.requireApproval === null
                  ? null
                  : h.label.class("mt-2 flex cursor-pointer items-start gap-3 text-left").children(
                      h.span.class("mt-0.5 flex").children(
                        Checkbox(h, {
                          key: "require-approval",
                          checked: approval,
                          disabled: busy,
                          label: m(msg("Require approval for new devices")),
                          onCheckedChange: (checked) =>
                            AccessRevokeMessage.ToggledApproval({ checked }),
                        }),
                      ),
                      h.span
                        .class("min-w-0")
                        .children(
                          h.span
                            .class("block text-sm font-medium text-foreground")
                            .children(m(msg("Require approval for new devices"))),
                          h.span
                            .class("block text-xs text-muted-foreground")
                            .children(
                              m(
                                msg(
                                  "The device has to be approved here before it can connect again.",
                                ),
                              ),
                            ),
                        ),
                    ),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  disabled: busy,
                  onPress: AccessRevokeMessage.RequestedClose(),
                }).children(step.failed ? m(msg("Close")) : m(msg("Cancel"))),
                Button(h, {
                  variant: "destructive",
                  disabled: busy,
                  onPress: AccessRevokeMessage.PressedConfirm(),
                }).children(busy ? Spinner(h, { resolve: m }) : null, step.confirm),
              ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide([RunRevoke.layer, RequireApproval.layer]));
