import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as UiSchema from "effect/ui/UiSchema";
import * as Validation from "effect/ui/Validation";
import * as Html from "effect/ui/html/Html";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { Icons } from "../Icons.ts";
import { OnePasswordIconImage } from "./AgentsSourceControlIcons.ts";
import { redactedPlaceholder } from "./AgentsSourceControlLogic.ts";
import { ENVIRONMENT_WIDE_NOTE, projectScopeMembers } from "./DataProjectScope.ts";
import type { AgentsEnvironment, AgentsSecretProvider } from "../../domain/settings/AgentsModel.ts";
import { GetAgentsEnvironment } from "../../queries/settings/GetAgentsEnvironment.ts";
import { GetSessionGrants, grantsScope } from "../../queries/settings/GetSessionGrants.ts";
import { AgentsBanner } from "./AgentsSettingsUi.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Button, Dialog, Input, Label, Settings, Tooltip } from "../../ui/index.ts";
import { agentsResult } from "./agentsResult.ts";
import * as SettingsAgentsApi from "../../services/SettingsAgentsApi.ts";
import { AgentsSettingsPatch, AgentsEnvironmentTag } from "../../domain/settings/AgentsModel.ts";
import * as Effect from "effect/Effect";

const isBlank = (value: string) => value.trim().length === 0;

// @t3tools/secret-provider-onepassword's OnePasswordAccount: what `op --account` takes, never
// starting with `-` because it is passed as an argument.
const ONE_PASSWORD_ACCOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The provider form; its errors show once a save is tried, as apps/web's do. */
const SecretProviderValidation = Validation.make(
  {
    name: { required: msg("Enter a name."), isEmpty: isBlank },
    account: {
      required: msg("Enter the 1Password account."),
      isEmpty: isBlank,
      rules: [
        [
          (account) => ONE_PASSWORD_ACCOUNT.test(account.trim()),
          msg("1Password account must be a shorthand, sign-in address, or ID with no spaces."),
        ],
      ],
    },
  },
  { mode: "onSubmit" },
);

/**
 * apps/web's classifySecretProvider: a 1Password provider whose account no longer reads as one
 * shows as unsupported, removable but not editable.
 */
const supportedAccount = (provider: AgentsSecretProvider) => {
  const account = provider.account?.trim() ?? "";
  return provider.kind === "one_password" &&
    account.length <= 253 &&
    ONE_PASSWORD_ACCOUNT.test(account)
    ? account
    : null;
};

const Draft = Schema.Struct({
  /** Null while adding; the provider id while editing. */
  editingId: Schema.NullOr(SecretProviderId),
  form: SecretProviderValidation.State,
});
type Draft = typeof Draft.Type;

class SaveAgentsSettings extends Command.Service<SaveAgentsSettings>()(
  "settings/SecretsSettings/SaveAgentsSettings",
  {
    args: { patch: AgentsSettingsPatch },
    success: Schema.Void,
    error: SettingsAgentsApi.SettingsAgentsError,
    mode: "queue",
    invalidates: () => [AgentsEnvironmentTag],
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsAgentsApi.SettingsAgentsApi;
      return ({ patch }) => api.updateSettings(patch).pipe(Effect.asVoid);
    }),
  );
}

const SecretsSettingsMessage = UiSchema.TaggedEnum({
  PressedAdd: {},
  PressedEdit: { id: SecretProviderId },
  ChangedName: { value: Schema.String },
  ChangedAccount: { value: Schema.String },
  PressedCancelDraft: {},
  PressedSaveDraft: {},
  PressedRemove: { id: SecretProviderId },
  PressedCancelRemove: {},
  PressedConfirmRemove: {},
  CompletedSaveSettings: { error: Schema.NullOr(Schema.String) },
  DismissedError: {},
  ToggledRevealAccount: { id: SecretProviderId },
});
type Msg = typeof SecretsSettingsMessage.Type;

