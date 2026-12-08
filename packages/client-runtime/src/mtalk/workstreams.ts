import type {
  WorkstreamActivity,
  WorkstreamBrief,
  WorkstreamThread,
  ThreadPullRequestLink,
} from "@t3tools/contracts";

export {
  threadKey,
  readWorkstreamTag,
  validWorkstreamName,
  workstreamTagChanges,
  ruleLinks,
  placementPrepass,
  shouldPlace,
  placementEligible,
  workstreamNames,
  placementDue,
} from "@t3tools/shared/mtalk/workstreamPlacement";
import {
  threadKey,
  prKey,
  readWorkstreamTag,
  ownedPr,
  visiblePrs,
} from "@t3tools/shared/mtalk/workstreamPlacement";

import { comparePullRequestSummaries } from "../state/pullRequests.ts";

export type Tone = "you" | "blocked" | "moving" | "idle" | "done";
const toneOrder: Record<Tone, number> = { you: 0, blocked: 1, moving: 2, idle: 3, done: 4 };
export function threadTone(t: WorkstreamThread): Tone {
  if (t.snoozed) return "idle";
  if (t.waiting || t.reply) return "you";
  if (t.failed) return "blocked";
  if (t.working) return "moving";
  return t.settledAt ? "done" : "idle";
}
export function prTone(p: ThreadPullRequestLink, threads: readonly WorkstreamThread[]): Tone {
  const s = p.snapshot;
  if (
    threads.some((t) => threadTone(t) === "you") ||
    (s?.state === "open" && s.reviewDecision === "approved" && s.mergeability === "mergeable")
  )
    return "you";
  if (
    s?.state === "open" &&
    (s.reviewDecision === "changes-requested" ||
      s?.checksState === "failing" ||
      s?.mergeability === "conflicting" ||
      s?.rebaseRequired ||
      threads.some((t) => threadTone(t) === "blocked"))
  )
    return "blocked";
  if (
    s?.state === "open" &&
    (threads.some((t) => t.working && !t.snoozed) ||
      (s?.checksState === "pending" &&
        threads.some((t) => visiblePrs(t).some((q) => prKey(q) === prKey(p) && q.watch))))
  )
    return "moving";
  return s && s.state !== "open" && threads.every((t) => t.settledAt) ? "done" : "idle";
}
export function threadStep(t: WorkstreamThread) {
  if (t.stepHint === "babysit") return 4;
  if (t.stepHint === "full-send" || t.worktreePath) return 3;
  if (t.plan || t.stepHint === "architect") return 2;
  return t.stepHint === "dive" ? 1 : 0;
}
function informativePrs(links: readonly ThreadPullRequestLink[]) {
  const byPr = new Map<string, ThreadPullRequestLink>();
  for (const p of links) {
    const prior = byPr.get(prKey(p));
    const a = prior?.snapshot,
      b = p.snapshot;
    const incoming =
      !a ||
      (b &&
        comparePullRequestSummaries(
          {
            state: a.state,
            updatedAt: a.updatedAt ?? a.syncedAt,
            observedAt: Date.parse(a.syncedAt),
          },
          {
            state: b.state,
            updatedAt: b.updatedAt ?? b.syncedAt,
            observedAt: Date.parse(b.syncedAt),
          },
        ) >= 0);
    const chosen = incoming ? p : prior!;
    const snapshot = chosen.snapshot;
    byPr.set(prKey(p), {
      ...chosen,
      source: prior?.source === "created" || p.source === "created" ? "created" : chosen.source,
      snapshot: snapshot
        ? { ...snapshot, author: snapshot.author ?? a?.author ?? b?.author ?? null }
        : null,
    });
  }
  return [...byPr.values()];
}
export function groupWorkstreams(
  threads: readonly WorkstreamThread[],
  accounts: readonly string[],
  now: number,
) {
  const visible = threads.filter((t) => !t.excluded && !t.scheduled);
  const groups = new Map<string, WorkstreamThread[]>();
  const ungrouped: WorkstreamThread[] = [];
  for (const t of visible) {
    const name = readWorkstreamTag(t.tags);
    if (typeof name !== "string") {
      ungrouped.push(t);
      continue;
    }
    const group = groups.get(name) ?? [];
    group.push(t);
    groups.set(name, group);
  }
  const workstreams = [...groups]
    .map(([name, members]) => {
      const prs = informativePrs(members.flatMap(visiblePrs)).filter(
        (p) => !p.snapshot || ownedPr(p, accounts),
      );
      const automation = threads.filter(
        (t) =>
          t.scheduled &&
          !t.excluded &&
          visiblePrs(t).some((p) => prs.some((q) => prKey(p) === prKey(q))),
      );
      const lanes = [
        ...prs
          .filter((p) => p.snapshot)
          .map((p) => {
            const linked = [...members, ...automation].filter((t) =>
              visiblePrs(t).some((q) => prKey(p) === prKey(q)),
            );
            return {
              key: prKey(p),
              title: p.snapshot!.title,
              pr: p,
              threads: linked,
              step: p.snapshot!.state === "merged" ? 5 : p.snapshot!.isDraft ? 3 : 4,
              tone: prTone(
                p,
                linked.filter((t) => !t.scheduled),
              ),
            };
          }),
        ...members
          .filter(
            (t) =>
              !t.settledAt &&
              !visiblePrs(t).some((p) =>
                prs.some(
                  (q) => prKey(p) === prKey(q) && (ownedPr(q, accounts) || q.snapshot === null),
                ),
              ),
          )
          .map((t) => ({
            key: threadKey(t),
            title: t.title,
            pr: null,
            threads: [t],
            step: threadStep(t),
            tone: threadTone(t),
          })),
      ].sort((a, b) => toneOrder[a.tone] - toneOrder[b.tone]);
      const tone = lanes[0]?.tone ?? (members.some((t) => !t.settledAt) ? "idle" : "done");
      const updatedAt = Math.max(
        ...members.map((t) => Date.parse(t.updatedAt)),
        ...prs.map((p) => Date.parse(p.snapshot?.updatedAt ?? p.linkedAt)),
      );
      const section =
        members.every((t) => t.settledAt) &&
        prs.every((p) => p.snapshot && p.snapshot.state !== "open")
          ? "settled"
          : members.every((t) => t.settledAt) ||
              ((tone === "idle" || tone === "done") && now - updatedAt >= 2 * 86400_000)
            ? "inactive"
            : "working";
      return { name, threads: members, automation, prs, lanes, tone, updatedAt, section };
    })
    .sort(
      (a, b) =>
        toneOrder[a.tone] - toneOrder[b.tone] ||
        b.updatedAt - a.updatedAt ||
        a.name.localeCompare(b.name),
    );
  return {
    workstreams,
    ungrouped,
    needsYou: visible.filter((t) => !t.personal && !t.snoozed && t.waiting),
  };
}
export type Workstream = ReturnType<typeof groupWorkstreams>["workstreams"][number];
export function coveredActivity(
  threads: readonly WorkstreamThread[],
  prs: readonly ThreadPullRequestLink[],
): WorkstreamActivity {
  return {
    threads: threads
      .map((t) => ({
        key: threadKey(t),
        messageCount: t.messageCount,
        latestMessageId: t.latestMessageId,
        waiting: t.waiting || t.reply,
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
    prs: prs
      .map((p) => ({
        key: prKey(p),
        state: p.snapshot?.state ?? "unknown",
        review: p.snapshot?.reviewDecision ?? null,
        checks: p.snapshot?.checksState ?? null,
        draft: p.snapshot?.isDraft ?? null,
      }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  };
}
export function sameActivity(a: WorkstreamActivity, b: WorkstreamActivity) {
  return JSON.stringify(a) === JSON.stringify(b);
}
export function briefTrigger(input: {
  enabled: boolean;
  name: string | null;
  settled: boolean;
  brief: WorkstreamBrief | null;
  activity: WorkstreamActivity;
  now: number;
  changedAt: number;
  refresh?: boolean;
  opened?: boolean;
}) {
  const { brief, activity, now } = input;
  if (!input.enabled || input.name === null || input.settled) return false;
  if (input.refresh) return true;
  if (!brief) return input.opened === true;
  if (sameActivity(brief.activity, activity) || now - brief.writtenAt < 600_000) return false;
  const before = new Map(brief.activity.threads.map((t) => [t.key, t]));
  const priorPrs = new Map(brief.activity.prs.map((p) => [p.key, p]));
  const turning =
    priorPrs.size !== activity.prs.length ||
    activity.prs.some((p) => {
      const before = priorPrs.get(p.key);
      return (
        !before ||
        p.state !== before.state ||
        p.review !== before.review ||
        (p.checks === "failing" && before.checks !== "failing")
      );
    }) ||
    before.size !== activity.threads.length ||
    activity.threads.some(
      (t) =>
        !before.has(t.key) ||
        (t.waiting &&
          (!before.get(t.key)?.waiting ||
            t.latestMessageId !== before.get(t.key)?.latestMessageId)),
    );
  const messages = activity.threads.reduce(
    (n, t) => n + Math.max(0, t.messageCount - (before.get(t.key)?.messageCount ?? t.messageCount)),
    0,
  );
  return (
    (turning && now - input.changedAt >= 120_000) ||
    messages >= 5 ||
    now - brief.writtenAt >= 10800_000
  );
}
export function unattendedPrs(threads: readonly WorkstreamThread[], accounts: readonly string[]) {
  const watched = new Set(
    threads
      .flatMap(visiblePrs)
      .filter((p) => p.watch)
      .map(prKey),
  );
  return informativePrs(
    threads.filter((t) => !t.excluded && !t.scheduled).flatMap(visiblePrs),
  ).filter(
    (p) =>
      ownedPr(p, accounts) &&
      p.snapshot?.state === "open" &&
      !watched.has(prKey(p)) &&
      (p.snapshot.reviewDecision === "changes-requested" ||
        p.snapshot.checksState === "failing" ||
        p.snapshot.mergeability === "conflicting" ||
        p.snapshot.rebaseRequired),
  );
}
