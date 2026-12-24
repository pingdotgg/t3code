import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechApiKey,
  type CloudSpeechProvider,
} from "@t3tools/contracts/speech";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import * as Schema from "effect/Schema";
import { type M, msg } from "gt-i18n";

import {
  type SecretRequestSource,
  type SecretSettingDraft,
  secretSettingDraft,
  secretSettingDraftValue,
} from "./secretRequest.ts";

const isApiKey = Schema.is(CloudSpeechApiKey);

/** The key an environment uses for one speech provider. */
export interface SpeechKeyTarget {
  readonly provider: CloudSpeechProvider;
  readonly environment: string;
  /** Whether the environment holds a key, which it doesn't send. */
  readonly stored: boolean;
  /** What is saved, as far as the environment tells: a secret's reference, or nothing. */
  readonly saved: SettingsSecretValue;
  readonly sources: ReadonlyArray<SecretRequestSource>;
}

export const EMPTY_SPEECH_KEY_DRAFT: SecretSettingDraft = { sourceId: null, text: "" };

/** What the form starts from: a reference it can show, or nothing. */
export const speechKeyDraft = ({
  saved,
  sources,
}: Pick<SpeechKeyTarget, "saved" | "sources">): SecretSettingDraft =>
  secretSettingDraft(
    isSecretReference(saved) && sources.some(({ id }) => id === saved.provider) ? saved : "",
  );

/** Whether the form holds something the environment doesn't have. */
export function speechKeyChanged(
  target: Pick<SpeechKeyTarget, "saved" | "sources">,
  draft: SecretSettingDraft,
): boolean {
  const initial = speechKeyDraft(target);
  return draft.sourceId !== initial.sourceId || draft.text.trim() !== initial.text.trim();
}

export function settleSpeechKey(
  draft: SecretSettingDraft,
  sources: ReadonlyArray<SecretRequestSource>,
  resolve: M,
): { readonly value: SettingsSecretValue } | { readonly problem: string } {
  const value = secretSettingDraftValue(draft, sources);
  if (typeof value === "string" && isApiKey(value.trim())) return { value: value.trim() };
  if (value !== undefined && typeof value !== "string") return { value };
  return {
    problem:
      sources.find(({ id }) => id === draft.sourceId)?.invalidReferenceMessage ??
      resolve(msg("Enter a valid API key.")),
  };
}

/** How a provider stands in the list, in one line. */
export function speechProviderNote(
  input: {
    /** Undefined where the environment doesn't know the provider yet. */
    readonly stored: boolean | undefined;
    readonly active: boolean;
    readonly canManage: boolean;
  },
  resolve: M,
): string {
  const { stored, active, canManage } = input;
  if (stored === undefined) return resolve(msg("Update the environment first"));
  if (!stored) {
    return canManage
      ? resolve(msg("Needs an API key"))
      : resolve(msg("An administrator must add a key"));
  }
  return active && canManage
    ? resolve(msg("Tap to change the key"))
    : resolve(msg("API key saved"));
}

/** Asked before recordings start to go to a provider. */
export function speechProviderQuestion(
  provider: CloudSpeechProvider,
  environment: string,
  resolve: M,
) {
  const label = CLOUD_SPEECH_LABELS[provider];
  return {
    title: resolve(msg`Use ${{ provider: label }} for dictation?`),
    message: resolve(
      msg`${{ disclosure: cloudSpeechDisclosure(provider, environment, resolve) }} Select This device to stop sharing.`,
    ),
    confirmText: resolve(msg`Use ${{ provider: label }}`),
  };
}

export const speechKeyRemovalQuestion = (
  { provider, environment }: Pick<SpeechKeyTarget, "provider" | "environment">,
  resolve: M,
) => ({
  title: resolve(
    msg`Remove the ${{ provider: CLOUD_SPEECH_PROVIDER_NAMES[provider] }} key from ${{ environment }}?`,
  ),
  message: resolve(msg("Everyone using it for dictation or read aloud will lose access.")),
  confirmText: resolve(msg("Remove key")),
  destructive: true,
});