/** Stable and readable in settings.json, so re-adding under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  // A new provider's id is minted here, from its name.
  return slug.length > 0 ? SecretProviderId.make(slug) : null;
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(existing: ReadonlyArray<AgentsSecretProvider>): SecretProviderId {
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? "one-password" : `one-password-${n}`);
    if (!existing.some((provider) => provider.id === id)) return id;
  }
}

/** The id a draft saves under: the edited provider's, or one minted from its name. */
function draftId(draft: Draft, existing: ReadonlyArray<AgentsSecretProvider>) {
  const name = draft.form.values.name.trim();
  return (
    draft.editingId ??
    secretProviderIdFromName(name) ??
    (name.length === 0 ? null : fallbackSecretProviderId(existing))
  );
}

/** The form's fields; a new provider's name must not take an existing provider's id. */
function validateDraft(draft: Draft, existing: ReadonlyArray<AgentsSecretProvider>) {
  const id = draftId(draft, existing);
  const taken =
    draft.editingId === null && existing.some((provider) => provider.id === id)
      ? [msg("A secret provider with this name exists.")]
      : [];
  return SecretProviderValidation.validate(draft.form, { name: AsyncResult.success(taken) });
}

const save = (patch: Parameters<typeof SaveAgentsSettings.make>[0]["patch"]) =>
  SaveAgentsSettings.make({ patch }).pipe(
    agentsResult((error) => SecretsSettingsMessage.CompletedSaveSettings({ error })),
  );

const DraftDialog = (h: Html.H<Msg>, draft: Draft, environment: AgentsEnvironment, m: M) => {
  const validated = validateDraft(draft, environment.secretProviders);
  const field = (options: {
    readonly id: string;
    readonly label: string;
    readonly placeholder: string;
    readonly maxLength: number;
    readonly field: Validation.Field<string>;
    readonly hint?: string | undefined;
    readonly autofocus?: boolean | undefined;
    readonly spellcheck?: boolean | undefined;
    readonly onUpdate: (value: string) => Msg;
  }) => {
    const issue = options.field._tag === "Invalid" ? m(options.field.errors[0]) : undefined;
    return h.div.class("grid gap-1.5").children(
      Label(h).attr("for", options.id).children(options.label),
      Input(h, {
        value: options.field.value,
        invalid: issue !== undefined,
        onUpdate: options.onUpdate,
      })
        .attr("id", options.id)
        .attr("type", "text")
        .attr("autofocus", options.autofocus === true ? "" : undefined)
        .attr("spellcheck", options.spellcheck === false ? "false" : undefined)
        .attr("maxlength", String(options.maxLength))
        .attr("placeholder", options.placeholder)
        .attr("aria-describedby", issue === undefined ? undefined : `${options.id}-error`),
      issue === undefined
        ? null
        : h.p
            .attr("id", `${options.id}-error`)
            .attr("role", "alert")
            .class("text-xs text-destructive")
            .children(issue),
      options.hint === undefined
        ? null
        : h.p.class("text-xs text-muted-foreground").children(options.hint),
    );
  };
  return Dialog.Root(h, {
    key: "secret-provider",
    props: { open: true },
    onEmit: Dialog.events(h, { onClose: () => SecretsSettingsMessage.PressedCancelDraft() }),
    view: (dialog) =>
      Dialog.Content(h, dialog, {
        size: "md",
        resolve: m,
        children: [
          Dialog.Header(h).children(
            Dialog.Title(h, dialog).children(
              draft.editingId === null
                ? m(msg("Add a 1Password provider"))
                : m(
                    msg`Edit ${{
                      label:
                        environment.secretProviders.find((entry) => entry.id === draft.editingId)
                          ?.label ?? draft.form.values.name,
                    }}`,
                  ),
            ),
            Dialog.Description(h, dialog).children(
              m(
                msg`Provider variables on ${{ environment: environment.environmentLabel }} can read values from it by name. Values are read with the op CLI on that server when a provider starts.`,
              ),
            ),
          ),
          Dialog.Panel(h).children(
            h.form
              .attr("id", "secret-provider-form")
              .class("grid gap-4")
              .on("submit", () => SecretsSettingsMessage.PressedSaveDraft())
              .children(
                field({
                  id: "secret-provider-name",
                  label: m(msg("Name")),
                  placeholder: m(msg("Personal")),
                  maxLength: 64,
                  field: validated.fields.name,
                  autofocus: true,
                  onUpdate: (value) => SecretsSettingsMessage.ChangedName({ value }),
                }),
                field({
                  id: "secret-provider-account",
                  label: m(msg("Account")),
                  placeholder: "my.1password.com",
                  maxLength: 253,
                  field: validated.fields.account,
                  spellcheck: false,
                  hint: m(
                    msg(
                      "The account shorthand, sign-in address without https://, or ID that op account list shows.",
                    ),
                  ),
                  onUpdate: (value) => SecretsSettingsMessage.ChangedAccount({ value }),
                }),
              ),
          ),
          Dialog.Footer(h, { variant: "bare" }).children(
            Button(h, {
              variant: "outline",
              onPress: SecretsSettingsMessage.PressedCancelDraft(),
            }).children(m(msg("Cancel"))),
            Button(h, {
              type: "submit",
              disabled: draft.form.submitted && validated.invalid,
            })
              .attr("form", "secret-provider-form")
              .children(draft.editingId === null ? m(msg("Add provider")) : m(msg("Save changes"))),
          ),
        ],
      }),
  });
};

