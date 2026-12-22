import {
  collectComposerModelMentions,
  type ComposerModelMentionOccurrence,
} from "@t3tools/client-runtime/composer-model-mentions";
import { isProviderSkillUserInvocable } from "@t3tools/client-runtime/providerSkills";
import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { videoMimeType } from "@t3tools/shared/video";
import { type M, mSource, msg } from "gt-react-native";
import {
  assistantCitationLabel,
  collectAssistantCitations,
  expandAssistantCitationsForProvider,
} from "@t3tools/shared/assistantCitations";
import {
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
  type ComposerContextRecord,
  OrchestrationMessageContext,
  type ServerProviderSkill,
  type EnvironmentContextRecord,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  collectComposerContextReferences,
  isImageReferencesOnly,
  sanitizeComposerContextLabel,
} from "@t3tools/shared/composerContextReferences";
import {
  collectComposerInlineTokens,
  composerMathRanges,
  type ComposerInlineToken,
} from "@t3tools/shared/composerInlineTokens";
import { markdownMathRanges } from "@t3tools/shared/markdownMath";

export { reidentifyComposerContext } from "@t3tools/shared/composerContextReferences";

const isMessageContext = Schema.is(OrchestrationMessageContext);
const decodeMessageContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

export function assistantCitationDraftWithinLimit(text: string): boolean {
  return (
    text.length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS &&
    expandAssistantCitationsForProvider(text).length <= PROVIDER_SEND_TURN_MAX_INPUT_CHARS
  );
}

export function composerContextSendBlockReason(
  context?: OrchestrationMessageContext,
  m: M = mSource,
): string | null {
  if (!context) return null;
  if (context.records.length > COMPOSER_CONTEXT_MAX_RECORDS) {
    return m(
      msg`Remove context items until there are at most ${{ max: COMPOSER_CONTEXT_MAX_RECORDS }}.`,
    );
  }
  return !isMessageContext(context) || decodeMessageContext(context)._tag === "None"
    ? m(msg("This draft has too much context to send. Remove some context items and try again."))
    : null;
}

export function composerMentionPath(source: string, context?: OrchestrationMessageContext) {
  const reference = collectComposerContextReferences(source)[0];
  if (reference) {
    const record = context?.records.find((entry) => entry.contextId === reference.contextId);
    return record?.kind === "mention" && "path" in record ? record.path : null;
  }
  const token = collectComposerInlineTokens(`${source} `, { findMath: markdownMathRanges })[0];
  return token?.type === "mention" && token.source === source ? token.value : null;
}

