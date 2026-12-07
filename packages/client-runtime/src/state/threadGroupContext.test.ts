import {
  EnvironmentId,
  ProjectId,
  THREAD_GROUP_INPUT_LIMIT,
  ThreadId,
  type ThreadGroupEvidence,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { encodeThreadGroupInput } from "@t3tools/shared/threadGroupInput";
import { describe, expect, it } from "vite-plus/test";

import {
  buildThreadGroupCandidates,
  threadGroupEvidenceKey,
  threadGroupFacts,
} from "./threadGroupContext.ts";

const mac = EnvironmentId.make("environment-mac");
const linux = EnvironmentId.make("environment-linux");

const link = (
  repository: string,
  number: number,
  source: ThreadPullRequestLink["source"] = "manual",
): ThreadPullRequestLink => ({
  host: "github.com",
  repository,
  number,
  url: `https://github.com/${repository}/pull/${number}`,
  source,
  linkedAt: "2026-01-01T00:00:00.000Z",
  snapshot: null,
  stack: null,
});

const thread = (
  environmentId: EnvironmentId,
  id: string,
  pullRequests: ThreadPullRequestLink[] = [],
) => ({
  environmentId,
  id: ThreadId.make(id),
  projectId: ProjectId.make(`project-${environmentId}`),
  title: `Work on ${id.replace("thread-", "")}`,
  pullRequests,
  linkedPullRequest: null,
  branchPullRequest: null,
  forkedFrom: null,
  delegatedFrom: null,
  handoff: null,
});

const evidenceOf = (entries: ReadonlyArray<readonly [EnvironmentId, ThreadGroupEvidence]>) =>
  new Map(
    entries.map(([environmentId, read]) => [
      threadGroupEvidenceKey(environmentId, read.threadId),
      read,
    ]),
  );

describe("buildThreadGroupCandidates", () => {
  it("joins pull requests and senders across environments by position only", () => {
    const ios = thread(mac, "thread-ios", [link("acme/ios", 31), link("acme/ios", 30, "stack")]);
    const api = thread(linux, "thread-api", [
      link("acme/api", 204),
      link("acme/api", 7, "stack-dismissed"),
    ]);
    const review = thread(linux, "thread-review", [link("acme/api", 204)]);
    const billing = thread(mac, "thread-billing", [link("acme/billing", 204)]);
    const member = thread(mac, "thread-member", [link("acme/ios", 31)]);
    const input = buildThreadGroupCandidates({
      candidates: [ios, api, review, billing],
      groups: [{ group: { id: "group-1", name: "Reader" }, members: [member] }],
      evidence: evidenceOf([
        [
          linux,
          {
            threadId: api.id,
            goal: "Fix the last bug",
            senders: [
              // From the other machine, from an excluded thread, and from a local thread.
              { environmentId: mac, threadId: ios.id, count: 2, text: "Return cached bodies." },
              { environmentId: mac, threadId: ThreadId.make("thread-outside"), count: 9 },
              { threadId: review.id, count: 1 },
            ],
          },
        ],
        [mac, { threadId: ios.id, senders: [{ threadId: member.id, count: 1 }] }],
      ]),
    });
    const { context } = input;

    // Equal numbers in two repositories are two pull requests. A dismissed link is none.
    expect(context.pullRequests.map((pr) => `${pr.repository}#${pr.number}`)).toEqual([
      "github.com/acme/ios#31",
      "github.com/acme/ios#30",
      "github.com/acme/api#204",
      "github.com/acme/billing#204",
    ]);
    expect(context.threads.map((t) => [t.pullRequests, t.stack])).toEqual([
      [[0], [1]],
      [[2], undefined],
      [[2], undefined],
      [[3], undefined],
    ]);
    expect(context.groups[0]?.pullRequests).toEqual([0]);
    expect(context.exchanges).toEqual([
      { from: { group: 0 }, to: { thread: 0 }, count: 1 },
      { from: { thread: 0 }, to: { thread: 1 }, count: 2, text: "Return cached bodies." },
      { from: { thread: 2 }, to: { thread: 1 }, count: 1 },
    ]);
    // Machines on both sides, and no id or address a model could use.
    expect(context.threads.map((t) => t.machine)).toEqual([0, 1, 1, 0]);
    const encoded = encodeThreadGroupInput(input);
    for (const secret of ["thread-", "environment-", "project-", "group-1"]) {
      expect(encoded).not.toContain(secret);
    }

    expect(threadGroupFacts(context, [1, 2], null)).toMatchObject({
      pullRequest: { repository: "github.com/acme/api", number: 204 },
      exchange: { from: { thread: 2 } },
    });
    // The same number in another repository is not a shared pull request.
    expect(threadGroupFacts(context, [1, 3], null)).toEqual({ pullRequest: null, exchange: null });
    expect(threadGroupFacts(context, [0], 0)).toMatchObject({
      pullRequest: { number: 31 },
      exchange: { from: { group: 0 } },
    });
  });

  it("keeps 100 long threads under the input limit, each with a goal", () => {
    const text = "x".repeat(320);
    const candidates = Array.from({ length: 100 }, (_, index) => thread(mac, `thread-${index}`));
    const input = buildThreadGroupCandidates({
      candidates,
      groups: [],
      evidence: evidenceOf(
        candidates.map((candidate) => [
          mac,
          { threadId: candidate.id, goal: text, request: text, outcome: text, senders: [] },
        ]),
      ),
    });
    expect(encodeThreadGroupInput(input).length).toBeLessThanOrEqual(THREAD_GROUP_INPUT_LIMIT);
    expect(input.context.threads.every((t) => (t.goal?.length ?? 0) >= 100)).toBe(true);
  });
});