/** apps/web's RemoveSecretProviderButton confirm, listing what the removal unsets. */
const RemoveDialog = (h: Html.H<Msg>, provider: AgentsSecretProvider | undefined, m: M) =>
  provider === undefined
    ? null
    : Dialog.AlertRoot(h, {
        key: "remove-secret-provider",
        props: { open: true },
        onEmit: Dialog.events(h, { onClose: () => SecretsSettingsMessage.PressedCancelRemove() }),
        view: (dialog) =>
          Dialog.Content(h, dialog, {
            children: [
              Dialog.Header(h).children(
                Dialog.Title(h, dialog).children(m(msg`Remove ${{ label: provider.label }}?`)),
                Dialog.Description(h, dialog).children(
                  provider.uses.length === 0
                    ? m(
                        msg`Nothing reads from ${{ label: provider.label }}. The secrets themselves are untouched.`,
                      )
                    : m(
                        msg`These read from ${{ label: provider.label }} and will be unset. The secrets themselves are untouched.`,
                      ),
                ),
                provider.uses.length === 0
                  ? null
                  : h.ul
                      .class(
                        "max-h-48 list-disc space-y-0.5 overflow-y-auto ps-5 text-sm [overflow-wrap:anywhere]",
                      )
                      .children(provider.uses.map((use) => h.li.key(use.id).children(use.label))),
              ),
              Dialog.Footer(h).children(
                Button(h, {
                  variant: "outline",
                  onPress: SecretsSettingsMessage.PressedCancelRemove(),
                }).children(m(msg("Cancel"))),
                Button(h, {
                  variant: "destructive",
                  onPress: SecretsSettingsMessage.PressedConfirmRemove(),
                }).children(m(msg("Remove provider"))),
              ),
            ],
          }),
      });

/** apps/web's RedactedSensitiveText: the account stays blurred until pressed. */
const RedactedAccount = (
  h: Html.H<Msg>,
  id: SecretProviderId,
  account: string,
  revealed: boolean,
  m: M,
) =>
  Tooltip.Trigger(h, {
    key: `reveal-${id}`,
    label: revealed ? m(msg("Click to hide account")) : m(msg("Click to reveal account")),
    render: (trigger) =>
      trigger(h.button)
        .attr("type", "button")
        .attr("aria-label", m(msg("Toggle account visibility")))
        .class(
          "min-w-0 max-w-full cursor-pointer truncate rounded-sm font-mono text-2xs leading-normal transition hover:text-foreground",
          revealed ? "text-muted-foreground" : "select-none text-muted-foreground blur-xs",
        )
        .on("click", SecretsSettingsMessage.ToggledRevealAccount({ id }))
        .children(revealed ? account : redactedPlaceholder(account)),
  });

