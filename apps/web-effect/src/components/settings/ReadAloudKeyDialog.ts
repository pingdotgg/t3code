import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechApiKey,
  CloudSpeechSynthesisProvider,
  EnvironmentId,
  READ_ALOUD_LABELS,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { msg } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { GetCloudSpeechKeys } from "../../queries/settings/GetCloudSpeechKeys.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import * as SettingsCoreApi from "../../services/SettingsCoreApi.ts";
import { Button, Dialog, Input, Label } from "../../ui/index.ts";
import { OpenRouterSignIn } from "./OpenRouterSignIn.ts";

const isApiKey = Schema.is(CloudSpeechApiKey);

/**
 * apps/web's SecretInput: masked with CSS instead of `type=password`, so browsers and password
 * managers do not offer to save an API key as a site password. The placeholder stays readable.
 */
export const SECRET_INPUT_CLASS =
  "[&:not(:placeholder-shown)]:[-webkit-text-security:disc] [&:not(:placeholder-shown)]:[text-security:disc]";

const ReadAloudKeyDialogMessage = UiSchema.TaggedEnum({
  UpdatedKeyDraft: { value: Schema.Redacted(Schema.String) },
  PressedSubmit: {},
  PressedUseSavedKey: {},
  PressedRemoveKey: {},
  PressedConfirmRemoveKey: {},
  PressedRetryKeys: {},
  PressedCancel: {},
  SignedIn: {},
  SucceededSaveKey: {},
  FailedSaveKey: {},
});

const ReadAloudKeyDialogEvents = UiSchema.TaggedEnum({
  Closed: {},
  /** Read aloud should switch to the dialog's provider. */
  Enabled: {},
});

/** Saves or removes the environment's key for the provider, shared with dictation. */
class SaveReadAloudKey extends Command.Service<SaveReadAloudKey>()("t3/settings/SaveReadAloudKey", {
  args: {
    environmentId: EnvironmentId,
    provider: CloudSpeechSynthesisProvider,
    key: Schema.NullOr(Schema.Redacted(Schema.String)),
  },
  success: ReadAloudKeyDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsCoreApi.SettingsCoreApi;
      return ({ environmentId, provider, key }) =>
        api.setCloudSpeechKey(environmentId, provider, key).pipe(
          Effect.match({
            onSuccess: () => ReadAloudKeyDialogMessage.SucceededSaveKey(),
            onFailure: () => ReadAloudKeyDialogMessage.FailedSaveKey(),
          }),
        );
    }),
  );
}

/** Reads the environment's saved keys again after a failed read. */
class RetryReadAloudKeys extends Command.Service<RetryReadAloudKeys>()(
  "t3/settings/RetryReadAloudKeys",
  { success: Component.Noop },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(() => GetCloudSpeechKeys.invalidate().pipe(Effect.as(Component.noop))),
  );
}

/**
 * apps/web's ReadAloudKeyDialog: confirms a hosted read-aloud provider, saving the environment's
 * shared key when it has none. Secret-provider references are not offered, as in dictation's.
 */
