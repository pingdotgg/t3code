import type { PullRequestDetail } from "@t3tools/contracts/pullRequest";
import { threadPullRequestLinkMode } from "@t2code/client-runtime/thread-pull-request-compatibility";
import type { PullRequestDetail } from "@t2code/contracts";
import { sourceControlClients } from "@t2code/client-runtime/source-control-clients";
import { useAtomValue } from "@effect/atom-react";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";
import { useEnvironmentServerConfig, useNavigationThreadShells } from "../../state/entities";
import { pullRequestStackAtom } from "../../state/pull-requests";
import { useEnvironmentQuery } from "../../state/query";
import { savedPullRequestStack } from "@t3tools/client-runtime/pull-request-stack";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";

const NOT_ANSWERED = Atom.make(false);

export function usePullRequestStack(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = pullRequestTarget(params);
  const config = useEnvironmentServerConfig(target.environmentId);
  const threads = useNavigationThreadShells();
  const supported =
    threadPullRequestLinkMode(config?.environment.capabilities) === "multiple" &&
    pr?.capabilities.stacks === true;
  const reference = useMemo(
    () => ({
      ...pullRequestTarget(params).input,
      host:
        params.host ??
        (pr ? sourceControlClients.parseChangeRequestUrl(pr.url)?.link.host : undefined),
    }),
    [params, pr],
  );
  const saved = useMemo(
    () =>
      savedPullRequestStack(
        threads
          .filter((thread) => thread.environmentId === target.environmentId)
          .flatMap((thread) => thread.pullRequests ?? []),
        reference,
      ),
    [threads, target.environmentId, reference],
  );
  const query = useEnvironmentQuery(
    supported ? pullRequestStackAtom({ ...target, input: reference }) : null,
  );
  const answered = useAtomValue(
    supported ? pullRequestStackAtom.answered({ ...target, input: reference }) : NOT_ANSWERED,
  );
  const stack = query.isSuccess ? query.data : (query.data ?? saved);
  return {
    ...query,
    stack,
    isFresh: supported && query.isSuccess && !query.isPending && answered,
    supportsStackActions: supported && pr?.capabilities.stackActions === true,
  };
}

export type PullRequestStackState = ReturnType<typeof usePullRequestStack>;
