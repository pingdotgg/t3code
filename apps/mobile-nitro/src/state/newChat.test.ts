import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as Effect from "effect/Effect";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat, moveDraftAttachments, restoreDraftAttachments, saved } = vi.hoisted(() => ({
  saved: {
    config: null as object | null,
    preferences: { useLastProjectForNewThreads: false, lastThreadProject: null } as object,
  },
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
  })),
  moveDraftAttachments: vi.fn(),
  restoreDraftAttachments: vi.fn(),
}));

const photo = {
  id: "photo",
  path: "composer-attachments/photo.png",
  name: "photo.png",
  mimeType: "image/png",
  sizeBytes: 10,
  kind: "image" as const,
  width: 1,
  height: 1,
  thumbnailPath: "",
};

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => "thread",
  t3Platform: () => ({
    readDocumentFile: async () => {
      const draft = appAtomRegistry.get(newChatDraftAtom);
      const newChat = { ...draft, threadId: "unsent", baseBranch: "release" };
      return JSON.stringify({
        version: 1,
        drafts: {
          "env:existing": { text: "Follow-up" },
          "env:queued": {
            text: "Queued",
            newChat: { ...newChat, threadId: "queued" },
            newChatPicks: { attachments: [photo] },
          },
          "env:sent": { text: "Sent", newChat: { ...newChat, threadId: "sent" } },
          "env:unsent": {
            text: "Check the build",
            newChat,
            newChatPicks: {
              modelSelection: { instanceId: "claude", model: "haiku" },
              runtimeMode: "approval-required",
              attachments: [photo],
            },
          },
        },
      });
    },
    writeDocumentFile: async () => {},
  }),
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentsAtom: () => Atom.make([]),
  moveDraftAttachments,
  readDraftAttachments: () => [],
  restoreDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./newThreadProject.ts", () => ({ readNewChatSeed: (seed: object) => seed }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => saved.preferences,
  savePreferences: async (patch: object) => {
    saved.preferences = { ...saved.preferences, ...patch };
  },
}));
vi.mock("./server.ts", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(() => saved.config) },
}));
vi.mock("./vcs.ts", () => ({
  vcsEnvironment: {
    readRefs: {
      label: "list refs",
      run: (_registry: unknown, { input }: { input: { cwd: string; query?: string } }) =>
        Effect.succeed({
          refs: [
            { name: input.cwd === "/api" ? "develop" : "development" },
            { name: "origin/topic", isRemote: true },
            { name: "origin/local-only" },
          ].filter((ref) => ref.name.includes(input.query ?? "")),
          nextCursor: null,
          hasPrimaryRemote: false,
        }),
    },
  },
}));
vi.mock("./threadOutbox.ts", () => ({
  readEnvironmentReady: () => true,
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
vi.mock("./threads.ts", () => ({
  projectHasThreadsAtom: () => projectHasThreads,
  environmentThreadShells: {
    threadShellAtom: ({ threadId }: { threadId: string }) =>
      Atom.make(threadId === "sent" ? {} : null),
  },
  composerSettingsAtom: ({ threadId }: { readonly threadId: string }) =>
    threadId === "unsent"
      ? unsentSettings
      : threadId === "unpicked"
        ? Atom.make({})
        : threadId === "picked"
          ? Atom.make({ modelSelection: lastUsed })
          : Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/projects/repo", scripts: [] }),
  },
}));

import * as drafts from "./composerDrafts.ts";
import {
  beginNewChatFromPullRequest,
  moveUnsentNewChats,
  newChatDraftAtom,
  newChatSent,
  pendingTasksAtom,
  resetNewChat,
  selectNewChatProject,
  restoreUnsentNewChats,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext } from "./reviewComments.ts";

const lastUsed = {
  instanceId: "claudeAgent",
  model: "fable",
  options: [{ id: "effort", value: "max" }],
};
const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const projectHasThreads = Atom.make(false).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  saved.config = null;
  enqueueNewChat.mockClear();
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const send = (overrides: { readonly isGitRepo?: boolean; readonly threadId?: string } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft: { ...draft, threadId: ThreadId.make(overrides.threadId ?? "thread") },
    text: "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("reopens only the unsent draft and leaves its content on its environment when switching", async () => {
  const pending = () => appAtomRegistry.get(pendingTasksAtom(undefined));
  const restoring = restoreUnsentNewChats();
  await drafts.waitForComposerDraftsLoaded();
  expect(pending()).toEqual([]);
  outboxReady.resolve(false);
  await restoring;
  expect(pending()).toEqual([]);
  expect(restoreDraftAttachments).not.toHaveBeenCalled();
  const saved = drafts.readComposerDraft("env:unsent").newChat!;
  const fresh = { ...saved, threadId: ThreadId.make("fresh") };
  drafts.setComposerDraftText("env:fresh", "Typed offline");
  drafts.setNewChatTarget(fresh, { runtimeMode: "approval-required", attachments: [] });
  expect(pending()).toMatchObject([{ title: "Typed offline", draft: fresh }]);
  await restoreUnsentNewChats();
  expect(appAtomRegistry.get(unsentSettings)).toEqual({
    modelSelection: { instanceId: "claude", model: "haiku" },
    runtimeMode: "approval-required",
  });
  expect(restoreDraftAttachments).toHaveBeenCalledWith("env:unsent", "env", [photo]);
  expect(restoreDraftAttachments).toHaveBeenCalledTimes(1);
  appAtomRegistry.set(queued, null);
  expect(appAtomRegistry.get(pendingTasksAtom("env:unsent"))).toMatchObject([{ draft: fresh }]);
  expect(drafts.readComposerDraft("env:sent")).toEqual({ text: "Sent", records: [] });
  drafts.forgetNewChatTarget("env:fresh");
  expect(saved.baseBranch).toBe("release");
  expect(pending()).toMatchObject([{ title: "Check the build", draft: saved }]);

  appAtomRegistry.set(newChatDraftAtom, saved);
  const other = EnvironmentId.make("other");
  updateNewChat({ environmentId: other, projectId: null });
  expect(drafts.readComposerDraft("env:unsent").text).toBe("Check the build");
  selectNewChatProject(other, ProjectId.make("next"));
  expect(drafts.readComposerDraft("other:unsent")).toEqual({ text: "", records: [] });
  expect(pending()).toMatchObject([
    { title: "Check the build", draftKey: "env:unsent", draft: saved },
  ]);
  drafts.setComposerDraftText("env:unsent", " ");
  expect(pending()).toEqual([]);
});

it("keeps a missing base editable until a selected repository supplies it or the user changes it", async () => {
  saved.config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: { project: { defaultWorktreeBaseBranch: "develop" } },
    },
  };
  const draft = appAtomRegistry.get(newChatDraftAtom)!;
  const { pullRequestReference: _pr, ...worktree } = draft;
  appAtomRegistry.set(newChatDraftAtom, {
    ...worktree,
    baseBranch: "develop",
    startFromOrigin: false,
  });
  expect((await send()).failure).toBeTruthy();
  expect(enqueueNewChat).not.toHaveBeenCalled();
  updateNewChat({ repositories: ["/web"] });
  expect((await send()).failure).toBeTruthy();
  expect(enqueueNewChat).not.toHaveBeenCalled();
  updateNewChat({ repositories: ["/api"] });
  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    branch: "develop",
    repositories: ["/api"],
  });
  updateNewChat({ baseBranch: "release" });
  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[1]?.[0]).toMatchObject({ branch: "release", text: "hello" });
});

