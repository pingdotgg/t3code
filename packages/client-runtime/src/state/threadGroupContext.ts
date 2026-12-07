import {
  THREAD_GROUP_EVIDENCE_THREADS,
  THREAD_GROUP_INPUT_LIMIT,
  type EnvironmentId,
  type ThreadGroup,
  type ThreadGroupCandidates,
  type ThreadGroupContext,
  type ThreadGroupEvidence,
  type ThreadGroupRef,
  type ThreadId,
} from "@t3tools/contracts";
import { encodeThreadGroupInput } from "@t3tools/shared/threadGroupInput";
import { visibleThreadPullRequests } from "@t3tools/shared/threadPullRequests";

import { legacyThreadPullRequestKey, threadPullRequestKeyOf } from "../threadPullRequests.ts";
import type { EnvironmentThreadShell } from "./models.ts";

type Thread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "title"
  | "pullRequests"
  | "linkedPullRequest"
  | "branchPullRequest"
  | "forkedFrom"
  | "delegatedFrom"
  | "handoff"
>;

export interface ThreadGroupMembers<T extends Thread = Thread> {
  readonly group: ThreadGroup;
  readonly members: readonly T[];
}

// The members of an existing group whose conversations stand for it.
const GROUP_EVIDENCE_MEMBERS = 3;
const MAX_REFERENCES = 20;

/** Excerpt lengths to try, longest first: goal, request, outcome. A goal always stays. */
const BUDGETS = [
  [320, 240, 240],
  [240, 160, 160],
  [200, 120, 0],
  [160, 0, 0],
  [100, 0, 0],
] as const;

export const threadGroupEvidenceKey = (environmentId: EnvironmentId, threadId: ThreadId) =>
  `${environmentId}\n${threadId}`;

function cut(text: string | undefined, length: number) {
  if (!text || length === 0) return undefined;
  const characters = Array.from(text);
  return characters.length > length ? `${characters.slice(0, length - 1).join("")}…` : text;
}

/**
 * The threads each environment reads for one run: its movable threads, then a few members of
 * each existing group. An environment with none is not asked.
 */
export function threadGroupEvidenceRequests(
  candidates: readonly Thread[],
  groups: readonly ThreadGroupMembers[],
) {
  const requests = new Map<EnvironmentId, ThreadId[]>();
  const add = (thread: Thread) => {
    const ids = requests.get(thread.environmentId) ?? [];
    if (ids.length < THREAD_GROUP_EVIDENCE_THREADS) ids.push(thread.id);
    requests.set(thread.environmentId, ids);
  };
  candidates.forEach(add);
  for (const { members } of groups) members.slice(0, GROUP_EVIDENCE_MEMBERS).forEach(add);
  return requests;
}

/**
 * Joins what every environment read into one model input. Threads, groups and pull requests
 * become positions in this request, and a link to a thread outside it is dropped, so no thread id
 * or machine address reaches the model.
 */