export interface ComposerDocumentAttachment {
  readonly attachmentId: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

export function composerDocumentAttachment(
  source: string,
  context?: OrchestrationMessageContext,
): ComposerDocumentAttachment | null {
  const reference = collectComposerContextReferences(source)[0];
  const record = reference
    ? context?.records.find((entry) => entry.contextId === reference.contextId)
    : undefined;
  return composerDocumentAttachmentRecord(record);
}

export function composerDocumentAttachmentRecord(
  record: ComposerContextRecord | undefined,
): ComposerDocumentAttachment | null {
  if (!record || "payload" in record || record.kind !== "file") return null;
  if (videoMimeType(record) !== null) return null;
  const kind = filePreviewKind(record, { richDocuments: false });
  if (kind === "image" || kind === "pdf" || kind === "video") return null;
  return record;
}

export function createComposerContextHistory() {
  const records = new Map<string, ComposerContextRecord>();
  return (text: string, current?: OrchestrationMessageContext) => {
    for (const record of current?.records ?? []) {
      records.delete(record.contextId);
      records.set(record.contextId, record);
    }
    // Recovery drafts can exceed the send cap. Evict undo-only entries, never live payloads.
    const limit = Math.max(COMPOSER_CONTEXT_MAX_RECORDS, current?.records.length ?? 0);
    while (records.size > limit) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
    return referencedComposerContext(text, { version: 1, records: [...records.values()] });
  };
}

/** Same identity as web: one record per machine, so mentioning it again reuses the chip. */
export function environmentComposerContext(
  environmentId: EnvironmentId,
  label: string,
): EnvironmentContextRecord {
  return {
    version: 1,
    kind: "environment",
    contextId: ComposerContextId.make(`environment_${environmentId}`),
    label: sanitizeComposerContextLabel(label, "environment"),
    environmentId,
  };
}

export type ComposerSkill = Pick<
  ServerProviderSkill,
  "name" | "displayName" | "enabled" | "userInvocable"
>;

export function composerSkillLabels(skills: ReadonlyArray<ComposerSkill>) {
  return new Map(
    skills
      .filter(isProviderSkillUserInvocable)
      .map((skill) => [skill.name, formatProviderSkillDisplayName(skill)]),
  );
}

function findComposerSkillLabel(
  skillLabels: ReadonlyMap<string, string>,
  name: string,
  options?: { readonly caseInsensitive?: boolean },
): string | undefined {
  const exact = skillLabels.get(name);
  if (exact !== undefined || !options?.caseInsensitive) return exact;
  const lower = name.toLowerCase();
  for (const [skillName, label] of skillLabels) {
    if (skillName.toLowerCase() === lower) return label;
  }
  return undefined;
}

/** `/skill` resolves case-insensitively; `$skill` stays exact. */
export function composerSkillLabelForToken(
  skillLabels: ReadonlyMap<string, string>,
  token: Pick<ComposerInlineToken, "value" | "source">,
): string | undefined {
  return findComposerSkillLabel(skillLabels, token.value, {
    caseInsensitive: token.source.startsWith("/"),
  });
}

export function isComposerLeadingSlashSkill(
  skillLabels: ReadonlyMap<string, string>,
  name: string,
): boolean {
  return findComposerSkillLabel(skillLabels, name, { caseInsensitive: true }) !== undefined;
}

/** Composer editor tokens, confirming a leading `/skill` regardless of its typed case. */
export function collectComposerEditorInlineTokens(
  text: string,
  skillLabels: ReadonlyMap<string, string>,
  preserveTrailingFrom?: ReadonlyArray<ComposerInlineToken>,
): ReadonlyArray<ComposerInlineToken> {
  return collectComposerInlineTokens(text, {
    findMath: markdownMathRanges,
    ...(preserveTrailingFrom ? { preserveTrailingFrom } : {}),
    isLeadingSlashSkill: (name) => isComposerLeadingSlashSkill(skillLabels, name),
  });
}

/**
 * Like `$skill`, a typed reference waits for whitespace so `gpt-6` cannot chip on the way to
 * `gpt-6.1`. A chip already shown stays one when backspace removes the space after it.
 */
export function collectComposerModelTokens(
  text: string,
  knownModels: { has(source: string): boolean },
  preserveTrailingFrom: ReadonlyArray<ComposerModelMentionOccurrence> = [],
): ReadonlyArray<ComposerModelMentionOccurrence> {
  return collectComposerModelMentions(text).filter(
    (mention) =>
      knownModels.has(mention.source) &&
      (/\s/u.test(text[mention.end] ?? "") ||
        preserveTrailingFrom.some(
          (token) => token.start === mention.start && token.source === mention.source,
        )),
  );
}

export function composerContextEditorTokens(
  text: string,
  tokens: readonly ComposerInlineToken[],
  skillLabels: ReadonlyMap<string, string>,
  modelTokens: ReadonlyArray<ComposerModelMentionOccurrence> = [],
) {
  const references = collectComposerContextReferences(text);
  const citations = collectAssistantCitations(text);
  const secrets = pastedSecretReferenceFiles(text);
  const inlineTokens = tokens.filter(
    (token) =>
      // `$HOME` and other `$name` text that is not one of the provider's skills stays prose.
      (token.type !== "skill" || composerSkillLabelForToken(skillLabels, token) !== undefined) &&
      !references.some((ref) => token.start < ref.end && token.end > ref.start) &&
      !citations.some((ref) => token.start < ref.end && token.end > ref.start) &&
      !secrets.some((ref) => token.start < ref.end && token.end > ref.start),
  );
  const taken = [
    ...inlineTokens,
    ...references,
    ...citations,
    ...secrets,
    ...composerMathRanges(text, markdownMathRanges),
  ];
  const models = modelTokens.filter(
    (mention) => !taken.some((range) => mention.start < range.end && mention.end > range.start),
  );
  return [
    ...inlineTokens,
    ...citations.map((entry) => ({
      ...entry,
      type: "citation" as const,
      value: assistantCitationLabel(entry.citation),
    })),
    ...references.map((ref) => ({
      type: "context" as const,
      value: ref.label,
      ...ref,
    })),
    ...models.map((mention) => ({
      type: "model" as const,
      value: mention.model,
      ...mention,
    })),
    ...secrets.map((ref) => ({
      type: "secret" as const,
      value: ref.name,
      source: text.slice(ref.start, ref.end),
      start: ref.start,
      end: ref.end,
    })),
  ].sort((a, b) => a.start - b.start);
}

export function referencedComposerContext(text: string, context?: OrchestrationMessageContext) {
  if (!context) return undefined;
  const ids = new Set(collectComposerContextReferences(text).map((ref) => ref.contextId));
  for (const record of context.records) {
    if (
      ids.has(record.contextId) &&
      record.kind === "preview-annotation" &&
      "screenshotContextId" in record &&
      record.screenshotContextId
    ) {
      ids.add(record.screenshotContextId);
    }
  }
  const records = context.records.filter((record) => ids.has(record.contextId));
  if (records.length === 0) return undefined;
  return records.length === context.records.length ? context : { version: 1 as const, records };
}

/** Uploads change attachment ids; keep context bindings attached to the same ordered file. */
export function uploadedComposerContext(
  context: OrchestrationMessageContext | undefined,
  drafts: readonly { readonly id: string }[],
  uploaded: readonly { readonly id?: string }[],
): OrchestrationMessageContext | undefined {
  if (!context) return undefined;
  const ids = new Map(drafts.map((draft, index) => [draft.id, uploaded[index]?.id]));
  return {
    version: 1,
    records: context.records.map((record) =>
      "attachmentId" in record
        ? { ...record, attachmentId: ids.get(record.attachmentId) ?? record.attachmentId }
        : record,
    ),
  };
}

export function serializeComposerMessageForServer(
  composerText: string,
  context: OrchestrationMessageContext | undefined,
): { text: string; context?: OrchestrationMessageContext } {
  const text = isImageReferencesOnly(composerText)
    ? ATTACHMENT_ONLY_BOOTSTRAP_PROMPT
    : composerText;
  return { text, ...(context ? { context } : {}) };
}