it("keeps qualified worktree bases in their local or remote namespace", async () => {
  const { pullRequestReference: _pr, ...worktree } = appAtomRegistry.get(newChatDraftAtom)!;
  for (const baseBranch of [
    "refs/heads/origin/topic",
    "refs/heads/development",
    "refs/remotes/origin/local-only",
    "refs/remotes/origin/topic",
  ]) {
    saved.config = {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: { project: { defaultWorktreeBaseBranch: baseBranch } },
      },
    };
    appAtomRegistry.set(newChatDraftAtom, { ...worktree, baseBranch, startFromOrigin: false });
    await send();
  }
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.branch)).toEqual([
    "refs/heads/development",
    "refs/remotes/origin/topic",
  ]);
});

it("moves a removed checkout's unsent chat, files included, to one on another machine", async () => {
  const from = { environmentId: EnvironmentId.make("env"), projectId: ProjectId.make("removed") };
  const to = { environmentId: EnvironmentId.make("other"), projectId: ProjectId.make("kept") };
  const chat = {
    ...appAtomRegistry.get(newChatDraftAtom)!,
    ...from,
    threadId: ThreadId.make("unpicked"),
    baseBranch: "release",
  };
  appAtomRegistry.set(newChatDraftAtom, chat);
  drafts.setComposerDraftText("env:unpicked", "Fix the login");
  drafts.setNewChatTarget(chat, { runtimeMode: "approval-required", attachments: [photo] });

  await moveUnsentNewChats(from, to);

  const moved = { ...chat, ...to, baseBranch: null };
  expect(drafts.readComposerDraft("other:unpicked")).toEqual({
    text: "Fix the login",
    records: [],
    newChat: moved,
    newChatPicks: { runtimeMode: "approval-required", attachments: [photo] },
  });
  expect(moveDraftAttachments).toHaveBeenCalledWith("env:unpicked", "other:unpicked", "other");
  expect(drafts.readComposerDraft("env:unpicked")).toEqual({ text: "", records: [] });
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(moved);
});

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps the pull request across workspace switches until a base branch is picked", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });

  updateNewChat({ baseBranch: "release", pullRequestReference: undefined });
  // An undefined key would fail the saved draft's schema.
  expect(appAtomRegistry.get(newChatDraftAtom)).not.toHaveProperty("pullRequestReference");
  await send();
  expect(enqueueNewChat.mock.calls[1]?.[0]).toMatchObject({ branch: "release" });
  expect(enqueueNewChat.mock.calls[1]?.[0].pullRequestReference).toBeUndefined();
});

