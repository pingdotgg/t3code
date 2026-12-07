import type { ThreadGroupCandidates } from "@t3tools/contracts";

/**
 * The data the Organize model reads, as the server writes it into the prompt. The client encodes
 * the same text to keep a run under `THREAD_GROUP_INPUT_LIMIT` before it sends anything.
 */
export function encodeThreadGroupInput({
  titles,
  groups,
  context,
}: Pick<ThreadGroupCandidates, "titles" | "groups" | "context">): string {
  if (!context) return JSON.stringify({ titles, groups });
  return JSON.stringify({
    threads: titles.map((title, thread) => ({ thread, title, ...context.threads[thread] })),
    groups: groups.map((name, group) => {
      const { titles: memberTitles, ...evidence } = context.groups[group] ?? { titles: [] };
      return { group, name, memberTitles, ...evidence };
    }),
    pullRequests: context.pullRequests.map((pullRequest, index) => ({
      pullRequest: index,
      ...pullRequest,
    })),
    exchanges: context.exchanges,
    relations: context.relations,
  });
}
