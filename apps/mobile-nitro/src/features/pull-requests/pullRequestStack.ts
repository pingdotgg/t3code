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
import { useMemo } from "react";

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
  const config = useAtomValue(serverEnvironment.configValueAtom(params.environmentId));
  const threads = useAtomValue(environmentThreadShells.navigationThreadShellsAtom);
  const supported =
    threadPullRequestLinkMode(config?.environment.capabilities) === "multiple" &&
    pr?.capabilities.stacks === true;
  const host =
    params.host ?? (pr ? sourceControlClients.parseChangeRequestUrl(pr.url)?.link.host : undefined);
  const reference = useMemo(
    () => ({ ...pullRequestTarget(params).input, ...(host ? { host } : {}) }),
    [params, host],
  );
  const saved = useMemo(
    () =>
      savedPullRequestStack(
        threads
          .filter((thread) => thread.environmentId === params.environmentId)
          .flatMap((thread) => thread.pullRequests ?? []),
        reference,
      ),
    [threads, params.environmentId, reference],
  );
  const stackAtom = supported
    ? pullRequestStackAtom({ environmentId: params.environmentId, input: reference })
    : NO_STACK;
  const result = useAtomValue(stackAtom);
  const answered = useAtomValue(
    supported
      ? pullRequestStackAtom.answered({ environmentId: params.environmentId, input: reference })
      : NOT_ANSWERED,
  );
  const success = result._tag === "Success";
  const stack = success ? result.value : (AsyncResult.getOrElse(result, () => null) ?? saved);
  return {
    stack,
    error: result._tag === "Failure" ? m(msg("Couldn't load the stack.")) : null,
    isFresh: supported && success && !result.waiting && answered,
    supportsStackActions: supported && pr?.capabilities.stackActions === true,
    refresh: () => appAtomRegistry.refresh(stackAtom),
  };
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
