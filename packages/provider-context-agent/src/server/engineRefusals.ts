/**
 * What the user reads for each refusal the context-agent app answers its account, sign-in and
 * settings requests with. The app's own words for a cause stay in the app.
 *
 * @module provider-context-agent/server/engineRefusals
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const EngineRefusalCode = Schema.Literals([
  "invalid_callback_url",
  "callback_state_mismatch",
  "login_not_pending",
  "login_already_completed",
  "login_in_progress",
  "login_denied",
  "account_login_failed",
  "account_store_unavailable",
  "account_list_unavailable",
  "invalid_account_label",
  "invalid_account_id",
  "oauth_profile_not_found",
  "oauth_profile_missing_credential",
  "oauth_profile_removing",
  "oauth_profile_in_use",
  "oauth_profile_conflicting_credential",
  "oauth_profile_copy_unverified",
  "invalid_settings",
  "account_not_found",
  "keychain_failed",
  "settings_partially_saved",
  "settings_unavailable",
  "endpoint_unavailable",
  "provider_unavailable",
  "model_unavailable",
  "model_list_failed",
  "invalid_kanban_settings",
  "role_model_unavailable",
  "project_not_found",
  "settings_failed",
  "storage_failed",
  "schedule_storage_failed",
  "kanban_storage_failed",
  "kagi_key_required",
]);

const ENGINE_REFUSALS = {
  invalid_callback_url: "This is not the address the browser ended on after this sign-in.",
  callback_state_mismatch:
    "This address belongs to another sign-in. Copy the address of the latest one.",
  login_not_pending: "This sign-in is no longer waiting. Start again.",
  login_already_completed: "This sign-in has already finished.",
  login_in_progress: "Another account is being added in the context-agent app. Finish it first.",
  login_denied: "The provider declined the sign-in.",
  account_login_failed: "The context-agent app could not finish the sign-in. Start again.",
  account_store_unavailable: "The context-agent app could not read its accounts. Try again.",
  account_list_unavailable: "The context-agent app could not read its accounts. Try again.",
  invalid_account_label: "Enter a name for the account.",
  invalid_account_id: "The context-agent app has no such account.",
  oauth_profile_not_found: "The context-agent app no longer has this account.",
  oauth_profile_missing_credential:
    "This account's sign-in is missing from the keychain. Add the account again.",
  oauth_profile_removing: "This account is being removed.",
  oauth_profile_in_use: "This account is in use. Use another account first.",
  oauth_profile_conflicting_credential:
    "The keychain holds another sign-in for this account. Add the account again.",
  oauth_profile_copy_unverified:
    "The context-agent app could not confirm this account's sign-in. Add the account again.",
  invalid_settings: "Check the endpoint's base URL.",
  account_not_found: "The context-agent app no longer has this endpoint.",
  keychain_failed: "The context-agent app could not use this computer's keychain.",
  settings_partially_saved:
    "The context-agent app saved only part of the endpoint. Check it and save it again.",
  settings_unavailable: "The context-agent app could not save its settings. Try again.",
  endpoint_unavailable: "The endpoint did not answer.",
  provider_unavailable: "The context-agent app cannot use this provider right now.",
  model_unavailable: "The context-agent app does not list this model with that effort.",
  model_list_failed: "The context-agent app could not read the provider's models.",
  invalid_kanban_settings:
    "The context-agent app did not take this value. It runs 1 to 32 cards at once, and a branch name uses only letters, digits and . _ / -.",
  role_model_unavailable:
    "The context-agent app cannot run this model. Check that its provider is signed in and that the model and effort are right.",
  project_not_found: "The context-agent app no longer has this project.",
  settings_failed: "The context-agent app could not save the setting. Try again in a moment.",
  storage_failed: "The context-agent app could not save the setting. Try again in a moment.",
  schedule_storage_failed:
    "The context-agent app could not save the setting. Try again in a moment.",
  kanban_storage_failed: "The context-agent app could not save the setting. Try again in a moment.",
  kagi_key_required: "Register a Kagi API key first.",
} satisfies Record<typeof EngineRefusalCode.Type, string>;

const isEngineRefusalCode = Schema.is(EngineRefusalCode);
const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

/** The code the app's refusal body names, when it names one. */
export const engineRefusalCode = (body: string): Option.Option<string> =>
  Option.map(decodeRefusal(body), ({ error }) => error);

/** The user's words for the app's refusal body, naming a code it has no words for. */
export const engineRefusalMessage = (body: string): string =>
  Option.match(engineRefusalCode(body), {
    onNone: () => "The context-agent app refused this request.",
    onSome: (error) =>
      isEngineRefusalCode(error)
        ? ENGINE_REFUSALS[error]
        : `The context-agent app refused this request (${error}).`,
  });
