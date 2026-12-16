import type { ScopedThreadRef } from "@t3tools/contracts";
import type { LinkedPrompt } from "@t3tools/shared/promptLinks";
import { parseThreadLinkPrompt } from "@t3tools/shared/promptLinksCopy";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";

import { m } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreads, environmentThreadShells } from "../../state/threads.ts";
import { alert } from "../../ui/uikit.ts";
import { applyLinkedPromptToThreadDraft } from "./prompt-link-actions.ts";
import { promptLinkNotice, stepPendingPromptLink } from "./prompt-link-model.ts";

type PendingThreadLink = { readonly ref: ScopedThreadRef; readonly prompt: LinkedPrompt };

let pendingLink: PendingThreadLink | null = null;
let stopWaitingForShell: (() => void) | null = null;
let stopWaitingForDetail: (() => void) | null = null;
let lastIsThreadOnStack: ((ref: ScopedThreadRef) => boolean) | null = null;

function detailLoaded(
  result: AsyncResult.AsyncResult<{ readonly data: Option.Option<unknown> }, unknown>,
): boolean {
  return Option.isSome(Option.flatMap(AsyncResult.value(result), (state) => state.data));
}

function dropPendingLink(): void {
  pendingLink = null;
  lastIsThreadOnStack = null;
  stopWaitingForShell?.();
  stopWaitingForShell = null;
  stopWaitingForDetail?.();
  stopWaitingForDetail = null;
}

/**
 * Parses `threads/<environment>/<thread>?prompt=…` and queues it until the thread screen confirms
 * the thread exists.
 */
export function takeThreadPromptLink(ref: ScopedThreadRef, search: string): void {
  dropPendingLink();
  const parsed = parseThreadLinkPrompt(search, m);
  if (!parsed.ok) {
    alert(m(msg("Could not open link")), parsed.error);
    return;
  }
  if (parsed.value !== null) {
    pendingLink = { ref, prompt: parsed.value };
  }
}

export function resolvePendingThreadPromptLink(
  isThreadOnStack: (ref: ScopedThreadRef) => boolean,
): void {
  if (pendingLink === null) return;
  lastIsThreadOnStack = isThreadOnStack;
  const { ref } = pendingLink;
  const shellAtom = environmentThreadShells.threadShellAtom(ref);
  const detailAtom = environmentThreads.stateAtom(ref.environmentId, ref.threadId);
  const screenHoldsDetail = appAtomRegistry.getNodes().has(detailAtom);
  const step = stepPendingPromptLink(pendingLink, {
    screenOnStack: isThreadOnStack(ref),
    ready:
      appAtomRegistry.get(shellAtom) !== null ||
      (screenHoldsDetail && detailLoaded(appAtomRegistry.get(detailAtom))),
  });
  if (step.pending === null) dropPendingLink();
  if (step.resolve !== null) {
    const { prompt } = step.resolve;
    void applyLinkedPromptToThreadDraft(
      ref,
      prompt,
      promptLinkNotice({ hiddenCharacters: prompt.hiddenCharacters }),
    );
  } else if (step.pending !== null) {
    stopWaitingForShell ??= appAtomRegistry.subscribe(shellAtom, (shell) => {
      if (shell !== null) resolvePendingThreadPromptLink(isThreadOnStack);
    });
    if (screenHoldsDetail) {
      stopWaitingForDetail ??= appAtomRegistry.subscribe(detailAtom, (detail) => {
        if (detailLoaded(detail)) resolvePendingThreadPromptLink(isThreadOnStack);
      });
    }
  }
}

/** A lazily loaded thread screen mounts its detail after the first resolve; wait on it now. */
export function recheckPendingThreadPromptLink(): void {
  if (lastIsThreadOnStack !== null) resolvePendingThreadPromptLink(lastIsThreadOnStack);
}
