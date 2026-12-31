import { pullRequestComposerContext } from "@t3tools/client-runtime/pull-request-agent-tasks";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  formatComposerContextReference,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const { enqueueNewChat, moveDraftAttachments, restoreDraftAttachments, saved, configByEnv } =
  vi.hoisted(() => ({
    saved: {
      config: null as object | null,
      preferences: { useLastProjectForNewThreads: false, lastThreadProject: null } as object,
    },
    enqueueNewChat: vi.fn<typeof import("./threadOutbox.ts").enqueueNewChat>(async () => ({
      queued: true,
    })),
    moveDraftAttachments: vi.fn(),
    restoreDraftAttachments: vi.fn(),
    configByEnv: new Map<string, Partial<ServerConfig>>(),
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
  draftAttachmentsAtom: (key: string) => Atom.map(attachmentsAtom, (drafts) => drafts[key] ?? []),
  draftImportsPending: () => false,
  readDraftAttachments: (key: string) => appAtomRegistry.get(attachmentsAtom)[key] ?? [],
  restoreDraftAttachments: (
    key: string,
    environmentId: EnvironmentId,
    attachments: ReadonlyArray<typeof photo>,
  ) => {
    restoreDraftAttachments(key, environmentId, attachments);
    appAtomRegistry.update(attachmentsAtom, (current) => ({ ...current, [key]: attachments }));
  },
  moveDraftAttachments,
}));
vi.mock("../features/notifications/pushRegistration.ts", () => ({
  armLiveActivityForLocalWork: () => {},
}));
vi.mock("../features/voice/voiceSession.ts", () => ({
  globalVoiceSession: { cancel: vi.fn() },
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
  serverEnvironment: {
    configValueAtom: (id: string) =>
      Atom.make(() => configByEnv.get(id) ?? (id === "env" ? saved.config : null)),
  },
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
  composerSettingsAtom: ({
    environmentId,
    threadId,
  }: {
    readonly environmentId: string;
    readonly threadId: string;
  }) => {
    if (threadId === "unpicked") return Atom.make({});
    if (threadId === "picked") return Atom.make({ modelSelection: lastUsed });
    if (threadId !== "unsent" && threadId !== "photo-only") {
      return Atom.make({ modelSelection: { instanceId: "codex", model: "gpt-5" } });
    }
    const key = `${environmentId}:${threadId}`;
    let atom = settingsByKey.get(key);
    if (!atom) {
      atom = key === "env:unsent" ? unsentSettings : Atom.make<object>({}).pipe(Atom.keepAlive);
      settingsByKey.set(key, atom);
    }
    return atom;
  },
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
  newChatMovesTriage,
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
import { addPullRequestContext, readPendingReviewComments } from "./reviewComments.ts";
import { composerSettingsAtom } from "./threads.ts";

const provider = (instanceId: string, model: string) => ({
  instanceId,
  driver: instanceId,
  enabled: true,
  installed: true,
  auth: { status: "authenticated" },
  models: [{ slug: model, name: model, isCustom: false, isDefault: true, capabilities: null }],
});
const defaultConfig = {
  settings: DEFAULT_SERVER_SETTINGS,
  providers: [provider("codex", "gpt-5")],
};
const lastUsed = {
  instanceId: "claudeAgent",
  model: "fable",
  options: [{ id: "effort", value: "max" }],
};
const unsentSettings = Atom.make<object>({}).pipe(Atom.keepAlive);
const attachmentsAtom = Atom.make<Readonly<Record<string, ReadonlyArray<typeof photo>>>>({}).pipe(
  Atom.keepAlive,
);
const settingsByKey = new Map<string, ReturnType<typeof Atom.make<object>>>();
const queued = Atom.make<object | null>({}).pipe(Atom.keepAlive);
const projectHasThreads = Atom.make(false).pipe(Atom.keepAlive);
const outboxReady = Promise.withResolvers<boolean>();

const pullRequestReference = "https://github.com/acme/repo/pull/123";

beforeEach(() => {
  enqueueNewChat.mockClear();
  configByEnv.clear();
  saved.config = defaultConfig;
  beginNewChatFromPullRequest({
    environmentId: EnvironmentId.make("env"),
    projectId: ProjectId.make("project"),
    pullRequestReference,
  });
});

const settingsOn = (environment: string) =>
  composerSettingsAtom({
    environmentId: EnvironmentId.make(environment),
    threadId: ThreadId.make("unsent"),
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

it("reopens only the unsent draft and moves its content when switching environments", async () => {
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

  const mention = threadContextRecord(
    { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("ref") },
    "Build",
  );
  drafts.addComposerDraftRecord("env:unsent", mention);
  drafts.setComposerDraftText(
    "env:unsent",
    `Check the build ${formatComposerContextReference(mention)}`,
  );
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
    "pr-unsent",
  );
  addPullRequestContext(
    { environmentId: EnvironmentId.make("env"), threadId: ThreadId.make("unsent") },
    chip,
  );

  appAtomRegistry.set(newChatDraftAtom, saved);
  const other = EnvironmentId.make("other");
  const codexId = ProviderInstanceId.make("codex");
  configByEnv.set("other", {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        ...DEFAULT_SERVER_SETTINGS.providerInstances,
        [codexId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
    },
    providers: [
      {
        instanceId: codexId,
        driver: "codex",
        enabled: true,
        installed: true,
        status: "ready",
        auth: { status: "authenticated" },
        supportedRuntimeModes: ["approval-required", "auto"],
        models: [
          { slug: "gpt-5", name: "GPT-5", isDefault: true, isCustom: false, capabilities: null },
        ],
      } as unknown as ServerConfig["providers"][number],
    ],
  });
  updateNewChat({ environmentId: other, projectId: null });
  expect(drafts.readComposerDraft("env:unsent")).toEqual({ text: "", records: [] });
  expect(drafts.readComposerDraft("other:unsent")).toMatchObject({
    text: `Check the build ${formatComposerContextReference(mention)}`,
    records: [mention],
    newChat: { environmentId: other, projectId: null },
  });
  // Even before a destination project is picked, the moved draft stays reachable in Unsent.
  expect(pending()).toMatchObject([
    {
      draftKey: "other:unsent",
      environmentId: other,
      projectId: null,
    },
  ]);
  expect(
    readPendingReviewComments({
      environmentId: EnvironmentId.make("env"),
      threadId: ThreadId.make("unsent"),
    }),
  ).toEqual([]);
  expect(
    readPendingReviewComments({ environmentId: other, threadId: ThreadId.make("unsent") }),
  ).toMatchObject([{ record: chip }]);
  // The other machine has no Claude and no full access: it sends what it can run and keeps the picks.
  const picks = {
    modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "haiku" },
    runtimeMode: "full-access",
  } as const;
  expect(appAtomRegistry.get(settingsOn("other"))).toMatchObject({
    modelSelection: picks.modelSelection,
  });
  appAtomRegistry.set(settingsOn("other"), picks);
  // A machine with no config cannot put the source machine's picks in its outbox.
  updateNewChat({
    environmentId: EnvironmentId.make("third"),
    projectId: ProjectId.make("project"),
  });
  expect((await send({ threadId: "unsent" })).failure).not.toBeNull();
  expect(enqueueNewChat).not.toHaveBeenCalled();
  expect(appAtomRegistry.get(settingsOn("third"))).toEqual(picks);
  updateNewChat({ environmentId: other, projectId: ProjectId.make("project") });
  enqueueNewChat.mockResolvedValueOnce(null);
  await send({ threadId: ThreadId.make("unsent") });
  expect(appAtomRegistry.get(settingsOn("other"))).toEqual(picks);

  // Once sent, the live thread's follow-ups use what it runs on, plus any pick made meanwhile.
  const sent = { modelSelection: { instanceId: "codex", model: "gpt-5" } };
  enqueueNewChat.mockImplementationOnce(async () => {
    appAtomRegistry.update(settingsOn("other"), (current) => ({
      ...current,
      runtimeMode: "auto" as const,
    }));
    return { queued: false };
  });
  await send({ threadId: ThreadId.make("unsent") });
  expect(enqueueNewChat).toHaveBeenLastCalledWith(
    expect.objectContaining({ ...sent, runtimeMode: "approval-required" }),
  );
  expect(appAtomRegistry.get(settingsOn("other"))).toEqual({ ...sent, runtimeMode: "auto" });

  selectNewChatProject(other, ProjectId.make("next"));
  expect(pending()).toMatchObject([
    {
      draftKey: "other:unsent",
      environmentId: other,
      projectId: ProjectId.make("next"),
    },
  ]);

  drafts.forgetNewChatTarget("other:unsent");
  expect(pending()).toEqual([]);
});

it("prefers content typed on the shown environment over a disabled saved environment", () => {
  const disabled = EnvironmentId.make("disabled");
  const shown = EnvironmentId.make("shown");
  const target = EnvironmentId.make("target");
  const threadId = ThreadId.make("fallback-thread");
  const draft = {
    threadId,
    environmentId: disabled,
    projectId: ProjectId.make("old-project"),
    workspaceMode: null,
    baseBranch: null,
    startFromOrigin: null,
    repositories: null,
  };
  appAtomRegistry.set(newChatDraftAtom, draft);
  drafts.setComposerDraftText(`${disabled}:${threadId}`, "Old text on disabled");
  drafts.setNewChatTarget(draft, { attachments: [] });
  drafts.setComposerDraftText(`${shown}:${threadId}`, "Typed on shown");

  // Non-environment edits (like toggling worktree) never move typed text onto the disabled host.
  updateNewChat({ workspaceMode: "worktree" });
  expect(drafts.readComposerDraft(`${shown}:${threadId}`).text).toBe("Typed on shown");
  expect(drafts.readComposerDraft(`${disabled}:${threadId}`).text).toBe("Old text on disabled");

  // Picking a project on `shown` keeps what was typed there and leaves `disabled` untouched.
  updateNewChat(
    { environmentId: shown, projectId: ProjectId.make("shown-project") },
    { fromEnvironmentId: shown },
  );
  expect(drafts.readComposerDraft(`${shown}:${threadId}`).text).toBe("Typed on shown");
  expect(drafts.readComposerDraft(`${disabled}:${threadId}`).text).toBe("Old text on disabled");

  // Switching from `shown` (when `draft.environmentId` was disabled) moves what was typed on `shown`.
  appAtomRegistry.set(newChatDraftAtom, draft);
  updateNewChat(
    { environmentId: target, projectId: ProjectId.make("target-project") },
    { fromEnvironmentId: shown },
  );
  expect(drafts.readComposerDraft(`${shown}:${threadId}`).text).toBe("");
  expect(drafts.readComposerDraft(`${target}:${threadId}`).text).toBe("Typed on shown");
  expect(drafts.readComposerDraft(`${disabled}:${threadId}`).text).toBe("Old text on disabled");

  drafts.setComposerDraftText(`${target}:${threadId}`, "[triage-playbook.md](/target/playbook)");
  const active = appAtomRegistry.get(newChatDraftAtom)!;
  expect(newChatMovesTriage(active, target, disabled)).toBe(false);
  expect(newChatMovesTriage(active, target, shown)).toBe(true);

  // A saved key is a file on its own machine, so a draft that names one stays there.
  const withKey = pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`);
  drafts.setComposerDraftText(`${target}:${threadId}`, withKey);
  updateNewChat({ environmentId: EnvironmentId.make("elsewhere"), projectId: null });
  expect(drafts.readComposerDraft(`${target}:${threadId}`)).toMatchObject({
    text: withKey,
    newChat: { environmentId: target },
  });
  expect(drafts.readComposerDraft(`elsewhere:${threadId}`).text).toBe("");

  drafts.forgetNewChatTarget(`${disabled}:${threadId}`);
  drafts.forgetNewChatTarget(`${target}:${threadId}`);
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

it("drops the pull request when the project cannot take a worktree", async () => {
  await send({ isGitRepo: false });
  expect(enqueueNewChat.mock.calls[0]?.[0]).toMatchObject({ workspaceMode: "local" });
  expect(enqueueNewChat.mock.calls[0]?.[0].pullRequestReference).toBeUndefined();
});

it("starts a new project's first thread in its folder and later ones in a worktree", async () => {
  saved.config = {
    settings: { ...DEFAULT_SERVER_SETTINGS, defaultThreadEnvMode: "worktree" },
    providers: defaultConfig.providers,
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

  const source = { ...sent, environmentId: EnvironmentId.make("env") };
  appAtomRegistry.set(newChatDraftAtom, source);
  drafts.setNewChatTarget(source, { attachments: [] });
  const save = Promise.withResolvers<null>();
  enqueueNewChat.mockReturnValueOnce(save.promise);
  const pending = sendNewChat(source.threadId, () => send());
  updateNewChat({ environmentId: EnvironmentId.make("other") });
  save.resolve(null);
  expect((await pending).failure).not.toBeNull();
  drafts.restoreComposerDraft("env:thread", "hello", []);
  expect(appAtomRegistry.get(pendingTasksAtom("other:thread"))).toContainEqual(
    expect.objectContaining({ draftKey: "env:thread", title: "hello" }),
  );

  const failing = sendNewChat(sent.threadId, () => Promise.reject(new Error("disk full")));
  await newChatSent(sent.threadId);
  await expect(failing).rejects.toThrow("disk full");
});

it("starts a new chat on the model and options the last one was sent with", async () => {
  saved.config = {
    settings: DEFAULT_SERVER_SETTINGS,
    providers: [provider("codex", "gpt-5"), provider("claudeAgent", "fable")],
  };
  await send({ threadId: "picked" });
  await send({ threadId: "unpicked" });
  expect(enqueueNewChat.mock.calls[0]?.[0].modelSelection).toEqual(lastUsed);
  expect(enqueueNewChat.mock.calls[1]?.[0].modelSelection).toEqual(lastUsed);
});
