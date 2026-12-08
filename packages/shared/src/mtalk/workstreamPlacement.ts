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
  const owner = tags.findLast((t) => t.startsWith("ws:") && t.length > 3);
  const tag = owner ?? tags.findLast((t) => t.startsWith("ws~:") && t.length > 4);
  return tag === "ws:-" ? null : tag?.slice(owner ? 3 : 4);
}
export function validWorkstreamName(name: string) {
  name = name.trim();
  return (
    name.length > 0 &&
    name.length <= 60 &&
    !["-", "ungrouped", ".", ".."].includes(name.toLowerCase()) &&
    !/[\x00-\x1f\x7f/\\?#%]/.test(name)
  );
}
export function workstreamTagChanges(
  tags: readonly string[],
  name: string | null | undefined,
  automatic = false,
) {
  name = typeof name === "string" ? name.trim() : name;
  const prefix = automatic ? "ws~:" : "ws:";
  const target = name === undefined ? undefined : `${prefix}${name ?? "-"}`;
  const current = tags.findLast((tag) => tag.startsWith(prefix));
  return [
    ...(target && current !== target && tags.includes(target)
      ? [{ tag: target, enabled: false }]
      : []),
    ...(target && current !== target ? [{ tag: target, enabled: true }] : []),
    ...tags
      .filter(
        (tag) =>
          (tag.startsWith(prefix) || (!automatic && tag.startsWith("ws~:"))) && tag !== target,
      )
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
        p.snapshot !== null &&
        (ap.length <= 2 || a.branch === p.snapshot.headBranch) &&
        bp.some(
          (q) =>
            prKey(p) === prKey(q) &&
            q.snapshot !== null &&
            (ownedPr(p, accounts) || ownedPr(q, accounts)) &&
            (bp.length <= 2 || b.branch === q.snapshot.headBranch),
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
    (a.defaultBranch
      ? a.branch !== a.defaultBranch
      : !["main", "master", "trunk", "develop"].includes(a.branch)) &&
    (b.defaultBranch
      ? b.branch !== b.defaultBranch
      : !["main", "master", "trunk", "develop"].includes(b.branch))
  )
    return "branch";
}
export function placementPrepass(
  threads: readonly WorkstreamThread[],
  accounts: readonly string[],
  now: number,
) {
  const anchors = threads.filter((t) => !t.scheduled && (!t.excluded || t.movedAway));
  const eligible = anchors.filter((t) => placementEligible(t, now));
  const names = new Map(anchors.map((t) => [threadKey(t), readWorkstreamTag(t.tags)]));
  type Proposal = {
    thread: WorkstreamThread;
    name: string;
    reason: "launch" | "pr" | "branch";
    via: WorkstreamThread;
  };
  const result = new Map<string, Proposal>();
  const priority = { launch: 0, pr: 1, branch: 2 };
  let changed = true;
  while (changed) {
    changed = false;
    for (const reason of ["launch", "pr", "branch"] as const) {
      let inherited = true;
      while (inherited) {
        inherited = false;
        for (const t of eligible) {
          const key = threadKey(t);
          if (readWorkstreamTag(t.tags) !== undefined) continue;
          const current = result.get(key);
          if (current && priority[current.reason] < priority[reason]) continue;
          const parent =
            current?.reason === reason
              ? anchors.find((p) => threadKey(p) === threadKey(current.via))
              : anchors.find(
                  (p) =>
                    threadKey(p) !== key &&
                    (!p.excluded || (reason === "launch" && p.movedAway)) &&
                    typeof names.get(threadKey(p)) === "string" &&
                    ruleLinks(t, p, accounts) === reason,
                );
          if (!parent) continue;
          const name = names.get(threadKey(parent));
          if (typeof name !== "string" || (current?.name === name && current.reason === reason))
            continue;
          names.set(key, name);
          result.set(key, { thread: t, name, reason, via: parent });
          inherited = changed = true;
        }
      }
    }
  }
  return [...result.values()];
}

export function placementEligible(t: WorkstreamThread, now: number) {
  return (
    !t.excluded &&
    !t.scheduled &&
    t.finished &&
    t.automaticEligible !== false &&
    (!t.settledAt || now - Date.parse(t.settledAt) <= 7 * 86400_000)
  );
}
export function workstreamNames(threads: readonly WorkstreamThread[]) {
  return [
    ...new Set(
      threads
        .filter((t) => !t.excluded && !t.scheduled)
        .flatMap((t) => {
          const name = readWorkstreamTag(t.tags);
          return typeof name === "string" ? [name] : [];
        }),
    ),
  ].sort();
}
export function shouldPlace(
  t: WorkstreamThread,
  previous: WorkstreamPlacement | undefined,
  now: number,
  nameSet?: string,
) {
  return (
    placementEligible(t, now) &&
    readWorkstreamTag(t.tags) === undefined &&
    (!previous ||
      previous.name !== null ||
      t.messageCount - previous.messageCount >= 5 ||
      (nameSet !== undefined && hasNewNames(previous.nameSet, nameSet)))
  );
}
export function placementDue(enabled: boolean, now: number, lastNewThreadAt: number) {
  return enabled && now - lastNewThreadAt >= 120_000;
}

function hasNewNames(previous: string | undefined, current: string) {
  const before: string[] = previous ? JSON.parse(previous) : [];
  const after: string[] = JSON.parse(current);
  return after.some((n) => !before.includes(n));
}
