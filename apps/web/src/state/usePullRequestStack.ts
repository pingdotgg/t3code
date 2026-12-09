import { useAtomValue } from "@effect/atom-react";
import { ThreadPullRequestLink, type EnvironmentId, type PullRequestRef } from "@t3tools/contracts";
import { useMessages } from "gt-react";
import { Atom } from "effect/reactivity";
import * as Schema from "effect/Schema";
import {
  savedPullRequestStack,
  pullRequestStackView,
} from "../components/pullRequest/pullRequestStackSnapshot";
import { pullRequestStackAtom } from "./pullRequests";
import { useEnvironmentQuery } from "./query";
import { environmentThreadShells } from "./threads";

const NOT_ANSWERED = Atom.make(false);

let sameLinksCached:
  | ((
      left: ReadonlyArray<ThreadPullRequestLink>,
      right: ReadonlyArray<ThreadPullRequestLink>,
    ) => boolean)
  | undefined;
const sameLinks = (
  left: ReadonlyArray<ThreadPullRequestLink>,
  right: ReadonlyArray<ThreadPullRequestLink>,
) => (sameLinksCached ??= Schema.toEquivalence(Schema.Array(ThreadPullRequestLink)))(left, right);

// Shell pushes recreate link arrays; reuse equal lists so streaming does not re-render the stack.
const environmentPullRequestLinksAtom = Atom.family((environmentId: EnvironmentId) => {
  let previous: ReadonlyArray<ThreadPullRequestLink> = [];
  return Atom.make((get) => {
    const next = get(environmentThreadShells.environmentThreadsAtom(environmentId)).flatMap(
      (thread) => thread.pullRequests ?? [],
    );
    if (sameLinks(previous, next)) return previous;
    previous = next;
    return next;
  }).pipe(Atom.withLabel(`web-environment-pull-request-links:${environmentId}`));
});

export function usePullRequestStack(
  environmentId: EnvironmentId,
  reference: PullRequestRef | null,
) {
  const resolve = useMessages();
  const links = useAtomValue(environmentPullRequestLinksAtom(environmentId));
  const saved = reference === null ? null : savedPullRequestStack(links, reference);
  const query = useEnvironmentQuery(
    reference === null ? null : pullRequestStackAtom({ environmentId, input: reference }),
    resolve,
  );
  const answered = useAtomValue(
    reference === null
      ? NOT_ANSWERED
      : pullRequestStackAtom.answered({ environmentId, input: reference }),
  );
  const view = pullRequestStackView(query, saved, resolve);
  // A saved answer paints; merging waits for this session's own host answer.
  return { ...query, ...view, isFresh: view.isFresh && answered };
}
