import { useAtomValue } from "@effect/atom-react";
import {
  pullRequestStackMergeScope,
  savedPullRequestStack,
} from "@t3tools/client-runtime/pull-request-stack";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { threadPullRequestLinkMode } from "@t3tools/client-runtime/thread-pull-request-compatibility";
import type { PullRequestDetail, PullRequestStack } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useCallback, useMemo, useRef } from "react";

import { type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { pullRequestStackAtom } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { environmentThreadShells } from "../../state/threads.ts";
import { changeRequestTerm, changeRequestTermKind } from "./pullRequestActions.ts";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";

const NO_STACK = Atom.make(AsyncResult.initial<PullRequestStack | null, never>(false));
const NOT_ANSWERED = Atom.make(false);

/**
 * apps/mobile's usePullRequestStack: the host's stack for the pull request, or the one saved on
 * its linked threads while the host has not answered (for navigation only, never a merge).
 */
export function usePullRequestStack(params: PullRequestParams, pr: PullRequestDetail | null) {
  const m = useMessages();
  const linkMode = useAtomValue(serverEnvironment.configValueAtom(params.environmentId), (config) =>
    threadPullRequestLinkMode(config?.environment.capabilities),
  );
  const supported = linkMode === "multiple" && pr?.capabilities.stacks === true;
  const host =
    params.host ?? (pr ? sourceControlClients.parseChangeRequestUrl(pr.url)?.link.host : undefined);
  const reference = useMemo(
    () => ({ ...pullRequestTarget(params).input, ...(host ? { host } : {}) }),
    [params, host],
  );
  const lastSavedRef = useRef<{ readonly key: string; readonly value: PullRequestStack | null }>({
    key: "",
    value: null,
  });
  const saved = useAtomValue(
    environmentThreadShells.navigationThreadShellsAtom,
    useCallback(
      (threads) => {
        const next = savedPullRequestStack(
          threads
            .filter((thread) => thread.environmentId === params.environmentId)
            .flatMap((thread) => thread.pullRequests ?? []),
          reference,
        );
        if (next === null) return null;
        const serialized = JSON.stringify(next);
        if (lastSavedRef.current.key === serialized) return lastSavedRef.current.value;
        lastSavedRef.current = { key: serialized, value: next };
        return next;
      },
      [params.environmentId, reference],
    ),
  );
  const stackAtom = useMemo(
    () =>
      supported
        ? pullRequestStackAtom({ environmentId: params.environmentId, input: reference })
        : NO_STACK,
    [params.environmentId, reference, supported],
  );
  const answeredAtom = useMemo(
    () =>
      supported
        ? pullRequestStackAtom.answered({ environmentId: params.environmentId, input: reference })
        : NOT_ANSWERED,
    [params.environmentId, reference, supported],
  );
  const result = useAtomValue(stackAtom);
  const answered = useAtomValue(answeredAtom);
  const success = result._tag === "Success";
  const stack = success ? result.value : (AsyncResult.getOrElse(result, () => null) ?? saved);
  const error = result._tag === "Failure" ? m(msg("Couldn't load the stack.")) : null;
  const isFresh = supported && success && !result.waiting && answered;
  const supportsStackActions = supported && pr?.capabilities.stackActions === true;
  const refresh = useCallback(() => appAtomRegistry.refresh(stackAtom), [stackAtom]);
  return useMemo(
    () => ({ stack, error, isFresh, supportsStackActions, refresh }),
    [error, isFresh, refresh, stack, supportsStackActions],
  );
}

export type PullRequestStackState = ReturnType<typeof usePullRequestStack>;

/** apps/mobile's pullRequestStackMerge. */
export function pullRequestStackMerge(
  stack: PullRequestStack,
  number: number,
  provider: string | undefined,
  resolve: MessageResolver,
) {
  const term = changeRequestTermKind(changeRequestTerm(provider));
  const { blocker, ...scope } = pullRequestStackMergeScope(stack, number);
  const reason =
    blocker === "not-in-stack"
      ? resolve(
          msg(
            "This {term, select, mr {merge request} cr {change request} other {pull request}} is no longer in the stack. Refresh it.",
            { term },
          ),
        )
      : blocker === "no-open-layers"
        ? resolve(
            msg(
              "There are no open layers to merge through this {term, select, mr {merge request} cr {change request} other {pull request}}.",
              { term },
            ),
          )
        : blocker === "closed-layers"
          ? resolve(msg("Reopen the closed layers before merging this stack."))
          : blocker === "draft-layers"
            ? resolve(msg("Mark every layer being merged ready for review."))
            : blocker === "missing-revisions"
              ? resolve(msg("Refresh the stack to load its latest revisions before merging."))
              : null;
  return { ...scope, reason };
}
