import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { threadContextRecord } from "@t3tools/shared/composerContextReferences";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const {
  durableOutboxIds,
  enqueueNewChat,
  files,
  listeners,
  onWrite,
  persistedListeners,
  settledListeners,
  startThreadOutbox,
  voiceCancel,
  voiceSnapshot,
} = vi.hoisted(() => ({
  startThreadOutbox: vi.fn(async () => true),
  durableOutboxIds: new Set<string>(),
  settledListeners: new Set<(threadId: string) => void | Promise<void>>(),
  persistedListeners: new Set<(threadIds: ReadonlySet<string>) => void>(),
  files: new Map<string, string>(),
  onWrite: vi.fn((_path: string) => {}),
  listeners: new Set<(state: string) => void>(),
  voiceCancel: vi.fn(),
  voiceSnapshot: vi.fn(() => ({ ownerKey: null as string | null, state: { phase: "idle" } })),
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
    saved: true,
    delivered: false,
    removed: false,
  })),
}));

let nextId = 0;
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => `id-${++nextId}`,
  t3Platform: () => ({
    readCacheFile: async (path: string) => files.get(path),
    writeCacheFile: async (path: string, value: string) => {
      files.set(path, value);
      onWrite(path);
    },
    removeCacheFiles: async () => {},
  }),
}));
vi.mock("../platform/deviceSignals.ts", () => ({
  onAppStateChange: (listener: (state: string) => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
}));
vi.mock("app-t3uikit", () => ({ T3UIKit: vi.fn() }));
vi.mock("../ui/uikit.ts", () => ({}));
vi.mock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
vi.mock("./assets.ts", () => ({ assetEnvironment: {} }));
const mockCatalogAtom = Atom.make({
  isReady: true,
  entries: new Map([["disabled", { enabled: false }]]),
});
vi.mock("./environments.ts", () => ({
  environmentCatalog: {
    get catalogValueAtom() {
      return mockCatalogAtom;
    },
  },
  environmentPresentations: { connectionPhaseAtom: () => Atom.make("offline") },
}));
vi.mock("../features/voice/voiceSession.ts", () => ({
  globalVoiceSession: { cancel: voiceCancel, getSnapshot: voiceSnapshot },
}));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({
    useLastProjectForNewThreads: true,
    lastThreadProject: { environmentId: "disabled", projectId: "last" },
  }),
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({ serverEnvironment: { configValueAtom: () => Atom.make(null) } }));
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  hasDurableOutboxThread: (threadId: string) => durableOutboxIds.has(threadId),
  onOutboxThreadSettled: (listener: (threadId: string) => void | Promise<void>) => {
    settledListeners.add(listener);
    return () => settledListeners.delete(listener);
  },
  onOutboxThreadsPersisted: (listener: (threadIds: ReadonlySet<string>) => void) => {
    persistedListeners.add(listener);
    return () => persistedListeners.delete(listener);
  },
  startThreadOutbox,
  threadOutboxAtom: Atom.make([]),
  launchingChatsAtom: Atom.make([]),
}));
vi.mock("./threads.ts", () => {
  const settings = Atom.family((_key: string) =>
    Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }).pipe(Atom.keepAlive),
  );
  return {
    composerSettingsAtom: (ref: { environmentId: string; threadId: string }) =>
      settings(`${ref.environmentId}:${ref.threadId}`),
    environmentProjects: {
      projectAtom: () =>
        Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
    },
  };
});

import { m } from "../i18n/messages.ts";
import { restoreDraftAttachments } from "./composerAttachments.ts";
import {
  addComposerDraftRecord,
  readComposerDraft,
  setComposerDraftText,
} from "./composerDrafts.ts";
import {
  beginNewChat,
  beginNewChatFromPullRequest,
  discardEnvironmentNewChats,
  isNewChatSubmitting,
  openSavedNewChatDraft,
  resolveNewChatProject,
  pendingTasksAtom,
  startNewChatDrafts,
  newChatDraftAtom,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext, pendingReviewCommentsAtom } from "./reviewComments.ts";
import { threadOutboxAtom } from "./threadOutbox.ts";
import { composerSettingsAtom, environmentProjects } from "./threads.ts";

const pullRequestReference = "https://github.com/acme/repo/pull/123";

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

