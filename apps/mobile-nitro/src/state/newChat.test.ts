import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import * as routing from "@t3tools/client-runtime/state/new-thread-project";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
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
  randomUUID: vi.fn(() => "thread"),
  t3Platform: () => ({
    readCacheFile: async () => {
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
    writeCacheFile: async () => {},
  }),
}));
vi.mock("./composerAttachments.ts", () => ({
  draftAttachmentsAtom: () => Atom.make([]),
  draftImportsPending: () => false,
  moveDraftAttachments,
  readDraftAttachments: () => [],
  restoreDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./environments.ts", () => ({
  environmentCatalog: { catalogValueAtom: Atom.make({ entries: new Map([["env", {}]]) }) },
}));
vi.mock("./threadList.ts", () => ({
  get connectedEnvironmentIdsAtom() {
    return connectedIds;
  },
  environmentOperateScopesAtom: Atom.make(
    new Map([
      ["env", { canOperate: true }],
      ["other", { canOperate: true }],
    ]),
  ),
  environmentServerConfigsAtom: Atom.make(
    new Map([
      ["env", { providers: [] }],
      [
        "other",
        {
          providers: [
            {
              driver: "codex",
              instanceId: "codex",
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated" },
              models: [],
            },
          ],
        },
      ],
    ]),
  ),
}));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => saved.preferences,
  savePreferences: async (patch: object) => {
    saved.preferences = { ...saved.preferences, ...patch };
  },
}));
vi.mock("./server.ts", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(() => saved.config) },
}));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: {
    navigationThreadShellsAtom: Atom.make([]),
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
    get projectsAtom() {
      return projectsAtom;
    },
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import { randomUUID } from "../platform/native.ts";
import * as drafts from "./composerDrafts.ts";
import {
  beginNewChat,
  beginNewChatFromPullRequest,
  moveUnsentNewChats,
  newChatDraftAtom,
  newChatSent,
  pendingTasksAtom,
  pickNewChatProject,
  resetNewChat,
  selectNewChatProject,
  restoreUnsentNewChats,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { readNewThreadProject } from "./newThreadProject.ts";
import { environmentProjects } from "./threads.ts";
import { addPullRequestContext } from "./reviewComments.ts";

const lastUsed = {
  instanceId: "claudeAgent",
  model: "fable",
  options: [{ id: "effort", value: "max" }],
};
const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();
const connectedIds = Atom.make(["env", "other"]);
const projectsAtom = Atom.make(
  ["env", "other"].map((environmentId) => ({
    environmentId,
    id: environmentId === "env" ? "project" : "remote",
    workspaceRoot: "/demo",
    repositoryIdentity: { canonicalKey: "repo" },
  })),
);

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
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

it("routes a late project seed and falls back when the filtered folder has no provider", () => {
  const previous = saved.preferences;
  const projects = appAtomRegistry.get(projectsAtom);
  const preferences = {
    projectGroupingMode: "repository",
    useLastProjectForNewThreads: true,
    lastThreadProject: { environmentId: "env", projectId: "project" },
  };
  try {
    saved.preferences = { ...preferences, projectDefaultEnvironmentIds: { repo: "other" } };
    appAtomRegistry.set(projectsAtom, []);
    vi.mocked(randomUUID).mockReturnValueOnce("00000000-0000-4000-8000-000000000001");
    beginNewChat();
    const draft = appAtomRegistry.get(newChatDraftAtom)!;
    expect(draft.awaitingProject).toBe(true);
    appAtomRegistry.set(projectsAtom, projects);
    const local = appAtomRegistry.get(environmentProjects.projectsAtom)[0]!;
    const target = readNewThreadProject(local);
    selectNewChatProject(target.environmentId, target.id, draft.environmentId);
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject({
      environmentId: "other",
      projectId: "remote",
    });
    expect(appAtomRegistry.get(newChatDraftAtom)?.awaitingProject).toBeUndefined();
    expect(readNewThreadProject(local, { projects: [local] })).toBe(target);
    {
      using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
      expect(readNewThreadProject(local, { projects: [local] })).toBe(local);
    }
    saved.preferences = preferences;
    expect(readNewThreadProject(local, { projects: [local] }).environmentId).toBe("other");
  } finally {
    appAtomRegistry.set(projectsAtom, projects);
    saved.preferences = previous;
  }
});

it("routes the next chat after sending to the default instead of repeating a manual pick", () => {
  const previous = saved.preferences;
  saved.preferences = {
    projectGroupingMode: "repository",
    useLastProjectForNewThreads: true,
    lastThreadProject: { environmentId: "env", projectId: "project" },
    projectDefaultEnvironmentIds: { repo: "other" },
  };
  try {
    const local = appAtomRegistry.get(environmentProjects.projectsAtom)[0]!;
    const remote = appAtomRegistry.get(environmentProjects.projectsAtom)[1]!;
    appAtomRegistry.set(connectedIds, [remote.environmentId]);
    updateNewChat({ projectId: null });
    expect(readNewThreadProject(local)).toBe(remote);
    updateNewChat({ environmentId: local.environmentId, manualEnvironment: true });
    pickNewChatProject(remote, null, local.environmentId);
    const sent = appAtomRegistry.get(newChatDraftAtom)!;
    expect(sent).toMatchObject({
      environmentId: "env",
      projectId: "project",
      manualEnvironment: true,
    });
    resetNewChat(sent);
    expect(appAtomRegistry.get(newChatDraftAtom)?.manualEnvironment).toBeFalsy();
    const target = { environmentId: "other", projectId: "remote" };
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject(target);
    beginNewChat();
    expect(appAtomRegistry.get(newChatDraftAtom)).toMatchObject(target);
  } finally {
    appAtomRegistry.set(connectedIds, ["env", "other"]);
    saved.preferences = previous;
  }
});

it("keeps the prompt when picking a project opens it on another machine", () => {
  const draft = appAtomRegistry.get(newChatDraftAtom)!;
  const source = `env:${draft.threadId}`;
  const destination = `other:${draft.threadId}`;
  const other = EnvironmentId.make("other");
  const remote = ProjectId.make("remote");
  drafts.setComposerDraftText(source, "Read this");
  selectNewChatProject(other, remote, draft.environmentId);
  expect(drafts.readComposerDraft(destination).text).toBe("Read this");
  expect(drafts.readComposerDraft(source).text).toBe("");
  expect(appAtomRegistry.get(newChatDraftAtom)?.pullRequestReference).toBeUndefined();
  selectNewChatProject(draft.environmentId!, draft.projectId!, other);
  expect(drafts.readComposerDraft(source).text).toBe("Read this");
  expect(drafts.readComposerDraft(destination).text).toBe("");
  expect(moveDraftAttachments).toHaveBeenLastCalledWith(destination, source, draft.environmentId);
  drafts.setComposerDraftText(destination, "Separate draft");
  selectNewChatProject(other, remote, draft.environmentId);
  expect(drafts.readComposerDraft(destination).text).toBe("Separate draft");
  expect(drafts.readComposerDraft(source).text).toBe("Read this");
  drafts.clearComposerDraft(source);
  drafts.clearComposerDraft(destination);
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
