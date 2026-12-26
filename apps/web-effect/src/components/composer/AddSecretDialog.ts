import * as Html from "effect/ui/html/Html";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import {
  configuredSecretSources,
  detectPastedSecret,
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
  secretRequestReference,
} from "@t3tools/client-runtime/secret-request";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { SecretProviderId, SecretReference } from "@t3tools/contracts/secretReference";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import type { SecretSource } from "../../domain/settings/AgentsModel.ts";
import { LiveServerConfig } from "../../queries/LiveServerConfig.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import type { SessionGrantsResult } from "../settings/connections/connectionsData.ts";
import { SecretSourcePicker } from "../settings/SecretSourceInput.ts";
import { Button, Dialog, Input, Label } from "../../ui/index.ts";

// Port of apps/web's AddSecretDialog: a key added to the message on purpose, typed or read from
// one of the environment's secret providers, and kept out of chat like a pasted one.

const EXAMPLE_KEY_NAME = "API_KEY";

/** What `secrets.storePasted` saves: a typed key, or one read through a secret provider. */
export const AddedSecret = Schema.Union([
  Schema.Struct({ value: Schema.Redacted(Schema.String) }),
  Schema.Struct({ reference: SecretReference }),
]);
export type AddedSecret = typeof AddedSecret.Type;

export const AddSecretDialogEvents = UiSchema.TaggedEnum({
  Added: { name: Schema.String, secret: AddedSecret },
  Closed: {},
});

const AddSecretDialogMessage = UiSchema.TaggedEnum({
  TypedValue: { value: Schema.Redacted(Schema.String) },
  TypedName: { value: Schema.String },
  PickedSource: { provider: Schema.NullOr(SecretProviderId) },
  TypedReference: { value: Schema.String },
  Submitted: {},
  RequestedClose: {},
});

/**
 * apps/web usePastedSecretSources: the secret providers a key can be read from, when the server
 * takes references for pasted keys and this session may use them; otherwise the key is typed.
 */
export const pastedSecretSources = (
  config: ServerConfig | null,
  grants: SessionGrantsResult | null,
): ReadonlyArray<SecretSource> =>
  config !== null &&
  config.featureFlags?.secretProviders === true &&
  config.pastedSecretReferences === true &&
  grantsScope(grants, AuthProvidersManageScope)
    ? Record.collect(config.settings.secretProviders, (id, provider) => ({
        id,
        ...provider,
      })).filter((source) => configuredSecretSources({ [source.id]: source }).length > 0)
    : [];

const pickedSource = (
  sources: ReadonlyArray<SecretSource>,
  provider: SecretProviderId | null,
  m: Messages,
) => {
  const source = sources.find((candidate) => candidate.id === provider);
  return source === undefined ? undefined : configuredSecretSources({ [source.id]: source }, m)[0];
};

const FORM_ID = "composer-add-secret";