beforeEach(() => {
  enqueueNewChat.mockClear();
  onWrite.mockReset();
  durableOutboxIds.clear();
  voiceCancel.mockClear();
  voiceSnapshot.mockReset();
  voiceSnapshot.mockReturnValue({ ownerKey: null, state: { phase: "idle" } });
  files.clear();
  appAtomRegistry.reset();
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

function nextDraftsWrite() {
  return new Promise((resolve) =>
    onWrite.mockImplementation((path) => path === "new-chat-drafts.json" && resolve(path)),
  );
}

function currentDraft() {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return draft;
}

const send = (overrides: { readonly isGitRepo?: boolean } = {}) => {
  return startNewChat({
    draft: currentDraft(),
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

it("keeps the draft until the outbox persists or settles it, and preserves concurrent shares", async () => {
  const ref = { environmentId: EnvironmentId.make("env"), threadId: currentDraft().threadId };
  const key = `env:${ref.threadId}`;
  addPullRequestContext(ref, chip);
  setComposerDraftText(key, "hello");
  enqueueNewChat.mockResolvedValueOnce(null);

  expect((await send()).failure).toEqual(expect.any(String));
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toMatchObject([{ title: "hello" }]);

  // A failed outbox write keeps a durable recovery copy until settled or persisted, while hiding
  // the duplicate row from Unsent as long as the in-memory outbox holds the chat.
  enqueueNewChat.mockImplementationOnce(async (chat) => {
    appAtomRegistry.set(threadOutboxAtom, [chat]);
    return { queued: true, saved: false, delivered: false, removed: false };
  });
  expect(await send()).toEqual({ failure: expect.any(String), queued: true });
  expect(enqueueNewChat.mock.calls[1]?.[0].context?.records).toEqual([chip]);
  expect(currentDraft().threadId).not.toBe(ref.threadId);
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toMatchObject([{ kind: "pending" }]);
  expect(readComposerDraft(key).text).toBe("hello");
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(ref))).toMatchObject([{ record: chip }]);
  // If the app restarted before reconnection (outbox empty), the recovery copy stays available.
  appAtomRegistry.set(threadOutboxAtom, []);
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toMatchObject([
    { kind: "draft", title: "hello" },
  ]);
  await Promise.all([...listeners].map((listener) => listener("background")));
  expect(JSON.parse(files.get("new-chat-drafts.json")!)).toMatchObject([{ draft: ref }]);
  expect(files.get("composer-drafts.json")).toContain("hello");
  // A later outbox write saves the chat, which releases the recovery copy from memory only.
  for (const listener of persistedListeners) listener(new Set([ref.threadId]));
  expect(readComposerDraft(key).text).toBe("");
  // The outbox drops a settled chat only once this resolves, so both files must be clean by then.
  await Promise.all([...settledListeners].map((listener) => listener(ref.threadId)));
  expect(JSON.parse(files.get("new-chat-drafts.json")!)).toEqual([]);
  expect(files.get("composer-drafts.json")).not.toContain("hello");
  {
    vi.resetModules();
    const chats = await import("./newChat.ts");
    const { appAtomRegistry: registry } = await import("./registry.ts");
    const composer = await import("./composerDrafts.ts");
    expect(await chats.startNewChatDrafts()).toBe(true);
    expect(registry.get(chats.pendingTasksAtom(m))).toEqual([]);
    expect(composer.readComposerDraft(key).text).toBe("");
  }

  // A chat that finishes delivery before a failed disk write still succeeds and clears its draft.
  const deliveredDraft = currentDraft();
  const deliveredKey = `env:${deliveredDraft.threadId}`;
  setComposerDraftText(deliveredKey, "hello");
  enqueueNewChat.mockResolvedValueOnce({
    queued: false,
    saved: false,
    delivered: true,
    removed: false,
  });
  expect(await send()).toEqual({ failure: null, queued: false });
  expect(readComposerDraft(deliveredKey).text).toBe("");

  // Content shared onto the draft while enqueueNewChat is pending survives cleanup as a new draft.
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
  const sharedDraft = currentDraft();
  const sharedKey = `env:${sharedDraft.threadId}`;
  setComposerDraftText(sharedKey, "hello");
  enqueueNewChat.mockImplementationOnce(async () => {
    expect(isNewChatSubmitting(sharedDraft.threadId)).toBe(true);
    setComposerDraftText(sharedKey, "hello\n\nshared link");
    return { queued: true, saved: true, delivered: false, removed: false };
  });
  expect(await send()).toEqual({ failure: null, queued: true });
  expect(isNewChatSubmitting(sharedDraft.threadId)).toBe(false);
  expect(readComposerDraft(sharedKey).text).toBe("");
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toMatchObject([
    { kind: "draft", title: "shared link" },
  ]);
});

it("writes the drafts file as soon as the outbox takes the chat, and both files before it drops it", async () => {
  const threadId = currentDraft().threadId;
  setComposerDraftText(`env:${threadId}`, "hello");
  await Promise.all([...listeners].map((listener) => listener("background")));
  const written = nextDraftsWrite();

  expect((await send()).failure).toBeNull();
  await written;
  expect(JSON.parse(files.get("new-chat-drafts.json")!)).toEqual([]);
  await Promise.all([...settledListeners].map((listener) => listener(threadId)));
  expect(files.get("composer-drafts.json")).not.toContain("hello");
});

it("does not carry a permission pick to another environment", async () => {
  const from = { environmentId: EnvironmentId.make("env"), threadId: currentDraft().threadId };
  appAtomRegistry.set(composerSettingsAtom(from), { runtimeMode: "approval-required" });
  setComposerDraftText(`env:${from.threadId}`, "hello");
  updateNewChat({ environmentId: EnvironmentId.make("other") });

  expect((await send()).failure).toBeNull();
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({
    environmentId: "other",
    runtimeMode: "full-access",
  });
});

it("reopens a previous new chat and moves its text and mentions with the environment", () => {
  updateNewChat({ baseBranch: "feature", startFromOrigin: false, repositories: ["lib"] });
  const draft = currentDraft();
  const key = `env:${draft.threadId}`;
  const record = threadContextRecord(
    { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("other") },
    "Related",
  );
  setComposerDraftText(key, "Review this");
  addComposerDraftRecord(key, record);
  const from = { environmentId: EnvironmentId.make("env"), threadId: draft.threadId };
  const to = { ...from, environmentId: EnvironmentId.make("other") };
  const settings = { runtimeMode: "full-access" as const };
  appAtomRegistry.set(composerSettingsAtom(from), settings);
  addPullRequestContext(from, chip);
  // Before the environment catalog loads, keep the remembered destination.
  appAtomRegistry.set(mockCatalogAtom, { isReady: false, entries: new Map() });
  beginNewChat();
  expect(currentDraft()).toMatchObject({ environmentId: "disabled", projectId: "last" });
  // An empty draft with active dictation stays parked instead of cancelling the recording.
  const dictating = currentDraft();
  voiceSnapshot.mockReturnValueOnce({
    ownerKey: `disabled:${dictating.threadId}`,
    state: { phase: "transcribing" },
  });
  appAtomRegistry.set(mockCatalogAtom, {
    isReady: true,
    entries: new Map([["disabled", { enabled: false }]]),
  });
  beginNewChat();
  expect(voiceCancel).not.toHaveBeenCalled();
  expect(currentDraft()).toMatchObject({ environmentId: null, projectId: null });
  setComposerDraftText(`disabled:${dictating.threadId}`, "Dictated words");
  expect(
    appAtomRegistry
      .get(pendingTasksAtom(m))
      .map((entry) => entry.title)
      .sort(),
  ).toEqual(["Dictated words", "Review this"]);
  discardEnvironmentNewChats(EnvironmentId.make("disabled"));

  const [task] = appAtomRegistry.get(pendingTasksAtom(m));
  if (task?.kind !== "draft") throw new Error("missing draft");
  openSavedNewChatDraft(task.draft);
  expect(currentDraft()).toEqual(draft);
  expect(readComposerDraft(key)).toEqual({ text: "Review this", records: [record] });

  const fallback = appAtomRegistry.get(
    environmentProjects.projectAtom({
      environmentId: from.environmentId,
      projectId: ProjectId.make("project"),
    }),
  );
  if (!fallback) throw new Error("missing fallback");
  expect(resolveNewChatProject(ProjectId.make("deleted"), [fallback], fallback)).toBeNull();
  updateNewChat({ environmentId: to.environmentId, projectId: null });
  beginNewChat();
  // Permission picks stay with the environment they were made on.
  expect(appAtomRegistry.get(composerSettingsAtom(from))).toEqual(settings);
  expect(appAtomRegistry.get(composerSettingsAtom(to))).not.toMatchObject(settings);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(from))).toEqual([]);
  expect(appAtomRegistry.get(pendingReviewCommentsAtom(to))).toMatchObject([{ record: chip }]);
  expect(readComposerDraft(`other:${draft.threadId}`)).toEqual({
    text: "Review this",
    records: [record],
  });
  expect(readComposerDraft(key)).toEqual({ text: "", records: [] });
  const [moved] = appAtomRegistry.get(pendingTasksAtom(m));
  if (moved?.kind !== "draft") throw new Error("missing projectless draft");
  expect(moved.draft.projectId).toBeNull();
  openSavedNewChatDraft(moved.draft);
  setComposerDraftText(key, "Already typed");
  updateNewChat({ environmentId: from.environmentId, projectId: draft.projectId });
  expect(readComposerDraft(key).text).toBe("Already typed");
  const tasks = appAtomRegistry.get(pendingTasksAtom(m));
  expect(tasks.map((entry) => entry.title).sort()).toEqual(["Already typed", "Review this"]);
  discardEnvironmentNewChats(to.environmentId);
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toMatchObject([{ title: "Already typed" }]);
  discardEnvironmentNewChats(from.environmentId);
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toEqual([]);
});

it("restores backgrounded drafts with their attachments and model, and forgets discarded drafts", async () => {
  await startNewChatDrafts();
  const sentKey = `env:${currentDraft().threadId}`;
  setComposerDraftText(sentKey, "hello");
  beginNewChat();
  updateNewChat({ environmentId: EnvironmentId.make("env") });
  const draft = currentDraft();
  const key = `env:${draft.threadId}`;
  const ref = { environmentId: EnvironmentId.make("env"), threadId: draft.threadId };
  const attachment = {
    id: "a",
    kind: "image" as const,
    path: "composer-attachments/a",
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: 1,
    width: 1,
    height: 1,
    thumbnailPath: "",
  };
  const settings = {
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "custom" },
  };
  appAtomRegistry.set(composerSettingsAtom(ref), settings);
  restoreDraftAttachments(key, ref.environmentId, [attachment]);
  expect(appAtomRegistry.get(pendingTasksAtom(m))).toHaveLength(2);
  setComposerDraftText(key, "Look at this");
  await Promise.all([...listeners].map((listener) => listener("background")));

  // Simulate the outbox write landing before the debounced draft cleanup.
  const sent = appAtomRegistry.get(pendingTasksAtom(m)).find((task) => task.projectId !== null);
  if (sent?.kind !== "draft") throw new Error("missing chat");
  openSavedNewChatDraft(sent.draft);
  const snapshot = new Map(files);
  const written = nextDraftsWrite();
  expect((await send()).failure).toBeNull();
  await written;
  for (const [path, value] of snapshot) files.set(path, value);
  vi.resetModules();
  const chats = await import("./newChat.ts");
  const { appAtomRegistry: registry } = await import("./registry.ts");
  const { readDraftAttachments } = await import("./composerAttachments.ts");
  const composer = await import("./composerDrafts.ts");
  expect(registry.get(chats.pendingTasksAtom(m))).toEqual([]);
  startThreadOutbox.mockResolvedValueOnce(false);
  expect(await chats.startNewChatDrafts()).toBe(false);
  expect(registry.get(chats.pendingTasksAtom(m))).toEqual([]);
  expect(composer.readComposerDraft(sentKey).text).toBe("hello");
  // Even if startThreadOutbox already delivered and removed the chat from threadOutboxAtom before
  // loadSavedChats resumes, hasDurableOutboxThread keeps the stale draft from returning.
  durableOutboxIds.add(enqueueNewChat.mock.calls[0]![0].threadId);
  expect(await chats.startNewChatDrafts()).toBe(true);
  expect(composer.readComposerDraft(sentKey).text).toBe("");
  const [task] = registry.get(chats.pendingTasksAtom(m));
  if (task?.kind !== "draft") throw new Error("missing saved draft");
  chats.openSavedNewChatDraft(task.draft);
  expect(registry.get(chats.newChatDraftAtom)).toEqual(draft);
  expect(registry.get(composerSettingsAtom(ref))).toEqual(settings);
  expect(composer.readComposerDraft(key).text).toBe("Look at this");
  expect(readDraftAttachments(key)).toEqual([attachment]);

  chats.discardNewChatDraft(task.draft);
  expect(registry.get(chats.newChatDraftAtom)?.threadId).not.toBe(draft.threadId);
  expect(composer.readComposerDraft(key).text).toBe("");
  expect(readDraftAttachments(key)).toEqual([]);
  await Promise.all([...listeners].map((listener) => listener("inactive")));
  expect(JSON.parse(files.get("new-chat-drafts.json")!)).toEqual([]);
});
