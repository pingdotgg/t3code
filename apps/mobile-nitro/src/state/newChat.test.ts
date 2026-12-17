import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const readCacheFile = vi.fn(async (_file: string): Promise<string | undefined> => undefined);
const writeCacheFile = vi.fn(async (_file: string, _contents: string) => {});
const connected = Atom.make(false).pipe(Atom.keepAlive);
let nextId = 0;

vi.mock("../platform/native.ts", () => ({
  randomUUID: () => String(++nextId),
  t3Platform: () => ({ readCacheFile, writeCacheFile }),
}));
vi.mock("../features/modelPicker/modelOptions.ts", () => ({}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../i18n/messages.ts", () => ({ m: String }));
vi.mock("./preferences.ts", () => ({
  readPreferences: () => ({ useLastProjectForNewThreads: false, lastThreadProject: null }),
  savePreferences: async () => {},
}));
vi.mock("./server.ts", () => ({
  serverEnvironment: { configValueAtom: () => Atom.make(null) },
  environmentSession: { sessionStateAtom: () => Atom.make(null) },
  sessionHasScope: () => true,
}));
vi.mock("./environments.ts", () => ({ environmentShell: { statusAtom: () => Atom.make("live") } }));
vi.mock("./threadList.ts", () => ({
  workspaceConnections: {
    environmentsAtom: Atom.make((get) =>
      get(connected) ? [{ environmentId: "env", connectionState: "connected" }] : [],
    ),
  },
}));
vi.mock("./vcs.ts", () => ({}));
vi.mock("../ui/uikit.ts", () => ({}));
vi.mock("./composerAttachments.ts", () => ({
  discardAttachmentFiles: vi.fn(),
  uploadAttachmentsForSend: vi.fn(),
}));
vi.mock("./threads.ts", () => ({
  environmentThreadShells: { threadShellsAtom: Atom.make([]) },
  undeliveredThreadKeysAtom: Atom.make(new Set()).pipe(Atom.keepAlive),
  composerSettingsAtom: () =>
    Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import { uploadAttachmentsForSend } from "./composerAttachments.ts";
import {
  beginNewChatFromPullRequest,
  newChatDraftAtom,
  newChatSent,
  resetNewChat,
  sendNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { addPullRequestContext } from "./reviewComments.ts";
import { readEnvironmentReady, removeQueuedChat, threadOutboxAtom } from "./threadOutbox.ts";
import { undeliveredThreadKeysAtom } from "./threads.ts";

const environmentId = EnvironmentId.make("env");
const pullRequestReference = "https://github.com/acme/repo/pull/123";

const openDraft = () =>
  beginNewChatFromPullRequest({
    environmentId,
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });

beforeEach(() => {
  vi.clearAllMocks();
  appAtomRegistry.set(connected, false);
  appAtomRegistry.set(threadOutboxAtom, []);
  appAtomRegistry.set(undeliveredThreadKeysAtom, new Set());
  openDraft();
});

const send = (overrides: { readonly isGitRepo?: boolean; readonly text?: string } = {}) => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
  return startNewChat({
    draft,
    text: overrides.text ?? "hello",
    attachments: [],
    currentBranch: "main",
    isGitRepo: overrides.isGitRepo ?? true,
    tracksGitRepositories: false,
  });
};

it("keeps the pull request chip for retry when the outbox could not be read", async () => {
  const draft = appAtomRegistry.get(newChatDraftAtom);
  if (draft === null) throw new Error("no draft");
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
  addPullRequestContext({ environmentId, threadId: draft.threadId }, chip);
  readCacheFile.mockRejectedValueOnce(new Error("read failed"));

  expect((await send()).failure).toEqual(expect.any(String));
  expect(appAtomRegistry.get(threadOutboxAtom)).toHaveLength(0);
  expect(await send()).toEqual({ failure: null, queued: true });
  expect(appAtomRegistry.get(threadOutboxAtom)[0]?.context?.records).toEqual([chip]);
});

it("starts a pull request chat switched to the current checkout without the pull request", async () => {
  updateNewChat({ workspaceMode: "local" });
  await send();
  expect(appAtomRegistry.get(threadOutboxAtom)[0]).toMatchObject({ workspaceMode: "local" });
  expect(appAtomRegistry.get(threadOutboxAtom)[0]?.pullRequestReference).toBeUndefined();
});

it("keeps the pull request when the draft switches back to a new worktree", async () => {
  updateNewChat({ workspaceMode: "local" });
  updateNewChat({ workspaceMode: "worktree" });
  await send();
  expect(appAtomRegistry.get(threadOutboxAtom)[0]).toMatchObject({
    workspaceMode: "worktree",
    pullRequestReference,
  });
});

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(appAtomRegistry.get(threadOutboxAtom)[0]).toMatchObject({ workspaceMode: "local" });
  expect(appAtomRegistry.get(threadOutboxAtom)[0]?.pullRequestReference).toBeUndefined();
});

function pauseNextSave() {
  const writing = Promise.withResolvers<void>();
  const save = Promise.withResolvers<void>();
  writeCacheFile.mockImplementationOnce(() => {
    writing.resolve();
    return save.promise;
  });
  return { started: writing.promise, resolve: save.resolve, reject: save.reject };
}

it("never delivers a failed save on reconnect or includes it in the next save", async () => {
  const save = pauseNextSave();
  const first = send({ text: "first" });
  await save.started;
  appAtomRegistry.set(connected, true);
  expect(readEnvironmentReady(environmentId)).toBe(true);
  expect(appAtomRegistry.get(threadOutboxAtom)).toHaveLength(0);
  expect(appAtomRegistry.get(undeliveredThreadKeysAtom).size).toBe(0);
  expect(uploadAttachmentsForSend).not.toHaveBeenCalled();
  writeCacheFile.mockImplementationOnce(async () => {
    expect(readEnvironmentReady(environmentId)).toBe(true);
    appAtomRegistry.set(connected, false);
  });
  const nextDraft = openDraft();
  const second = send({ text: "second" });
  save.reject(new Error("disk full"));
  expect(await first).toEqual({ failure: "disk full" });
  expect(await second).toEqual({ failure: null, queued: true });
  expect(uploadAttachmentsForSend).not.toHaveBeenCalled();
  expect(appAtomRegistry.get(newChatDraftAtom)).toBe(nextDraft);
  const chats = appAtomRegistry.get(threadOutboxAtom);
  expect(chats.map((chat) => chat.text)).toEqual(["second"]);
  expect(writeCacheFile).toHaveBeenCalledTimes(2);
  expect(JSON.parse(writeCacheFile.mock.calls[1]![1])).toEqual({ chats });
});

it("does not bring back a deleted chat when a later chat finishes saving", async () => {
  await send({ text: "first" });
  const [first] = appAtomRegistry.get(threadOutboxAtom);
  openDraft();
  const save = pauseNextSave();
  const second = send({ text: "second" });
  await save.started;
  const removed = removeQueuedChat(first!.messageId);
  save.resolve();
  await second;
  expect(await removed).toBe(true);
  const chats = appAtomRegistry.get(threadOutboxAtom);
  expect(chats.map((chat) => chat.text)).toEqual(["second"]);
  expect(JSON.parse(writeCacheFile.mock.calls.at(-1)![1])).toEqual({ chats });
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