export const SecretsSettings = Html.component({
  name: "SecretsSettings",
  props: SettingsSectionProps,
  model: Schema.Struct({
    draft: Schema.NullOr(Draft),
    removing: Schema.NullOr(SecretProviderId),
    error: Schema.NullOr(Schema.String),
    /** Provider ids whose account is shown unblurred. */
    revealed: Schema.Array(SecretProviderId),
  }),
  message: SecretsSettingsMessage,
  queries: {
    environment: {
      query: GetAgentsEnvironment,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
    grants: {
      query: GetSessionGrants,
      args: ({ props }) => ({ environmentId: props.environmentId }),
    },
  },
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ draft: null, removing: null, error: null, revealed: [] }),
    update: {
      PressedAdd: ($) =>
        $.evolve({
          draft: {
            editingId: null,
            form: SecretProviderValidation.init({ name: "", account: "" }),
          },
        }),
      PressedEdit: ($, { id }) => {
        const environment = AsyncResult.isSuccess($.queries.environment)
          ? $.queries.environment.value
          : null;
        const provider = environment?.secretProviders.find((entry) => entry.id === id);
        return provider
          ? $.evolve({
              draft: {
                editingId: id,
                form: SecretProviderValidation.init({
                  name: provider.label,
                  account: provider.account ?? "",
                }),
              },
            })
          : $.model;
      },
      ChangedName: ($, { value }) =>
        $.evolve({
          draft: (draft) =>
            draft === null
              ? null
              : { ...draft, form: SecretProviderValidation.change(draft.form, "name", value) },
        }),
      ChangedAccount: ($, { value }) =>
        $.evolve({
          draft: (draft) =>
            draft === null
              ? null
              : { ...draft, form: SecretProviderValidation.change(draft.form, "account", value) },
        }),
      PressedCancelDraft: ($) => $.evolve({ draft: null }),
      PressedSaveDraft: ($) => {
        const draft = $.model.draft;
        if (draft === null || !AsyncResult.isSuccess($.queries.environment)) return $.model;
        const existing = $.queries.environment.value.secretProviders;
        const submitted = { ...draft, form: SecretProviderValidation.submit(draft.form) };
        const id = draftId(submitted, existing);
        return Option.match(validateDraft(submitted, existing).value, {
          onNone: () => $.evolve({ draft: submitted }),
          onSome: ({ name, account }) =>
            id === null
              ? $.evolve({ draft: submitted })
              : $.evolve({ draft: null }).run(
                  save({
                    secretProviders: { [id]: { label: name.trim(), account: account.trim() } },
                  }),
                ),
        });
      },
      PressedRemove: ($, { id }) => $.evolve({ removing: id }),
      PressedCancelRemove: ($) => $.evolve({ removing: null }),
      PressedConfirmRemove: ($) =>
        $.model.removing === null
          ? $.model
          : $.evolve({ removing: null }).run(
              save({ secretProviders: { [$.model.removing]: null } }),
            ),
      CompletedSaveSettings: ($, { error }) => $.evolve({ error }),
      DismissedError: ($) => $.evolve({ error: null }),
      ToggledRevealAccount: ($, { id }) =>
        $.evolve({
          revealed: (revealed) =>
            revealed.includes(id) ? revealed.filter((entry) => entry !== id) : [...revealed, id],
        }),
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      // apps/web: secret providers need the same grant as provider settings; while it is being
      // read, or for a session without it, the list shows without its edit controls.
      const projectScoped = projectScopeMembers(h.props).length > 0;
      const readOnly =
        projectScoped ||
        !grantsScope(
          Option.getOrNull(AsyncResult.value(h.queries.grants)),
          AuthProvidersManageScope,
        );
      const removingIn = (environment: AgentsEnvironment) =>
        readOnly
          ? undefined
          : environment.secretProviders.find((provider) => provider.id === model.removing);
      return Settings.Page(h).children(
        AsyncResult.match(h.queries.environment, {
          onInitial: () =>
            Settings.Section(h, {
              id: "secret-providers",
              title: m(msg("Secret providers")),
              headerAction: null,
              children: [
                Settings.SkeletonRows(h, { label: m(msg("Loading…")), controls: ["button"] }),
              ],
            }),
          onFailure: () =>
            Settings.Section(h, {
              id: "secret-providers",
              title: m(msg("Secret providers")),
              headerAction: null,
              children: [
                Settings.Note(h).children(
                  m(
                    msg(
                      "Connect an environment to manage the secret providers its provider variables read from.",
                    ),
                  ),
                ),
              ],
            }),
          onSuccess: ({ value: environment }) =>
            !environment.secretProviderSettings
              ? Settings.Section(h, {
                  id: "secret-providers",
                  title: m(msg("Secret providers")),
                  headerAction: null,
                  children: [
                    Settings.Note(h).children(
                      m(
                        msg`Update T3 Code on ${{ environment: environment.environmentLabel }} to manage its secret providers.`,
                      ),
                    ),
                  ],
                })
              : [
                  Settings.Section(h, {
                    id: "secret-providers",
                    title: m(msg("Secret providers")),
                    headerAction: readOnly
                      ? null
                      : Button(h, {
                          onPress: SecretsSettingsMessage.PressedAdd(),
                          variant: "outline",
                          size: "xs",
                        }).children(Icons.plus(h, 12), m(msg("Add provider"))),
                    children: [
                      projectScoped
                        ? h.p
                            .class("px-4 pt-3 text-xs text-muted-foreground")
                            .children(m(ENVIRONMENT_WIDE_NOTE))
                        : null,
                      environment.secretProviders.length === 0
                        ? Settings.Row(h, {
                            title: m(msg("No secret providers configured.")),
                            description: m(
                              msg(
                                "Add a 1Password account, then pick it as the source of a provider variable.",
                              ),
                            ),
                            control: null,
                          })
                        : null,
                      ...environment.secretProviders.map((provider) => {
                        const account = supportedAccount(provider);
                        return h.div.key(provider.id).children(
                          Settings.Row(h, {
                            title: h.span
                              .class("flex min-w-0 items-center gap-2")
                              .children(
                                account !== null ? OnePasswordIconImage(h) : null,
                                h.span
                                  .class("min-w-0 [overflow-wrap:anywhere]")
                                  .children(provider.label),
                              ),
                            description:
                              account !== null
                                ? h.span.class("flex min-w-0 items-center gap-1").children(
                                    // oxlint-disable-next-line t3code/no-untranslated-copy -- the 1Password product name
                                    h.span.class("shrink-0").children("1Password ·"),
                                    RedactedAccount(
                                      h,
                                      provider.id,
                                      account,
                                      model.revealed.includes(provider.id),
                                      m,
                                    ),
                                  )
                                : m(msg`Unsupported provider (${{ kind: provider.kind }})`),
                            control: readOnly
                              ? null
                              : h.div.class("flex items-center gap-1").children(
                                  account !== null
                                    ? Button(h, {
                                        variant: "ghost",
                                        onPress: SecretsSettingsMessage.PressedEdit({
                                          id: provider.id,
                                        }),
                                        size: "xs",
                                      })
                                        .attr(
                                          "aria-label",
                                          m(msg`Edit ${{ label: provider.label }}`),
                                        )
                                        .children(m(msg("Edit")))
                                    : null,
                                  Button(h, {
                                    variant: "ghost",
                                    onPress: SecretsSettingsMessage.PressedRemove({
                                      id: provider.id,
                                    }),
                                    size: "xs",
                                  })
                                    .attr("aria-label", m(msg`Remove ${{ label: provider.label }}`))
                                    .children(m(msg("Remove"))),
                                ),
                          }),
                        );
                      }),
                    ],
                  }),
                  model.draft === null || readOnly
                    ? null
                    : DraftDialog(h, model.draft, environment, m),
                  RemoveDialog(h, removingIn(environment), m),
                ],
        }),
        model.error === null
          ? null
          : AgentsBanner(
              h,
              {
                tone: "error",
                text: model.error,
                onDismiss: SecretsSettingsMessage.DismissedError(),
              },
              m,
            ),
      );
    },
  })
  .pipe(
    Component.provide([
      GetAgentsEnvironment.layer,
      GetSessionGrants.layer,
      SaveAgentsSettings.layer,
    ]),
  );
