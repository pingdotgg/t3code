import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { promptLinkSourceControl, promptLinkWebPort } from "@t3tools/client-runtime/prompt-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { repositoryGroupingKeyOf } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ServerProvider } from "@t3tools/contracts/server";
import { trimMessageText } from "@t3tools/shared/model";
import {
  buildNewThreadLink,
  PROMPT_LINK_MAX_PROMPT_LENGTH,
  type PromptLinkRepository,
  sanitizeLinkedPrompt,
} from "@t3tools/shared/promptLinks";

import { type ComposerThreadTarget, useComposerDraftStore } from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { configuredHostedAppUrl } from "~/hostedPairing";
import { draftModelSelectionApplies } from "~/lib/chatThreadActions";

import { stackedThreadToast, toastManager } from "../ui/toast";
import { getMessages, msg } from "gt-react";

/** A shareable link to a prompt on the hosted app, or null when the prompt cannot fit in one. */
export function promptLinkFor(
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
  return buildNewThreadLink({ prompt: trimmed, ...context, origin: configuredHostedAppUrl() });
}

export function promptLinkRepositoryOf(
  project: Pick<EnvironmentProject, "repositoryIdentity"> | undefined,
): PromptLinkRepository | null {
  const identity = project?.repositoryIdentity;
  if (identity == null) return null;
  const key = sourceControlClients.canonicalRepositoryKey(repositoryGroupingKeyOf(identity));
  const port = promptLinkWebPort(identity);
  const url = port ? key.replace("/", `:${port}/`) : key;
  // An explicit 443 came from HTTP. HTTPS would normalize it away.
  const scheme = port === "443" ? "http" : "https";
  return promptLinkSourceControl.repository(`${scheme}://${url}`);
}

export function composerPromptLink(input: {
  readonly target: ComposerThreadTarget;
  readonly project: EnvironmentProject | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly threadModelSelection: ModelSelection | null;
  readonly threadStarted: boolean;
  readonly withContext: boolean;
}): string | null {
  const draft = useComposerDraftStore.getState().getComposerDraft(input.target);
  if (!draft) return null;
  // A link carries plain text, so context chips become their labels, as on a sent message.
  const prompt = replaceComposerContextReferences(draft.prompt, (reference) => reference.label);
  if (!input.withContext) return promptLinkFor(prompt);
  const selection =
    (draft.activeProvider && draftModelSelectionApplies(draft, input.threadStarted)
      ? draft.modelSelectionByProvider[draft.activeProvider]
      : undefined) ?? input.threadModelSelection;
  const provider = selection
    ? (input.providers.find((candidate) => candidate.instanceId === selection.instanceId)?.driver ??
      null)
    : null;
  return promptLinkFor(prompt, {
    repository: promptLinkRepositoryOf(input.project),
    provider,
    model: provider === null ? null : (selection?.model ?? null),
  });
}

export async function copyPromptLink(link: string): Promise<void> {
  const m = await getMessages();
  try {
    await writeTextToClipboard(link);
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: m(msg("Could not copy the prompt link")),
        description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
      }),
    );
  }
}
