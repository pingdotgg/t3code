import { trimMessageText } from "@t3tools/shared/model";
import { promptLinkSourceControl } from "@t3tools/client-runtime/prompt-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { type RepositoryIdentity, repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import {
  buildNewThreadLink,
  PROMPT_LINK_MAX_PROMPT_LENGTH,
  type PromptLinkRepository,
  sanitizeLinkedPrompt,
} from "@t3tools/shared/promptLinks";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Query from "effect/ui/Query";

import { StoredDraft } from "../../domain/composer/composerSchemas.ts";
import { ComposerApi } from "../../services/ComposerApi.ts";

/** The draft the composer saved under `key`, read when the palette opens. */
export class GetStoredDraft extends Query.Service<GetStoredDraft>()("palette/GetStoredDraft", {
  args: { key: Schema.String },
  success: Schema.NullOr(StoredDraft),
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      ComposerApi,
      (api) =>
        ({ key }) =>
          Effect.map(api.loadDraft(key), Option.getOrNull),
    ),
  );
}

function repositoryOf(
  identity: RepositoryIdentity | null | undefined,
): PromptLinkRepository | null {
  if (identity == null) return null;
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  return promptLinkSourceControl.repository(`https://${key}`);
}

function promptLinkFor(
  prompt: string,
  context?: {
    readonly repository: PromptLinkRepository | null;
    readonly provider: string | null;
    readonly model: string | null;
  },
): string | null {
  const trimmed = isAttachmentOnlyBootstrapPrompt(prompt) ? "" : trimMessageText(prompt);
  if (trimmed.length > PROMPT_LINK_MAX_PROMPT_LENGTH) return null;
  if (sanitizeLinkedPrompt(trimmed).text.length === 0) return null;
  return buildNewThreadLink({ prompt: trimmed, ...context });
}

export interface PromptLinks {
  readonly plain: string;
  /** Also names the project's repository and the thread's model; null without one. */
  readonly withContext: string | null;
}

/** apps/web's composerPromptLink pair for the open thread's saved draft. */
export function promptLinksOf(input: {
  readonly draft: string;
  readonly repositoryIdentity: RepositoryIdentity | null | undefined;
  /** The thread's provider driver, as the hosted app names it; null when unknown. */
  readonly provider: string | null;
  readonly model: string;
}): PromptLinks | null {
  // A link carries plain text, so context chips become their labels, as on a sent message.
  const prompt = replaceComposerContextReferences(input.draft, (reference) => reference.label);
  const plain = promptLinkFor(prompt);
  if (plain === null) return null;
  const repository = repositoryOf(input.repositoryIdentity);
  return {
    plain,
    withContext:
      repository === null
        ? null
        : promptLinkFor(prompt, {
            repository,
            provider: input.provider,
            model: input.provider === null ? null : input.model,
          }),
  };
}
