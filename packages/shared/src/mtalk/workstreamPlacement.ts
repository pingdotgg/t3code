import type {
  WorkstreamThread,
  WorkstreamPlacement,
  ThreadPullRequestLink,
} from "@t3tools/contracts";

export const threadKey = (t: { environmentId: string; threadId: string }) =>
  JSON.stringify([t.environmentId, t.threadId]);
export const prKey = (p: Pick<ThreadPullRequestLink, "host" | "repository" | "number">) =>
  JSON.stringify([p.host.toLowerCase(), p.repository.toLowerCase(), p.number]);
export function readWorkstreamTag(tags: readonly string[]): string | null | undefined {
  const tag = tags.findLast((t) => t.startsWith("ws:") && t.length > 3);
  return tag === "ws:-" ? null : tag?.slice(3);
}
export function validWorkstreamName(name: string) {
  return name.trim().length > 0 && name.length <= 61 && name !== "-" && !/[\r\n]/.test(name);
}
export function workstreamTagChanges(tags: readonly string[], name: string | null | undefined) {
  const target = name === undefined ? undefined : `ws:${name ?? "-"}`;
  const current = tags.findLast((tag) => tag.startsWith("ws:"));
  return [
    ...(target && current !== target && tags.includes(target)
      ? [{ tag: target, enabled: false }]
      : []),
    ...(target && current !== target ? [{ tag: target, enabled: true }] : []),
    ...tags
      .filter((tag) => tag.startsWith("ws:") && tag !== target)
      .map((tag) => ({ tag, enabled: false })),
  ];
}
export function ownedPr(p: ThreadPullRequestLink, accounts: readonly string[]) {
  return (
    p.snapshot !== null &&
    (p.source === "created" ||
      accounts.some(
        (a) => a.toLowerCase() === `${p.host}/${p.snapshot?.author?.login}`.toLowerCase(),
      ))
  );
}
export function visiblePrs(t: WorkstreamThread) {
  return t.pullRequests.filter((p) => p.source !== "stack-dismissed");
}
export function ruleLinks(
  a: WorkstreamThread,
  b: WorkstreamThread,
  accounts: readonly string[],
): "launch" | "pr" | "branch" | undefined {
  if (a.launchedBy && threadKey(a.launchedBy) === threadKey(b)) return "launch";
  const ap = visiblePrs(a),
    bp = visiblePrs(b);
  if (
    ap.some(
      (p) =>
        ownedPr(p, accounts) &&
        (ap.length <= 2 || a.branch === p.snapshot?.headBranch) &&
        bp.some(
          (q) =>
            prKey(p) === prKey(q) &&
            ownedPr(q, accounts) &&
            (bp.length <= 2 || b.branch === q.snapshot?.headBranch),
        ),
    )
  )
    return "pr";
  if (
    a.repository &&
    a.repository === b.repository &&
    a.branch &&
    a.branch === b.branch &&
    a.worktreePath &&
    b.worktreePath &&
    a.defaultBranch &&
    b.defaultBranch &&
    a.branch !== a.defaultBranch &&
    b.branch !== b.defaultBranch
  )
    return "branch";
}
export function placementPrepass(
  threads: readonly WorkstreamThread[],
  accounts: readonly string[],
) {
  const anchors = threads.filter((t) => !t.scheduled && (!t.excluded || t.movedAway));
  const eligible = anchors.filter((t) => !t.excluded);
  const names = new Map(anchors.map((t) => [threadKey(t), readWorkstreamTag(t.tags)]));
  const result: Array<{
    thread: WorkstreamThread;
    name: string;
    reason: "launch" | "pr" | "branch";
    via: WorkstreamThread;
  }> = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const t of eligible) {
      if (names.get(threadKey(t)) !== undefined) continue;
      // Launch inheritance wins, then PR, then branch. Never merge placed names.
      for (const reason of ["launch", "pr", "branch"] as const) {
        const parent = anchors.find(
          (p) =>
            (!p.excluded || (reason === "launch" && p.movedAway)) &&
            typeof names.get(threadKey(p)) === "string" &&
            ruleLinks(t, p, accounts) === reason,
        );
        if (!parent) continue;
        const name = names.get(threadKey(parent));
        if (typeof name !== "string") continue;
        names.set(threadKey(t), name);
        result.push({ thread: t, name, reason, via: parent });
        changed = true;
        break;
      }
    }
  }
  return result;
}
export function shouldPlace(
  t: WorkstreamThread,
  previous: WorkstreamPlacement | undefined,
  now: number,
) {
  return (
    !t.excluded &&
    !t.scheduled &&
    readWorkstreamTag(t.tags) === undefined &&
    t.finished &&
    (!t.settledAt || now - Date.parse(t.settledAt) <= 7 * 86400_000) &&
    (!previous || previous.name !== null || t.messageCount - previous.messageCount >= 5)
  );
}
export function placementDue(enabled: boolean, now: number, lastNewThreadAt: number) {
  return enabled && now - lastNewThreadAt >= 120_000;
}
