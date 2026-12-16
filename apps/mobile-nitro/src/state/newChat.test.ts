import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

// A draft saved by an earlier launch, read once when the first draft opens.
const { attachmentsByKey, modelSelection, photo, savedFile, settingsByKey } = vi.hoisted(() => {
  const photo = {
    id: "photo",
    kind: "image",
    path: "/cache/photo.jpg",
    name: "photo.jpg",
    mimeType: "image/jpeg",
    sizeBytes: 10,
    width: 1,
    height: 1,
    thumbnailPath: "",
  };
  const modelSelection = { instanceId: "claude", model: "haiku" };
  const savedFile = {
    written: undefined as string | undefined,
    contents: JSON.stringify({
      version: 1,
      drafts: [
        {
          threadId: "saved",
          environmentId: "env",
          projectId: "project",
          workspaceMode: null,
          baseBranch: null,
          startFromOrigin: null,
          repositories: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          attachments: [photo],
          modelSelection,
          runtimeMode: "approval-required",
        },
      ],
    }),
  };

  return {
    attachmentsByKey: new Map<string, ReadonlyArray<unknown>>(),
    modelSelection,
    photo,
    savedFile,
    settingsByKey: new Map<string, unknown>(),
  };
});
const { enqueueNewChat } = vi.hoisted(() => ({
  enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
    queued: true,
  })),
}));

let uuids = 0;
vi.mock("../platform/native.ts", () => ({
  randomUUID: () => `uuid-${++uuids}`,
  t3Platform: () => ({
    readCacheFile: async () => savedFile.contents,
    writeCacheFile: async (_name: string, contents: string) => {
      savedFile.written = contents;
    },
  }),
}));
vi.mock("../platform/deviceSignals.ts", () => ({ onAppStateChange: () => () => {} }));
vi.mock("./composerAttachments.ts", async () => {
  const Schema = await import("effect/Schema");
  return {
    SavedDraftAttachment: Schema.Unknown,
    readDraftAttachments: (key: string) => attachmentsByKey.get(key) ?? [],
    restoreDraftAttachments: (key: string, _environmentId: string, attachments: unknown[]) =>
      attachmentsByKey.set(key, attachments),
  };
});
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
  composerSettingsAtom: (ref: { environmentId: string; threadId: string }) => {
    const key = `${ref.environmentId}:${ref.threadId}`;
    if (!settingsByKey.has(key)) {
      settingsByKey.set(
        key,
        ref.threadId === "saved"
          ? Atom.make({}).pipe(Atom.keepAlive)
          : Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } }),
      );
    }
    return settingsByKey.get(key);
  },
  environmentProjects: {
    projectAtom: () =>
      Atom.make({ id: "project", title: "Project", workspaceRoot: "/repo", scripts: [] }),
  },
}));

import {
  beginNewChat,
  beginNewChatFromPullRequest,
  loadSavedNewChatDrafts,
  newChatDraftAtom,
  reopenNewChatDraft,
  resetNewChat,
  startNewChat,
  updateNewChat,
} from "./newChat.ts";
import { appAtomRegistry } from "./registry.ts";
import { composerSettingsAtom } from "./threads.ts";
import { addPullRequestContext } from "./reviewComments.ts";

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

it("keeps an unsent draft reachable after another new chat opens, until it is sent", () => {
  const unsent = appAtomRegistry.get(newChatDraftAtom)!;
  beginNewChat();
  expect(appAtomRegistry.get(newChatDraftAtom)?.threadId).not.toBe(unsent.threadId);

  expect(reopenNewChatDraft(unsent.threadId)).toBe(true);
  expect(appAtomRegistry.get(newChatDraftAtom)).toEqual(unsent);

  resetNewChat(unsent);
  expect(reopenNewChatDraft(unsent.threadId)).toBe(false);
});

it("restores a saved draft's attachments, model and runtime mode on launch", async () => {
  await loadSavedNewChatDrafts();

  expect(reopenNewChatDraft(ThreadId.make("saved"))).toBe(true);
  expect(attachmentsByKey.get("env:saved")).toEqual([photo]);
  const ref = { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("saved") };
  expect(appAtomRegistry.get(composerSettingsAtom(ref))).toEqual({
    modelSelection,
    runtimeMode: "approval-required",
  });
});

it("saves a closed draft's attachments, model and runtime mode with it", async () => {
  await loadSavedNewChatDrafts();
  beginNewChat();
  // Each write waits on the already-read files, so a few microtasks drain it.
  for (let tick = 0; tick < 10; tick++) await Promise.resolve();

  const saved = JSON.parse(savedFile.written ?? "{}").drafts.find(
    (draft: { threadId: string }) => draft.threadId === "saved",
  );
  expect(saved).toMatchObject({
    attachments: [photo],
    modelSelection,
    runtimeMode: "approval-required",
  });
});
