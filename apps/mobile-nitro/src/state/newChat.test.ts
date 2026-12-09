import type { DraftLinkedIssue } from "@t3tools/client-runtime/issue-agent-tasks";
import { EnvironmentId, IssueTrackerKind, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn(
    async (_chat: {
      readonly pullRequestReference?: string;
      readonly linkedIssue?: DraftLinkedIssue;
    }) => ({
      _tag: "Queued" as const,
    }),
  ),
}));

vi.mock("../platform/native.ts", () => ({ randomUUID: () => "thread" }));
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
vi.mock("./reviewComments.ts", () => ({
  takeReviewComments: (_key: unknown, text: string) => ({ text, restore: () => {} }),
}));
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
  beginNewChatFromIssue,
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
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

it("keeps a linked issue across workspace mode changes and drops it on project change", async () => {
  const linkedIssue: DraftLinkedIssue = {
    tracker: IssueTrackerKind.make("github"),
    host: "github.com",
    scope: "acme/repo",
    key: "7",
    projectId: ProjectId.make("project"),
    url: "https://github.com/acme/repo/issues/7",
    displayKey: "#7",
    title: "Something is broken",
  };
  beginNewChatFromIssue({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    linkedIssue,
  });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    linkedIssue,
  });

  beginNewChatFromIssue({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    linkedIssue,
  });
  updateNewChat({ projectId: ProjectId.make("other-project") });
  expect(appAtomRegistry.get(newChatDraftAtom)?.linkedIssue).toBeUndefined();
});
