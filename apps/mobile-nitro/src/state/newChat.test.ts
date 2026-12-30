import type { DraftLinkedIssue } from "@t3tools/client-runtime/issue-agent-tasks";
import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import {
  AuthOrchestrationOperateScope,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { IssueTrackerKind } from "@t3tools/contracts/issue";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
vi.mock("./threadOutbox.ts", () => ({
  enqueueNewChat,
  pendingTasksAtom: Atom.make([]),
  startThreadOutbox: vi.fn(async () => true).mockImplementationOnce(() => outboxReady.promise),
  threadPendingMessageAtom: (key: string) => (key === "env:queued" ? queued : Atom.make(null)),
}));
vi.mock("./threads.ts", () => ({
  projectHasThreadsAtom: () => () => projectHasThreads,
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
  beginNewChatFromIssue,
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
    linkedIssue,
  };
  appAtomRegistry.set(newChatDraftAtom, chat);
  drafts.setComposerDraftText("env:unpicked", "Fix the login");
  drafts.setNewChatTarget(chat, { runtimeMode: "approval-required", attachments: [photo] });

  await moveUnsentNewChats(from, to);

  const moved = {
    ...chat,
    ...to,
    baseBranch: null,
    linkedIssue: { ...linkedIssue, projectId: to.projectId },
  };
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

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("starts a new project's first thread in its folder and later ones in a worktree", async () => {
  saved.config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    newProjectsRoot: "/projects",
  };
  updateNewChat({ workspaceMode: null });
  await send();
  appAtomRegistry.set(projectHasThreads, true);
  await send();
  expect(enqueueNewChat.mock.calls.map(([chat]) => chat.workspaceMode)).toEqual([
    "local",
    "worktree",
  ]);
  saved.config = null;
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

it("keeps a linked issue across workspace mode changes and drops it on project change", async () => {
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

describe("threadOutbox pending issue links", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
  });

  async function loadOutboxHarness(
    input: {
      readonly initialShells?: ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly id: ThreadId;
        readonly issues?: ReadonlyArray<DraftLinkedIssue>;
      }>;
    } = {},
  ) {
    vi.resetModules();
    vi.doUnmock("./threadOutbox.ts");
    const registry = AtomRegistry.make();
    const operateAtom = Atom.make(true).pipe(Atom.keepAlive);
    const shellsAtom = Atom.make<
      ReadonlyArray<{
        readonly environmentId: EnvironmentId;
        readonly id: ThreadId;
        readonly issues?: ReadonlyArray<DraftLinkedIssue>;
      }>
    >(input.initialShells ?? []).pipe(Atom.keepAlive);
    const environmentsAtom = Atom.make([
      { environmentId: EnvironmentId.make("env"), connectionState: "connected" },
    ]).pipe(Atom.keepAlive);
    type PersistedOutbox = {
      readonly chats?: ReadonlyArray<unknown>;
      readonly pendingIssueLinks?: ReadonlyArray<{ readonly commandId: string }>;
    };
    const writes: Array<string> = [];
    const writeWaiters = new Set<() => void>();
    const nextWriteMatching = (
      predicate: (payload: PersistedOutbox) => boolean,
    ): Promise<PersistedOutbox> => {
      const readMatch = (): PersistedOutbox | undefined => {
        const latest = writes.at(-1);
        if (latest === undefined) return undefined;
        const parsed = JSON.parse(latest) as PersistedOutbox;
        return predicate(parsed) ? parsed : undefined;
      };
      const existing = readMatch();
      if (existing !== undefined) return Promise.resolve(existing);
      return new Promise((resolve) => {
        const notify = () => {
          const matched = readMatch();
          if (matched !== undefined) {
            writeWaiters.delete(notify);
            resolve(matched);
          }
        };
        writeWaiters.add(notify);
      });
    };
    const linkIssueCommand = Symbol("linkIssue");
    const startTurnCommand = Symbol("startTurn");
    const runAtomCommand = vi.fn();
    const linkedThreadsAtom = Atom.make(null).pipe(Atom.keepAlive);

    vi.doMock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
      runAtomCommand,
      provideAtomRuntime: () => (effect: unknown) => effect,
    }));
    vi.doMock("../connection/runtime.ts", () => ({ connectionAtomRuntime: {} }));
    vi.doMock("../connection/storage.ts", () => ({
      OutboxPairings: Effect.succeed(Effect.succeed(new Map([["env", "pairing"]]))),
    }));
    vi.doMock("../platform/native.ts", () => ({
      t3Platform: () => ({
        readDocumentFile: async () => undefined,
        readCacheFile: async () => undefined,
        writeDocumentFile: async (_file: string, contents: string) => {
          writes.push(contents);
          for (const notify of writeWaiters) notify();
        },
        randomBytes: (length: number) => new Uint8Array(length),
      }),
    }));
    vi.doMock("./composerAttachments.ts", () => ({
      unsentAttachmentsAtom: Atom.make([]),
      uploadAttachmentsForSend: async () => ({ _tag: "Success", references: [] }),
    }));
    vi.doMock("./environments.ts", () => ({
      environmentShell: { statusAtom: () => Atom.make("live") },
    }));
    vi.doMock("./forge.ts", () => ({
      issues: { linkedThreads: () => linkedThreadsAtom },
    }));
    vi.doMock("./registry.ts", () => ({ appAtomRegistry: registry }));
    vi.doMock("./server.ts", () => ({
      environmentSession: { sessionStateAtom: () => operateAtom },
      sessionHasScope: (granted: boolean, scope: string) =>
        granted && scope === AuthOrchestrationOperateScope,
    }));
    vi.doMock("./threadList.ts", () => ({
      workspaceConnections: { environmentsAtom },
    }));
    vi.doMock("./threads.ts", () => ({
      environmentThreadShells: { threadShellsAtom: shellsAtom },
      threadEnvironment: { startTurn: startTurnCommand, linkIssue: linkIssueCommand },
      undeliveredThreadKeysAtom: Atom.make(new Set<string>()).pipe(Atom.keepAlive),
      releaseSavedModelPick: () => {},
    }));
    vi.doMock("../ui/uikit.ts", () => ({ alert: () => {} }));
    vi.doMock("./vcs.ts", () => ({ gitEnvironment: {} }));
    vi.doMock("../i18n/messages.ts", () => ({ m: String }));
    const removalHandlers: Array<(environmentId: EnvironmentId) => Promise<void>> = [];
    vi.doMock("../connection/environmentOwnedData.ts", () => ({
      clearWhenEnvironmentRemoved: (clear: (environmentId: EnvironmentId) => Promise<void>) => {
        removalHandlers.push(clear);
      },
    }));

    const outbox = await import("./threadOutbox.ts");
    const chat = {
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("thread-1"),
      messageId: MessageId.make("message-1"),
      commandId: CommandId.make("command-1"),
      text: "Work on issue",
      attachments: [],
      title: "Work on issue",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      projectId: ProjectId.make("project"),
      projectTitle: "Project",
      projectCwd: "/repo",
      workspaceMode: "local" as const,
      branch: "main",
      startFromOrigin: false,
      linkedIssue,
      createdAt: "2026-10-01T00:00:00.000Z",
    };
    return {
      registry,
      operateAtom,
      writes,
      nextWriteMatching,
      runAtomCommand,
      linkIssueCommand,
      startTurnCommand,
      outbox,
      chat,
      removalHandlers,
    };
  }

  it("keeps pending issue links intact when enqueue synchronously finishes an already-created thread", async () => {
    const { registry, nextWriteMatching, runAtomCommand, linkIssueCommand, outbox, chat } =
      await loadOutboxHarness({
        initialShells: [
          { environmentId: EnvironmentId.make("env"), id: ThreadId.make("thread-1") },
        ],
      });
    const finishLink = Promise.withResolvers<{
      readonly _tag: "Success";
      readonly value: object;
    }>();
    runAtomCommand.mockImplementation((_reg, command) => {
      if (command === linkIssueCommand) return finishLink.promise;
      throw new Error("Unexpected command");
    });

    const outcome = await outbox.enqueueNewChat(chat);
    expect(outcome).toEqual({ queued: false });
    const persistedWhileLinking = await nextWriteMatching(
      (payload) => payload.chats?.length === 0 && (payload.pendingIssueLinks?.length ?? 0) === 1,
    );
    expect(registry.get(outbox.threadOutboxAtom)).toEqual([]);
    expect(persistedWhileLinking.pendingIssueLinks?.map((link) => link.commandId)).toEqual([
      "command-1:link-issue",
    ]);

    const clearedWrite = nextWriteMatching(
      (payload) => payload.chats?.length === 0 && payload.pendingIssueLinks === undefined,
    );
    finishLink.resolve({ _tag: "Success", value: {} });
    const latest = await clearedWrite;
    expect(latest.chats).toEqual([]);
    expect(latest.pendingIssueLinks).toBeUndefined();
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
    registry.dispose();
  });

  it("retains a pending issue link across authorization loss and links once permission returns", async () => {
    const {
      registry,
      operateAtom,
      nextWriteMatching,
      runAtomCommand,
      startTurnCommand,
      linkIssueCommand,
      outbox,
      chat,
    } = await loadOutboxHarness();
    const authError = new EnvironmentAuthorizationError({
      message: "Operate scope required",
      requiredScope: AuthOrchestrationOperateScope,
    });
    const firstAttemptSettled = Promise.withResolvers<void>();
    const secondAttempt = Promise.withResolvers<void>();
    let linkAttempts = 0;
    runAtomCommand.mockImplementation((_reg, command) => {
      if (command === startTurnCommand) return Promise.resolve({ _tag: "Success", value: {} });
      if (command === linkIssueCommand) {
        linkAttempts += 1;
        if (linkAttempts === 1) {
          registry.set(operateAtom, false);
          const failure = Promise.resolve({ _tag: "Failure", cause: Cause.fail(authError) });
          void failure.then(() => queueMicrotask(() => firstAttemptSettled.resolve()));
          return failure;
        }
        secondAttempt.resolve();
        return Promise.resolve({ _tag: "Success", value: {} });
      }
      throw new Error("Unexpected command");
    });

    const outcome = await outbox.enqueueNewChat(chat);
    expect(outcome).toEqual({ queued: false });
    await firstAttemptSettled.promise;
    expect(linkAttempts).toBe(1);

    const persistedWhileRevoked = await nextWriteMatching(
      (payload) => payload.chats?.length === 0 && (payload.pendingIssueLinks?.length ?? 0) === 1,
    );
    expect(persistedWhileRevoked.chats).toEqual([]);
    expect(persistedWhileRevoked.pendingIssueLinks?.map((link) => link.commandId)).toEqual([
      "command-1:link-issue",
    ]);

    const clearedWrite = nextWriteMatching((payload) => payload.pendingIssueLinks === undefined);
    registry.set(operateAtom, true);
    await secondAttempt.promise;
    expect(linkAttempts).toBe(2);
    const latest = await clearedWrite;
    expect(latest.pendingIssueLinks).toBeUndefined();
    registry.dispose();
  });

  it("drops a backing-off issue link when its environment is removed, and never sends it again", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const {
      registry,
      nextWriteMatching,
      runAtomCommand,
      startTurnCommand,
      linkIssueCommand,
      outbox,
      chat,
      removalHandlers,
    } = await loadOutboxHarness();
    const firstAttemptSettled = Promise.withResolvers<void>();
    let linkAttempts = 0;
    runAtomCommand.mockImplementation((_reg, command) => {
      if (command === startTurnCommand) return Promise.resolve({ _tag: "Success", value: {} });
      if (command === linkIssueCommand) {
        linkAttempts += 1;
        // What linkThreadIssue fails with when the host never answers.
        const timedOut = {
          _tag: "EnvironmentRpcUnavailableError",
          environmentId: "env",
          message: "env did not answer in time",
        };
        const failure = Promise.resolve({ _tag: "Failure", cause: Cause.fail(timedOut) });
        void failure.then(() => queueMicrotask(() => firstAttemptSettled.resolve()));
        return failure;
      }
      throw new Error("Unexpected command");
    });

    await outbox.enqueueNewChat(chat);
    await firstAttemptSettled.promise;
    await nextWriteMatching((payload) => (payload.pendingIssueLinks?.length ?? 0) === 1);

    const clearedWrite = nextWriteMatching((payload) => payload.pendingIssueLinks === undefined);
    await Promise.all(removalHandlers.map((clear) => clear(EnvironmentId.make("env"))));
    expect((await clearedWrite).pendingIssueLinks).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(linkAttempts).toBe(1);
    registry.dispose();
  });
});
