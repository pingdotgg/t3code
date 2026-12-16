import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
  })),
}));

let nextId = 0;
vi.mock("../platform/native.ts", () => ({ randomUUID: () => `thread-${++nextId}` }));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ useLastProjectForNewThreads: false, lastThreadProject: null }),
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./threadOutbox.ts", () => ({ enqueueNewChat }));
vi.mock("./threads.ts", () => ({
  composerSettingsAtom: () =>
    Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import {
  beginNewChatFromPullRequest,
  isNewChatSubmitting,
  newChatDraftAtom,
  resetNewChat,
  startNewChat,
  updateNewChat,
  waitForNewChatSubmission,
  withNewChatSubmission,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext } from "./reviewComments.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  nextId = 0;
  enqueueNewChat.mockClear();
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make("thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request chip for retry when the outbox could not be read", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("thread") };
  const chip = pullRequestComposerContext(
    {
      number: 123,
      title: "Fix the build",
      url: pullRequestReference,
      headBranch: "fix-build",
      baseBranch: "main",
      state: "open",
      isDraft: false,
    },
    "pr-123",
  );
  addPullRequestContext(ref, chip);
  enqueueNewChat.mockResolvedValueOnce(null);

  expect((await send()).failure).toEqual(expect.any(String));
  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[1]?.[0].context?.records).toEqual([chip]);
});

it("tracks in-flight submission until reset or failure so concurrent shares wait safely", async () => {
  const sending = appAtomRegistry.get(newChatDraftAtom)!;
  let releaseEnqueue!: (outcome: { readonly queued: boolean } | null) => void;
  enqueueNewChat.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseEnqueue = resolve;
      }),
  );

  // Outer submission scope mirrors NewChatScreen.send: stays active through resetNewChat.
  const settled: string[] = [];
  const handoff = withNewChatSubmission(sending.threadId, async () => {
    const result = await startNewChat({
      draft: sending,
      text: "hello",
      attachments: [],
      currentBranch: "main",
      isGitRepo: true,
      tracksGitRepositories: false,
    });
    expect(result).toEqual({ failure: null, queued: true });
    resetNewChat(sending);
    settled.push("reset");
  });
  expect(isNewChatSubmitting(sending.threadId)).toBe(true);
  const waiter = waitForNewChatSubmission(sending.threadId).then(() => {
    settled.push("share-resumed");
  });

  releaseEnqueue({ queued: true });
  await Promise.all([handoff, waiter]);
  expect(settled).toEqual(["reset", "share-resumed"]);
  expect(isNewChatSubmitting(sending.threadId)).toBe(false);
  const next = appAtomRegistry.get(newChatDraftAtom)!;
  expect(next.threadId).not.toBe(sending.threadId);

  // A failed handoff (null outcome or rejection) also releases the waiter and keeps the draft.
  enqueueNewChat.mockResolvedValueOnce(null);
  const failed = await withNewChatSubmission(next.threadId, () =>
    startNewChat({
      draft: { ...next, environmentId: sending.environmentId, projectId: sending.projectId },
      text: "hello",
      attachments: [],
      currentBranch: "main",
      isGitRepo: true,
      tracksGitRepositories: false,
    }),
  );
  expect(failed.failure).toEqual(expect.any(String));
  expect(isNewChatSubmitting(next.threadId)).toBe(false);
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).toBe(next.threadId);

  enqueueNewChat.mockRejectedValueOnce(new Error("disk full"));
  await expect(
    startNewChat({
      draft: { ...next, environmentId: sending.environmentId, projectId: sending.projectId },
      text: "hello",
      attachments: [],
      currentBranch: "main",
      isGitRepo: true,
      tracksGitRepositories: false,
    }),
  ).rejects.toThrow("disk full");
  expect(isNewChatSubmitting(next.threadId)).toBe(false);
});
