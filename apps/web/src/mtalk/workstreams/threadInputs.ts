import { overlayWorkstreamPr } from "./prSnapshot";
import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import {
  sharedPullRequestSummaryAtom,
  linkedPullRequestDetailAtom,
} from "../../state/pullRequests";
import { environmentThreadShells } from "../../state/threads";

const workstreamShellsAtom = Atom.make((get) =>
  get(environmentThreadShells.quietThreadShellsAtom).map((t) => {
    const links = [...t.pullRequests];
    for (const fallback of [t.branchPullRequest, t.linkedPullRequest]) {
      if (
        !fallback ||
        links.some(
          (p) =>
            p.number === fallback.number &&
            p.repository.toLowerCase() === fallback.repository.toLowerCase(),
        )
      )
        continue;
      let host: string;
      try {
        host = new URL(fallback.url).hostname;
      } catch {
        continue;
      }
      links.push({
        host,
        repository: fallback.repository,
        number: fallback.number,
        url: fallback.url,
        source: "manual",
        linkedAt: t.updatedAt,
        snapshot: null,
        stack: null,
      });
      // Older servers expose only the branch reference; use the existing cached summary read.
      get(
        linkedPullRequestDetailAtom({
          environmentId: t.environmentId,
          input: {
            projectId: fallback.projectId,
            host,
            repository: fallback.repository,
            number: fallback.number,
          },
        }),
      );
    }
    return {
      ...t,
      pullRequests: links.map((p): ThreadPullRequestLink => {
        const summary = get(
          sharedPullRequestSummaryAtom(
            t.environmentId,
            { projectId: t.projectId, host: p.host, repository: p.repository, number: p.number },
            true,
          ),
        );
        return overlayWorkstreamPr(p, summary);
      }),
    };
  }),
);
export function useWorkstreamShells(enabled: boolean) {
  return useAtomValue(
    enabled ? workstreamShellsAtom : environmentThreadShells.quietThreadShellsAtom,
  );
}
