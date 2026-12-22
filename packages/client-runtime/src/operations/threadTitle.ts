import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";
import type { ChatAttachment } from "@t3tools/contracts";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";
import { voiceMessageDuration } from "@t3tools/shared/speech";
import { truncate } from "@t3tools/shared/String";

import {
  composerModelMentionsToPlainText,
  promptModelMentionsToPlainText,
} from "../composerModelMentions.ts";

export interface ThreadTitleSeedInput {
  readonly text: string;
  readonly attachments: ReadonlyArray<
    Pick<ChatAttachment, "type" | "name" | "sizeBytes" | "mimeType">
  >;
  readonly fallbackLabels?: ReadonlyArray<string | null | undefined>;
  readonly listedModels?: ReadonlySet<string> | undefined;
}

function normalizeTitleSeed(value: string): string {
  // Mentioned macOS paths can be NFD; titles show them composed.
  return assistantCitationsToPlainText(value).trim().replace(/\s+/gu, " ").normalize("NFC");
}

function modelMentionsAsSlugs(value: string): string {
  return composerModelMentionsToPlainText(value, (_source, { model }) => model);
}

function attachedImagesTitle(count: number, resolve: M): string {
  return count === 1 ? resolve(msg("Attached image")) : resolve(msg("Attached images"));
}

/**
 * `listedModels` holds the `model:` sources the prompt's environment lists. With it, as an unsent
 * draft's preview passes, only those shorten, and only in prose; a stored title shortens them all.
 */
export function threadTitleTextFromPrompt(
  value: string,
  resolve: M = mSource,
  listedModels?: ReadonlySet<string>,
): string {
  const prompt = listedModels
    ? promptModelMentionsToPlainText(value, (source, { model }) =>
        listedModels.has(source) ? model : undefined,
      )
    : value;
  const imageIds = new Set<string>();
  const prose = replaceComposerContextReferences(prompt, (reference) => {
    if (reference.kind === "image") {
      imageIds.add(reference.contextId);
      return "";
    }
    return reference.label;
  });
  const text = composerFileLinksToPlainText(prose);
  return (
    normalizeTitleSeed(listedModels ? text : modelMentionsAsSlugs(text)) ||
    (imageIds.size > 0 ? attachedImagesTitle(imageIds.size, resolve) : "")
  );
}

export function deriveThreadTitleSeed(input: ThreadTitleSeedInput, resolve: M = mSource): string {
  const text = threadTitleTextFromPrompt(input.text, resolve, input.listedModels);
  if (text.length > 0) {
    return truncate(text);
  }

  const images = input.attachments.filter((attachment) => attachment.type === "image");
  if (images.length > 0) {
    return attachedImagesTitle(images.length, resolve);
  }

  const first = input.attachments[0];
  if (first && voiceMessageDuration(first) !== null) return resolve(msg("Voice"));
  const attachmentName = normalizeTitleSeed(first?.name ?? "");
  if (attachmentName.length > 0) {
    return truncate(resolve(msg`File: ${{ name: attachmentName }}`));
  }

  for (const label of input.fallbackLabels ?? []) {
    const normalized = normalizeTitleSeed(label ?? "");
    if (normalized.length > 0) {
      return truncate(normalized);
    }
  }

  return resolve(msg("New thread"));
}