export function buildThreadGroupCandidates(input: {
  readonly candidates: readonly Thread[];
  readonly groups: readonly ThreadGroupMembers[];
  /** By `threadGroupEvidenceKey`. */
  readonly evidence: ReadonlyMap<string, ThreadGroupEvidence>;
}): Pick<ThreadGroupCandidates, "titles" | "groups"> & { readonly context: ThreadGroupContext } {
  const { candidates, groups, evidence } = input;
  const keyOf = (thread: Thread) => threadGroupEvidenceKey(thread.environmentId, thread.id);
  const position = (index: Map<string, number>, key: string) =>
    index.get(key) ?? index.set(key, index.size).size - 1;

  const refs = new Map<string, ThreadGroupRef>();
  candidates.forEach((thread, index) => refs.set(keyOf(thread), { thread: index }));
  groups.forEach(({ members }, index) => {
    for (const member of members) refs.set(keyOf(member), { group: index });
  });
  const sameRef = (a: ThreadGroupRef, b: ThreadGroupRef) => JSON.stringify(a) === JSON.stringify(b);

  const pullRequestIndex = new Map<string, number>();
  const pullRequests: Array<ThreadGroupContext["pullRequests"][number]> = [];
  // A pull request is its forge host, repository and number together, never its number alone.
  const pullRequest = (key: string, title?: string, state?: string) => {
    const index = position(pullRequestIndex, key);
    const separator = key.lastIndexOf("#");
    const known = pullRequests[index];
    pullRequests[index] = {
      repository: key.slice(0, separator).slice(0, 200),
      number: Number(key.slice(separator + 1)),
      ...(known?.title ? { title: known.title } : title ? { title: cut(title, 120)! } : {}),
      ...(known?.state ? { state: known.state } : state ? { state } : {}),
    };
    return index;
  };
  const pullRequestsOf = (thread: Thread) => {
    const own = new Set<number>();
    const stack = new Set<number>();
    const links = visibleThreadPullRequests(thread.pullRequests ?? []);
    for (const link of links) {
      (link.source === "stack" ? stack : own).add(
        pullRequest(threadPullRequestKeyOf(link), link.snapshot?.title, link.snapshot?.state),
      );
    }
    // A branch pull request the thread dismissed stays in `pullRequests` as a tombstone.
    if ((thread.pullRequests ?? []).length === 0) {
      for (const legacy of [thread.linkedPullRequest, thread.branchPullRequest]) {
        if (legacy)
          own.add(pullRequest(threadPullRequestKeyOf(legacyThreadPullRequestKey(legacy))));
      }
    }
    return {
      own: [...own].slice(0, MAX_REFERENCES),
      stack: [...stack].filter((index) => !own.has(index)).slice(0, MAX_REFERENCES),
    };
  };

  const machines = new Map<string, number>();
  const projects = new Map<string, number>();
  const threadLinks = candidates.map((thread) => ({
    machine: position(machines, thread.environmentId),
    project: position(projects, `${thread.environmentId}\n${thread.projectId}`),
    links: pullRequestsOf(thread),
  }));
  const groupLinks = groups.map(({ members }) => [
    ...new Set(members.flatMap((member) => pullRequestsOf(member).own)),
  ]);

  const exchanges = new Map<string, ThreadGroupContext["exchanges"][number]>();
  const relations = new Map<string, ThreadGroupContext["relations"][number]>();
  const relate = (
    kind: ThreadGroupContext["relations"][number]["kind"],
    from: ThreadGroupRef | undefined,
    to: ThreadGroupRef | undefined,
  ) => {
    if (from && to && !sameRef(from, to))
      relations.set(JSON.stringify([from, to]), { kind, from, to });
  };
  for (const thread of [...candidates, ...groups.flatMap(({ members }) => members)]) {
    const self = refs.get(keyOf(thread))!;
    const at = (environmentId: EnvironmentId, threadId: ThreadId) =>
      refs.get(threadGroupEvidenceKey(environmentId, threadId));
    for (const sender of evidence.get(keyOf(thread))?.senders ?? []) {
      // A sender with no environment is a thread on the receiver's own machine.
      const from = at(sender.environmentId ?? thread.environmentId, sender.threadId);
      if (!from || sameRef(from, self)) continue;
      const key = JSON.stringify([from, self]);
      const known = exchanges.get(key);
      const text = known?.text ?? sender.text;
      exchanges.set(key, {
        from,
        to: self,
        count: (known?.count ?? 0) + sender.count,
        ...(text ? { text } : {}),
      });
    }
    if (thread.forkedFrom?.type === "run") {
      relate("fork", at(thread.environmentId, thread.forkedFrom.threadId), self);
    }
    if (thread.delegatedFrom) {
      relate(
        "delegation",
        at(thread.delegatedFrom.environmentId, thread.delegatedFrom.threadId),
        self,
      );
    }
    if (thread.handoff?.state === "departed") {
      relate("handoff", self, at(thread.handoff.environmentId, thread.handoff.threadId));
    }
  }

  const titles = candidates.map((thread) => thread.title.slice(0, 256));
  const names = groups.map(({ group }) => group.name);
  const build = ([goal, request, outcome]: (typeof BUDGETS)[number]): ThreadGroupContext => ({
    threads: candidates.map((thread, index) => {
      const read = evidence.get(keyOf(thread));
      const { machine, project, links } = threadLinks[index]!;
      const excerpts = {
        goal: cut(read?.goal, goal),
        request: cut(read?.request, request),
        outcome: cut(read?.outcome, outcome),
      };
      return {
        machine,
        project,
        ...(excerpts.goal ? { goal: excerpts.goal } : {}),
        ...(excerpts.request ? { request: excerpts.request } : {}),
        ...(excerpts.outcome ? { outcome: excerpts.outcome } : {}),
        ...(links.own.length ? { pullRequests: links.own } : {}),
        ...(links.stack.length ? { stack: links.stack } : {}),
      };
    }),
    groups: groups.map(({ members }, index) => {
      const sample = members.slice(0, GROUP_EVIDENCE_MEMBERS);
      const memberGoal = cut(
        sample.map((member) => evidence.get(keyOf(member))?.goal).find(Boolean),
        goal,
      );
      const links = groupLinks[index]!.slice(0, MAX_REFERENCES);
      return {
        titles: sample.map((member) => member.title.slice(0, 80)),
        ...(memberGoal ? { goal: memberGoal } : {}),
        ...(links.length ? { pullRequests: links } : {}),
      };
    }),
    pullRequests: pullRequests.slice(0, 300),
    exchanges: [...exchanges.values()].slice(0, 200),
    relations: [...relations.values()].slice(0, 200),
  });

  // Pull requests and exchanges keep their room. Prose shortens until the run fits.
  let context = build(BUDGETS[0]);
  for (const budget of BUDGETS.slice(1)) {
    if (
      encodeThreadGroupInput({ titles, groups: names, context }).length <= THREAD_GROUP_INPUT_LIMIT
    )
      break;
    context = build(budget);
  }
  return { titles, groups: names, context };
}

/** What the app itself can confirm about a proposed group, from the input the model read. */
export function threadGroupFacts(
  context: ThreadGroupContext,
  threads: readonly number[],
  group: number | null,
) {
  const counts = new Map<number, number>();
  for (const index of group === null ? [] : (context.groups[group]?.pullRequests ?? [])) {
    counts.set(index, 1);
  }
  for (const thread of threads) {
    for (const index of context.threads[thread]?.pullRequests ?? []) {
      counts.set(index, (counts.get(index) ?? 0) + 1);
    }
  }
  const shared = [...counts].find(([, count]) => count > 1)?.[0];
  const inside = (ref: ThreadGroupRef) =>
    "thread" in ref ? threads.includes(ref.thread) : ref.group === group;
  return {
    /** A pull request two of them list, or one lists and the existing group has. */
    pullRequest: shared === undefined ? null : context.pullRequests[shared]!,
    /** An agent in one of them sent a message to another. */
    exchange: context.exchanges.find(({ from, to }) => inside(from) && inside(to)) ?? null,
  };
}