/** Mount it while a secret is being added; it always draws open. */
export const AddSecretDialog = Html.component({
  name: "AddSecretDialog",
  props: Schema.Struct({
    environmentId: EnvironmentId,
    /** The names the message's keys already use, saved or pending. */
    takenNames: Schema.Array(Schema.String),
  }),
  model: Schema.Struct({
    value: Schema.Redacted(Schema.String),
    name: Schema.String,
    nameEdited: Schema.Boolean,
    provider: Schema.NullOr(SecretProviderId),
    reference: Schema.String,
    referenceError: Schema.NullOr(Schema.String),
  }),
  message: AddSecretDialogMessage,
  events: AddSecretDialogEvents,
  reads: { i18n: I18n },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
  restore: false,
})
  .make({
    init: () => ({
      value: Redacted.make(""),
      name: "",
      nameEdited: false,
      provider: null,
      reference: "",
      referenceError: null,
    }),
    update: {
      TypedValue: ($, { value }) =>
        $.evolve({
          value,
          // A pasted `NAME=value` line names the key, until the name is edited by hand.
          ...($.model.nameEdited
            ? {}
            : { name: detectPastedSecret(Redacted.value(value))?.name ?? "" }),
        }),
      TypedName: ($, { value }) => $.evolve({ name: value, nameEdited: true }),
      PickedSource: ($, { provider }) => $.evolve({ provider, referenceError: null }),
      TypedReference: ($, { value }) => $.evolve({ reference: value, referenceError: null }),
      Submitted: ($) => {
        const m = messagesFor($.reads.i18n.locale);
        const source = pickedSource(sourcesOf($.queries), $.model.provider, m);
        const value = Redacted.value($.model.value).trim();
        const name = $.model.name.trim();
        if (!canAdd($.model, $.props.takenNames, source !== undefined)) return $.model;
        if (source === undefined) {
          // A pasted `NAME=value` line saves only the key.
          const key = detectPastedSecret(value)?.value ?? value;
          return $.emit(
            AddSecretDialogEvents.Added({ name, secret: { value: Redacted.make(key) } }),
          );
        }
        const reference = secretRequestReference(source, $.model.reference);
        return reference === undefined
          ? $.evolve({ referenceError: source.invalidReferenceMessage })
          : $.emit(AddSecretDialogEvents.Added({ name, secret: { reference } }));
      },
      RequestedClose: ($) => $.emit(AddSecretDialogEvents.Closed()),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const sources = sourcesOf(h.queries);
      const source = pickedSource(sources, model.provider, m);
      const name = model.name.trim();
      const problem = name === "" ? null : pastedSecretNameProblem(name, h.props.takenNames);
      const valueField =
        source === undefined
          ? Input(h, {
              value: Redacted.value(model.value),
              onUpdate: (value) =>
                AddSecretDialogMessage.TypedValue({ value: Redacted.make(value) }),
            })
              .key("value")
              .attr("id", `${FORM_ID}-value`)
              .attr("type", "password")
              .attr("autofocus", "")
              .attr("maxlength", "4096")
              .attr("autocomplete", "off")
              .attr("autocorrect", "off")
              .attr("autocapitalize", "off")
              .attr("spellcheck", "false")
              .attr("data-1p-ignore", "")
              .attr("data-lpignore", "true")
              .attr("data-bwignore", "")
              .attr("placeholder", m(msg("Paste the secret")))
          : Input(h, {
              value: model.reference,
              invalid: model.referenceError !== null,
              onUpdate: (value) => AddSecretDialogMessage.TypedReference({ value }),
            })
              .key(`reference:${source.id}`)
              .attr("id", `${FORM_ID}-value`)
              .attr("autofocus", "")
              .attr("autocomplete", "off")
              .attr("autocorrect", "off")
              .attr("autocapitalize", "off")
              .attr("spellcheck", "false")
              .class("font-mono")
              .attr("placeholder", source.referencePlaceholder);
      return Dialog.Root(h, {
        key: "add-secret",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => AddSecretDialogMessage.RequestedClose() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            size: "md",
            resolve: m,
            children: [
              h.form
                .attr("id", FORM_ID)
                .class("flex min-h-0 flex-col")
                .on("submit", () => AddSecretDialogMessage.Submitted(), { preventDefault: true })
                .children(
                  Dialog.Header(h).children(
                    Dialog.Title(h, dialog).children(m(msg("Add a secret"))),
                    Dialog.Description(h, dialog).children(
                      secretRequestPrivacyNote({ delivery: "file" }, m),
                    ),
                  ),
                  Dialog.Panel(h).children(
                    h.div.class("grid gap-3").children(
                      h.div.class("grid gap-1.5").children(
                        Label(h)
                          .attr("for", `${FORM_ID}-value`)
                          .children(m(msg("Value"))),
                        h.div.class("flex min-w-0 items-center gap-1.5").children(
                          sources.length > 0 &&
                            SecretSourcePicker(h, {
                              key: "source",
                              props: {
                                sources,
                                label: m(msg({ context: "noun, the secret's value" })`Value`),
                                provider: source === undefined ? null : source.id,
                              },
                              onEmit: ({ provider }) =>
                                AddSecretDialogMessage.PickedSource({ provider }),
                            }),
                          h.div.class("min-w-0 flex-1").children(valueField),
                        ),
                        model.referenceError !== null &&
                          h.p
                            .attr("role", "alert")
                            .class("text-sm text-destructive")
                            .children(model.referenceError),
                      ),
                      h.div.class("grid gap-1.5").children(
                        Label(h)
                          .attr("for", `${FORM_ID}-name`)
                          .children(m(msg("Name"))),
                        Input(h, {
                          value: model.name,
                          onUpdate: (value) => AddSecretDialogMessage.TypedName({ value }),
                        })
                          .attr("id", `${FORM_ID}-name`)
                          .class("font-mono")
                          .attr("placeholder", EXAMPLE_KEY_NAME)
                          .attr("autocomplete", "off")
                          .attr("spellcheck", "false"),
                        problem === "taken"
                          ? h.p
                              .class("text-sm text-warning-foreground")
                              .children(m(msg("This message already has a key with that name.")))
                          : problem === "invalid"
                            ? h.p
                                .class("text-sm text-muted-foreground")
                                .children(
                                  m(
                                    msg(
                                      "Use letters, digits and underscores, starting with a letter or underscore.",
                                    ),
                                  ),
                                )
                            : null,
                      ),
                    ),
                  ),
                  Dialog.Footer(h).children(
                    Button(h, {
                      variant: "ghost",
                      onPress: AddSecretDialogMessage.RequestedClose(),
                    }).children(m(msg("Cancel"))),
                    Button(h, {
                      type: "submit",
                      disabled: !canAdd(model, h.props.takenNames, source !== undefined),
                    }).children(m(msg("Add to message"))),
                  ),
                ),
            ],
          }),
      });
    },
  })
  .pipe(Component.provide(GetSessionGrants.layer));

const sourcesOf = (queries: {
  readonly config: AsyncResult.AsyncResult<ServerConfig, unknown>;
  readonly grants: AsyncResult.AsyncResult<SessionGrantsResult, unknown>;
}) =>
  pastedSecretSources(
    Option.getOrNull(AsyncResult.value(queries.config)),
    Option.getOrNull(AsyncResult.value(queries.grants)),
  );

const canAdd = (
  model: {
    readonly value: Redacted.Redacted<string>;
    readonly name: string;
    readonly reference: string;
  },
  takenNames: ReadonlyArray<string>,
  fromSource: boolean,
) =>
  (fromSource ? model.reference.trim() !== "" : Redacted.value(model.value).trim() !== "") &&
  model.name.trim() !== "" &&
  pastedSecretNameProblem(model.name.trim(), takenNames) === null;
