import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import type { ComposerIntent, ComposerSnapshot } from "@t3tools/plugin-api/ui";
import type { ComposerUiRegistry } from "@t3tools/plugin-api/ui-registry";
import { expandAssistantCitationsForProvider } from "@t3tools/shared/assistantCitations";
import { mSource, getLocale, msg, plural, part } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

type ComposerSubmitEvent = { preventDefault: () => void };

type ComposerSubmissionInput = {
  prompt: string;
  providerInput?: string;
  submissionTarget: "provider-turn" | "pending-user-input";
};

// These validators admit new composer drafts. Resume and queued-message dispatch remain
// separate host actions, and server authorization still applies at dispatch.
type ComposerExtensionValidation = {
  readonly snapshot: ComposerSnapshot;
  readonly registry: Pick<ComposerUiRegistry, "validate">;
  readonly dispatchMode?: ComposerIntent["dispatchMode"];
};

function getComposerExtensionValidationMessage(
  input: ComposerSubmissionInput,
  extension: ComposerExtensionValidation | undefined,
  readAttachmentCount: (() => number) | undefined,
  resolve: MessageResolver = mSource,
): string | null {
  if (!extension || input.submissionTarget === "pending-user-input") return null;
  try {
    const { snapshot } = extension;
    const attachmentCount = readAttachmentCount?.() ?? snapshot.attachmentCount;
    const changed = snapshot.text !== input.prompt || snapshot.attachmentCount !== attachmentCount;
    const result = extension.registry.validate({
      snapshot: Object.freeze({
        ...snapshot,
        text: input.prompt,
        attachmentCount,
        revision: snapshot.revision + (changed ? 1 : 0),
      }),
      submissionTarget: input.submissionTarget,
      ...(extension.dispatchMode !== undefined ? { dispatchMode: extension.dispatchMode } : {}),
    });
    return result.decision === "allow" ? null : result.message;
  } catch {
    return resolve(msg("A composer extension could not validate this message."));
  }
}

export function getComposerPromptLengthValidationMessage(
  prompt: string,
  resolve: MessageResolver = mSource,
  locale: string = getLocale(),
): string | null {
  const normalizedPrompt = prompt.trim();
  const inputLength = Math.max(
    normalizedPrompt.length,
    expandAssistantCitationsForProvider(normalizedPrompt).length,
  );
  const excessCharacters = inputLength - PROVIDER_SEND_TURN_MAX_INPUT_CHARS;
  if (excessCharacters <= 0) return null;

  return resolve(
    msg`${plural(
      { count: excessCharacters },
      {
        one: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} character over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
        other: part`Prompt is ${{ excess: excessCharacters.toLocaleString(locale) }} characters over the ${{ limit: PROVIDER_SEND_TURN_MAX_INPUT_CHARS.toLocaleString(locale) }}-character limit. Shorten or split it before sending.`,
      },
    )}`,
  );
}

export function getComposerSubmissionValidationMessage(
  options: ComposerSubmissionInput,
  resolve: MessageResolver = mSource,
): string | null {
  return options.submissionTarget === "provider-turn"
    ? getComposerPromptLengthValidationMessage(options.providerInput ?? options.prompt, resolve)
    : null;
}

// Answering a question responds to the open request instead of starting a provider turn, so
// provider and turn-send state must not block it. Its own attachments and connection still do.
export function isComposerSubmissionBlocked(input: {
  submissionTarget: ComposerSubmissionInput["submissionTarget"];
  noProviderAvailable: boolean;
  sendDisabledReason: string | null;
  attachmentBlockReason: string | null;
  environmentUnavailable: boolean;
}): boolean {
  return input.submissionTarget === "pending-user-input"
    ? input.attachmentBlockReason !== null || input.environmentUnavailable
    : input.noProviderAvailable || input.sendDisabledReason !== null;
}

export function submitComposerDraft(
  options: ComposerSubmissionInput & {
    resolve?: MessageResolver;
    event: ComposerSubmitEvent | undefined;
    onSend: (event?: ComposerSubmitEvent) => boolean | void;
    extension?: ComposerExtensionValidation | undefined;
    // Image compression can complete between the last render and dispatch.
    readAttachmentCount?: () => number;
  },
): { validationMessage: string | null; didDispatch: boolean } {
  const validationMessage =
    getComposerSubmissionValidationMessage(options, options.resolve) ??
    getComposerExtensionValidationMessage(
      options,
      options.extension,
      options.readAttachmentCount,
      options.resolve,
    );
  if (validationMessage) {
    options.event?.preventDefault();
    return { validationMessage, didDispatch: false };
  }

  if (options.onSend(options.event) === false) {
    options.event?.preventDefault();
    return { validationMessage: null, didDispatch: false };
  }
  return { validationMessage: null, didDispatch: true };
}
