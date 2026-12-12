import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  EnvironmentId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  decodeComposerContextFragment,
  encodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import { threadLinkContextReferences } from "@t3tools/shared/composerContextReferences";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadReferenceCopyTarget, threadsChipCopyTarget } from "./threadReference.ts";

const thread = {
  threadRef: { environmentId: EnvironmentId.make("env-1"), threadId: ThreadId.make("thread-1") },
  title: "Fix the login flow",
};

const crossRepositoryPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "other/repo",
  number: 42,
  url: "https://github.com/other/repo/pull/42",
  source: "manual",
  linkedAt: "2026-01-01T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

describe("resolveThreadReferenceCopyTarget", () => {
  it("prefers the open panel pull request over the thread pull request", () => {
    expect(
      resolveThreadReferenceCopyTarget({
        ...thread,
        openPanelPullRequestUrl: "https://github.com/t3/pr/14",
        pullRequests: [crossRepositoryPullRequest],
        linkedPullRequestUrl: "https://github.com/t3/pr/12",
      }),
    ).toMatchObject({
      kind: "pull-request",
      value: "https://github.com/t3/pr/14",
      successTitle: "PR link copied",
    });
  });

  it("copies a thread chip that pastes back as the same thread on its machine", () => {
    const target = resolveThreadReferenceCopyTarget({ ...thread, linkedPullRequestUrl: null });

    expect(target).toMatchObject({
      kind: "thread",
      description: "Fix the login flow",
      successTitle: "Thread copied",
    });
    const pasted = decodeComposerContextFragment(encodeComposerContextFragment(target!.fragment!));
    expect(pasted).toEqual({
      version: 1,
      source: { environmentId: "env-1" },
      records: [
        expect.objectContaining({
          kind: "thread",
          environmentId: "env-1",
          threadId: "thread-1",
          title: "Fix the login flow",
        }),
      ],
    });
    // The plain text opens the thread anywhere and pastes back as the copied record's chip.
    expect(target!.value).toBe("https://app.t3.codes/threads/env-1/thread-1");
    expect(threadLinkContextReferences(target!.value, pasted!.records, () => undefined)).toEqual({
      text: `[Fix the login flow](t3-context://v1/thread/${pasted!.records[0]!.contextId})`,
      records: pasted!.records,
    });
  });
});

describe("threadsChipCopyTarget", () => {
  it("delegates to the single-thread target when given one unique thread", () => {
    const target = threadsChipCopyTarget([thread, thread]);
    expect(target).toMatchObject({
      kind: "thread",
      value: "https://app.t3.codes/threads/env-1/thread-1",
      description: "Fix the login flow",
      successTitle: "Thread copied",
    });
    expect(target?.fragment?.records).toHaveLength(1);
  });

  it("bundles multiple threads with distinct chip IDs so pasting turns each into a chip", () => {
    const second = {
      threadRef: {
        environmentId: EnvironmentId.make("env-2"),
        threadId: ThreadId.make("thread-1"),
      },
      title: "Investigate timeout",
    };
    const target = threadsChipCopyTarget([thread, second]);

    expect(target).toMatchObject({
      kind: "thread",
      value:
        "https://app.t3.codes/threads/env-1/thread-1\nhttps://app.t3.codes/threads/env-2/thread-1",
      description: "Fix the login flow, Investigate timeout",
      successTitle: "2 threads copied",
    });
    const pasted = decodeComposerContextFragment(encodeComposerContextFragment(target!.fragment!));
    expect(pasted?.records).toHaveLength(2);
    expect(pasted!.records[0]!.contextId).not.toBe(pasted!.records[1]!.contextId);
    expect(threadLinkContextReferences(target!.value, pasted!.records, () => undefined)).toEqual({
      text: [
        `[Fix the login flow](t3-context://v1/thread/${pasted!.records[0]!.contextId})`,
        `[Investigate timeout](t3-context://v1/thread/${pasted!.records[1]!.contextId})`,
      ].join("\n"),
      records: pasted!.records,
    });
  });

  it("caps clipboard fragment records at the contract limit while keeping every plain-text link", () => {
    const many = Array.from({ length: COMPOSER_CONTEXT_MAX_RECORDS + 1 }, (_, index) => ({
      threadRef: {
        environmentId: EnvironmentId.make("env-1"),
        threadId: ThreadId.make(`thread-${index}`),
      },
      title: `Thread ${index}`,
    }));
    const target = threadsChipCopyTarget(many)!;
    expect(target.value.split("\n")).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS + 1);
    const decoded = decodeComposerContextFragment(encodeComposerContextFragment(target.fragment!));
    expect(decoded?.records).toHaveLength(COMPOSER_CONTEXT_MAX_RECORDS);
  });
});
