import type { DraftLinkedIssue } from "@t3tools/client-runtime/issue-agent-tasks";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentAuthorizationError,
  EnvironmentId,
  IssueTrackerKind,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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
    const writes: Array<string> = [];
    const linkIssueCommand = Symbol("linkIssue");
    const startTurnCommand = Symbol("startTurn");
    const runAtomCommand = vi.fn();
    const linkedThreadsAtom = Atom.make(null).pipe(Atom.keepAlive);

    vi.doMock("@t3tools/client-runtime/state/runtime", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@t3tools/client-runtime/state/runtime")>()),
      runAtomCommand,
    }));
    vi.doMock("../platform/native.ts", () => ({
      t3Platform: () => ({
        readCacheFile: async () => undefined,
        writeCacheFile: async (_file: string, contents: string) => {
          writes.push(contents);
        },
        randomBytes: (length: number) => new Uint8Array(length),
      }),
    }));
    vi.doMock("./composerAttachments.ts", () => ({
      discardAttachmentFiles: () => {},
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
    }));
    vi.doMock("./vcs.ts", () => ({ gitEnvironment: {} }));
    vi.doMock("../i18n/messages.ts", () => ({ m: String }));

    const outbox = await import("./threadOutbox.ts");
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
      runAtomCommand,
      linkIssueCommand,
      startTurnCommand,
      outbox,
      chat,
    };
  }

  it("keeps pending issue links intact when enqueue synchronously finishes an already-created thread", async () => {
    const { registry, writes, runAtomCommand, linkIssueCommand, outbox, chat } =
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
    expect(outcome).toEqual({ _tag: "Delivered" });
    expect(registry.get(outbox.threadOutboxAtom)).toEqual([]);
    const persistedWhileLinking = JSON.parse(writes.at(-1) ?? "{}") as {
      chats?: unknown[];
      pendingIssueLinks?: Array<{ commandId: string }>;
    };
    expect(persistedWhileLinking.chats).toEqual([]);
    expect(persistedWhileLinking.pendingIssueLinks?.map((link) => link.commandId)).toEqual([
      "command-1:link-issue",
    ]);

    finishLink.resolve({ _tag: "Success", value: {} });
    await vi.waitFor(() => {
      const latest = JSON.parse(writes.at(-1) ?? "{}") as {
        chats?: unknown[];
        pendingIssueLinks?: unknown[];
      };
      expect(latest.chats).toEqual([]);
      expect(latest.pendingIssueLinks).toBeUndefined();
    });
    expect(runAtomCommand).toHaveBeenCalledTimes(1);
    registry.dispose();
  });

  it("retains a pending issue link across authorization loss and links once permission returns", async () => {
    const {
      registry,
      operateAtom,
      writes,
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
    let linkAttempts = 0;
    runAtomCommand.mockImplementation(async (_reg, command) => {
      if (command === startTurnCommand) return { _tag: "Success", value: {} };
      if (command === linkIssueCommand) {
        linkAttempts += 1;
        if (linkAttempts === 1) {
          registry.set(operateAtom, false);
          return { _tag: "Failure", cause: Cause.fail(authError) };
        }
        return { _tag: "Success", value: {} };
      }
      throw new Error("Unexpected command");
    });

    const outcome = await outbox.enqueueNewChat(chat);
    expect(outcome).toEqual({ _tag: "Delivered" });
    await vi.waitFor(() => expect(linkAttempts).toBe(1));

    const persistedWhileRevoked = JSON.parse(writes.at(-1) ?? "{}") as {
      chats?: unknown[];
      pendingIssueLinks?: Array<{ commandId: string }>;
    };
    expect(persistedWhileRevoked.chats).toEqual([]);
    expect(persistedWhileRevoked.pendingIssueLinks?.map((link) => link.commandId)).toEqual([
      "command-1:link-issue",
    ]);

    registry.set(operateAtom, true);
    await vi.waitFor(() => expect(linkAttempts).toBe(2));
    await vi.waitFor(() => {
      const latest = JSON.parse(writes.at(-1) ?? "{}") as {
        pendingIssueLinks?: unknown[];
      };
      expect(latest.pendingIssueLinks).toBeUndefined();
    });
    registry.dispose();
  });
});