export const ReadAloudKeyDialog = Html.component({
  name: "ReadAloudKeyDialog",
  props: Schema.Struct({
    provider: CloudSpeechSynthesisProvider,
    environmentId: EnvironmentId,
    environmentLabel: Schema.String,
    connected: Schema.Boolean,
    /** Read aloud already uses this provider here, so the dialog only manages its key. */
    active: Schema.Boolean,
  }),
  model: Schema.Struct({
    /** `Redacted`, so the Router never writes this dialog's state into history. */
    draft: Schema.Redacted(Schema.String),
    remove: Schema.Boolean,
    busy: Schema.Boolean,
    failed: Schema.Boolean,
    /** The save also switches read aloud to this provider. */
    enableOnSave: Schema.Boolean,
  }),
  message: ReadAloudKeyDialogMessage,
  events: ReadAloudKeyDialogEvents,
  reads: { i18n: I18n },
  queries: {
    keys: {
      query: GetCloudSpeechKeys,
      args: ({ props }) => (props.connected ? { environmentId: props.environmentId } : undefined),
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => (props.connected ? { environmentId: props.environmentId } : undefined),
    },
  },
  restore: false,
})
  .make({
    init: () => ({
      draft: Redacted.make(""),
      remove: false,
      busy: false,
      failed: false,
      enableOnSave: false,
    }),
    update: {
      UpdatedKeyDraft: ($, { value }) => $.evolve({ draft: value, failed: false }),
      PressedSubmit: ($) => {
        const key = Redacted.value($.model.draft).trim();
        if ($.model.busy || !isApiKey(key)) return $;
        return $.evolve({ busy: true, failed: false, enableOnSave: !$.props.active }).run(
          SaveReadAloudKey.make({
            environmentId: $.props.environmentId,
            provider: $.props.provider,
            key: Redacted.make(key),
          }),
        );
      },
      PressedUseSavedKey: ($) =>
        $.emit(ReadAloudKeyDialogEvents.Enabled()).emit(ReadAloudKeyDialogEvents.Closed()),
      PressedRemoveKey: ($) => $.evolve({ remove: true }),
      PressedConfirmRemoveKey: ($) =>
        $.evolve({ busy: true, failed: false, enableOnSave: false }).run(
          SaveReadAloudKey.make({
            environmentId: $.props.environmentId,
            provider: $.props.provider,
            key: null,
          }),
        ),
      PressedRetryKeys: ($) => $.run(RetryReadAloudKeys.make({})),
      PressedCancel: ($) => ($.model.busy ? $ : $.emit(ReadAloudKeyDialogEvents.Closed())),
      SignedIn: ($) =>
        ($.props.active ? $ : $.emit(ReadAloudKeyDialogEvents.Enabled())).emit(
          ReadAloudKeyDialogEvents.Closed(),
        ),
      SucceededSaveKey: ($) => {
        const step = $.evolve({ busy: false });
        return ($.model.enableOnSave ? step.emit(ReadAloudKeyDialogEvents.Enabled()) : step).emit(
          ReadAloudKeyDialogEvents.Closed(),
        );
      },
      FailedSaveKey: ($) => $.evolve({ busy: false, failed: true }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { provider, environmentLabel: environment, active } = h.props;
      const name = READ_ALOUD_LABELS[provider];
      const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
      const grants = AsyncResult.isSuccess(h.queries.grants) ? h.queries.grants.value : null;
      const canUse = grantsScope(grants, AuthOrchestrationOperateScope);
      const canManage = grantsScope(grants, AuthSettingsWriteScope);
      const connected = h.props.connected && canUse;
      const keys = AsyncResult.isSuccess(h.queries.keys) ? h.queries.keys.value : null;
      const saved = keys === null ? undefined : (keys[provider] ?? false);
      const editingKey = canManage && saved !== undefined && (active || !saved);
      const typed = Redacted.value(model.draft).trim();
      const credential = isApiKey(typed);
      const keyForm = h.form
        .attr("id", "read-aloud-key-form")
        .class("grid gap-2")
        .on("submit", () => ReadAloudKeyDialogMessage.PressedSubmit(), { preventDefault: true })
        .children(
          // With sign-in offered, its divider names the key field instead.
          provider !== "openrouter" &&
            Label(h)
              .attr("for", "read-aloud-cloud-key")
              .children(m(msg("API key"))),
          Input(h, {
            value: Redacted.value(model.draft),
            disabled: model.busy,
            onUpdate: (value) =>
              ReadAloudKeyDialogMessage.UpdatedKeyDraft({ value: Redacted.make(value) }),
          })
            .attr("id", "read-aloud-cloud-key")
            .attr("type", "text")
            .attr("name", "key")
            .attr("autocomplete", "off")
            .attr("autocapitalize", "off")
            .attr("autocorrect", "off")
            .attr("spellcheck", "false")
            .attr("data-1p-ignore", "true")
            .attr("data-lpignore", "true")
            .attr("data-bwignore", "true")
            .attr("maxlength", "4096")
            .attr("aria-label", m(msg`${{ company }} API key`))
            .attr(
              "placeholder",
              saved === true
                ? m(msg("Stored secret, enter a new value to replace"))
                : m(msg("Enter API key")),
            )
            .class(SECRET_INPUT_CLASS),
          typed !== "" && !credential
            ? h.p
                .class("text-sm text-muted-foreground")
                .children(m(msg("Enter an API key, not a URL or secret reference.")))
            : active
              ? h.p
                  .class("text-sm text-muted-foreground")
                  .children(m(msg("Updating the key keeps read aloud on.")))
              : null,
        );
      const body = !connected
        ? h.p.children(m(msg`Connect to ${{ environment }} to continue.`))
        : AsyncResult.isFailure(h.queries.keys) && saved === undefined
          ? Button(h, {
              size: "sm",
              variant: "outline",
              onPress: ReadAloudKeyDialogMessage.PressedRetryKeys(),
            }).children(m(msg("Retry loading API key")))
          : saved === undefined
            ? h.p.attr("role", "status").children(m(msg("Checking for an API key…")))
            : editingKey
              ? h.div.class("grid gap-4").children(
                  provider === "openrouter" &&
                    OpenRouterSignIn(h, {
                      key: "openrouter-sign-in",
                      props: { environmentId: h.props.environmentId, disabled: model.busy },
                      onEmit: { SignedIn: () => ReadAloudKeyDialogMessage.SignedIn() },
                    }),
                  keyForm,
                )
              : !saved
                ? h.p.children(
                    m(msg`Ask an administrator on ${{ environment }} to add an API key.`),
                  )
                : h.p
                    .class("text-sm text-muted-foreground")
                    .children(
                      m(
                        msg`Uses the API key saved on ${{ environment }}. This choice applies only to this device.`,
                      ),
                    );
      const primary = !connected
        ? null
        : model.remove
          ? Button(h, {
              size: "sm",
              variant: "destructive",
              disabled: model.busy,
              onPress: ReadAloudKeyDialogMessage.PressedConfirmRemoveKey(),
            }).children(m(msg("Remove key")))
          : editingKey
            ? Button(h, {
                size: "sm",
                type: "submit",
                disabled: model.busy || !credential,
              })
                .attr("form", "read-aloud-key-form")
                .children(active ? m(msg("Save key")) : m(msg("Save and enable")))
            : saved === true && !active
              ? Button(h, {
                  size: "sm",
                  onPress: ReadAloudKeyDialogMessage.PressedUseSavedKey(),
                }).children(m(msg`Use ${{ name }}`))
              : null;
      return Dialog.Root(h, {
        key: "read-aloud-key-dialog",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => ReadAloudKeyDialogMessage.PressedCancel() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            showClose: !model.busy,
            resolve: m,
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(
                  model.remove
                    ? m(msg`Remove the ${{ company }} key?`)
                    : active
                      ? m(msg`Manage ${{ company }} key`)
                      : m(msg`Read replies aloud with ${{ name }}?`),
                ),
                Dialog.Description(h, dialog).children(
                  model.remove
                    ? m(
                        msg`Everyone using ${{ company }} for dictation or read aloud on ${{ environment }} will lose access.`,
                      )
                    : m(
                        msg`Replies you play are sent to ${{ company }} through ${{ environment }}, which bills its API key. The key is shared with dictation.`,
                      ),
                ),
              ),
              model.remove ? null : Dialog.Panel(h).children(body),
              model.failed
                ? h.p
                    .attr("role", "alert")
                    .class("px-6 text-sm text-destructive")
                    .children(
                      m(msg("Couldn’t save this change. Check your connection and try again.")),
                    )
                : null,
              Dialog.Footer(h).children(
                connected && canManage && saved === true && active && !model.remove
                  ? h.div.class("sm:mr-auto").children(
                      Button(h, {
                        size: "sm",
                        variant: "ghost",
                        disabled: model.busy,
                        onPress: ReadAloudKeyDialogMessage.PressedRemoveKey(),
                      }).children(m(msg("Remove key…"))),
                    )
                  : null,
                Button(h, {
                  size: "sm",
                  variant: "outline",
                  disabled: model.busy,
                  onPress: ReadAloudKeyDialogMessage.PressedCancel(),
                }).children(m(msg("Cancel"))),
                primary,
              ),
            ],
          }),
      });
    },
  })
  .pipe(
    Component.provide([
      GetCloudSpeechKeys.layer,
      GetSessionGrants.layer,
      SaveReadAloudKey.layer,
      RetryReadAloudKeys.layer,
    ]),
  );