it("keeps worktree picks only when reselecting the same project on the same environment", async () => {
  const projectId = ProjectId.make("project");
  updateNewChat({ baseBranch: "release", repositories: ["api"], pullRequestReference: undefined });
  selectNewChatProject(EnvironmentId.make("env"), projectId);
  await send();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    branch: "release",
    repositories: ["api"],
  });

  selectNewChatProject(EnvironmentId.make("other"), projectId);
  expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
    baseBranch: null,
    repositories: null,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("starts a new project's first thread in its folder and later ones in a worktree", async () => {
  saved.config = {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultThreadEnvMode: "worktree",
      projectSettingsOverrides: { project: { defaultWorktreeBaseBranch: "develop" } },
    },
    newProjectsRoot: "/projects",
  };
  updateNewChat({ workspaceMode: null });
  const { pullRequestReference: _pr, ...draft } = appAtomRegistry.get(newChatDraftAtom)!;
  drafts.setComposerDraftText("env:listed", "Later");
  drafts.setNewChatTarget(
    {
      ...draft,
      environmentId: EnvironmentId.make("env"),
      projectId: ProjectId.make("project"),
      threadId: ThreadId.make("listed"),
    },
    { attachments: [] },
  );
  const listed = () =>
    appAtomRegistry.get(pendingTasksAtom(undefined)).find(({ title }) => title === "Later");
  await send();
  expect(listed()).toMatchObject({ branch: null });
  appAtomRegistry.set(projectHasThreads, true);
  await send();
  expect(listed()).toMatchObject({ branch: "develop" });
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.workspaceMode)).toEqual([
    "local",
    "worktree",
  ]);
  drafts.forgetNewChatTarget("env:listed");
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

it("holds an incoming share until the sent draft is reset, and releases it when the send throws", async () => {
  const sent = appAtomRegistry.get(newChatDraftAtom)!;
  const outbox = Promise.withResolvers<{ readonly queued: boolean }>();
  enqueueNewChat.mockReturnValueOnce(outbox.promise);
  const sending = sendNewChat(sent.threadId, async () => {
    await send();
    resetNewChat(sent);
  });
  const shareTarget = newChatSent(sent.threadId).then(() => appAtomRegistry.get(newChatDraftAtom));
  outbox.resolve({ queued: true });
  expect(await shareTarget).not.toBe(sent);
  await sending;

  const failing = sendNewChat(sent.threadId, () => Promise.reject(new Error("disk full")));
  await newChatSent(sent.threadId);
  await expect(failing).rejects.toThrow("disk full");
});

it("starts a new chat on the model and options the last one was sent with", async () => {
  const provider = (instanceId: string, model: string) => ({
    instanceId,
    driver: instanceId,
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
    models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
  });
  saved.config = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [provider("codex", "gpt-5"), provider("claudeAgent", "fable")],
  };
  await send({ threadId: "picked" });
  await send({ threadId: "unpicked" });
  expect(enqueueNewChat.mock.calls[0]?.[0].modelSelection).toEqual(lastUsed);
  expect(enqueueNewChat.mock.calls[1]?.[0].modelSelection).toEqual(lastUsed);
});
