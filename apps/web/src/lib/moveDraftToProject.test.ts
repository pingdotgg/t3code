import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { openPullRequestQuestion } from "../components/pullRequest/usePullRequestActions";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import type { NewThreadHandler } from "../hooks/useHandleNewThread";
import * as settings from "../hooks/useSettings";
import * as entities from "../state/entities";
import * as routing from "@t3tools/client-runtime/state/new-thread-project";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { startFollowingWorkspaceDefaults } from "./followWorkspaceDefaults";
import { moveDraftToProject, switchDraftProject } from "./moveDraftToProject";
import * as newThreadProject from "./newThreadProject";

const destinationWorkspace = vi.hoisted(() => ({
  read: null as Promise<{ envMode?: "local" | "worktree" }> | null,
}));
const voiceInput = vi.hoisted(() => ({ ownerKey: null as string | null }));
const pendingKeys = vi.hoisted(() => ({ ownerKey: null as string | null }));
vi.mock("../components/chat/pendingKeys", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../components/chat/pendingKeys")>()),
  hasPendingKeys: (ownerKey: string) => pendingKeys.ownerKey === ownerKey,
}));
vi.mock("../speech/voiceInputSession", () => ({
  hasActiveVoiceInput: (ownerKey: string) => voiceInput.ownerKey === ownerKey,
}));
vi.mock("./retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: () => destinationWorkspace.read ?? Promise.resolve({}),
}));

const environmentId = EnvironmentId.make("environment-local");
const draftId = DraftId.make("draft-1");

function makeProject(name: string): EnvironmentProject {
  return {
    id: ProjectId.make(name),
    environmentId,
    title: name,
    workspaceRoot: `/work/${name}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
    scripts: [],
  };
}

const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);
const repositoryIdentity = {
  canonicalKey: "repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://example.org/repo.git",
  },
};

beforeEach(() => {
  destinationWorkspace.read = null;
  voiceInput.ownerKey = null;
  pendingKeys.ownerKey = null;
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
  });
  useComposerDraftStore.getState().setProjectDraftThreadId(currentRef, draftId);
});

it.each([false, true])(
  "routes PR questions to the project default unless a machine was picked (%s)",
  async (picked) => {
    const preferred = scopeProjectRef(EnvironmentId.make("remote"), added.id);
    using _preferred = vi
      .spyOn(newThreadProject, "readNewThreadProjectRef")
      .mockReturnValue(preferred);
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Existing notes");
    const open = vi
      .fn<NewThreadHandler>()
      .mockResolvedValue({ draftId, threadId: ThreadId.make("question") });
    await openPullRequestQuestion(open, currentRef, picked, { prompt: "Explain the change" });
    expect(open).toHaveBeenCalledExactlyOnceWith(
      ...(picked ? [currentRef, { environmentSelection: "manual" }] : [preferred]),
    );
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Existing notes\n\nExplain the change");
    expect(readPendingWorkspaceDefault(draftId)).toBeNull();
  },
);

it("keeps the machine filter when an older registration identifies the repository", async () => {
  const older = {
    ...added,
    id: ProjectId.make("older"),
    updatedAt: "2026-02-01T00:00:00.000Z",
    repositoryIdentity,
  };
  const remote = { ...older, environmentId: EnvironmentId.make("remote") };
  using _projects = vi.spyOn(entities, "readProjects").mockReturnValue([older, added, remote]);
  using _project = vi.spyOn(entities, "readProject").mockReturnValue(added);
  using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
    ...settings.getClientSettings(),
    projectDefaultEnvironmentIds: { repo: remote.environmentId },
  });
  using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
  const open = vi.fn<NewThreadHandler>().mockResolvedValue(null);
  await newThreadProject.openScopedNewThread(open, addedRef, new Set([remote.environmentId]));
  expect(open).toHaveBeenCalledWith(addedRef, { environmentSelection: "filter" });
});

describe("moveDraftToProject", () => {
  it.each(["empty", "populated"] as const)(
    "keeps the manually selected machine when switching projects on a draft (%s)",
    async (content) => {
      const store = useComposerDraftStore.getState();
      const local = { ...added, repositoryIdentity };
      const remote = { ...local, environmentId: EnvironmentId.make("remote") };
      using _projects = vi
        .spyOn(entities, "readProjects")
        .mockReturnValue([current, local, remote]);
      using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
        ...settings.getClientSettings(),
        projectDefaultEnvironmentIds: { repo: remote.environmentId },
      });
      using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
      const open = vi.fn<NewThreadHandler>().mockResolvedValue(null);
      store.setDraftThreadContext(draftId, {
        environmentSelection: "manual",
        branch: "old",
        worktreePath: "/old",
      });
      if (content === "populated") store.setPrompt(draftId, "Keep this");
      await switchDraftProject(draftId, local, open);
      if (content === "empty") {
        expect(open).toHaveBeenCalledWith(addedRef, { environmentSelection: "manual" });
        expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
      } else {
        expect(store.getDraftSession(draftId)).toMatchObject({
          environmentId,
          projectId: local.id,
          environmentSelection: "manual",
          branch: null,
          worktreePath: null,
        });
        expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this");
      }
      expect(newThreadProject.readNewThreadProject(local)).toBe(remote);
    },
  );

  it.each([
    [environmentId, "manual"],
    [EnvironmentId.make("remote"), "auto"],
  ] as const)(
    "keeps a manual choice only on the same scratch machine (%s)",
    async (target, selection) => {
      const store = useComposerDraftStore.getState();
      store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
      store.setPrompt(draftId, "Keep this");
      const scratch = { ...added, environmentId: target, isScratch: true as const };
      await switchDraftProject(draftId, scratch, vi.fn<NewThreadHandler>(), true);
      expect(store.getDraftSession(draftId)).toMatchObject({
        projectId: scratch.id,
        environmentId: target,
        environmentSelection: selection,
      });
    },
  );

  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("moves a draft holding only pasted keys that are not saved yet", () => {
    const store = useComposerDraftStore.getState();
    pendingKeys.ownerKey = composerTargetKey(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
  });

  it("moves a draft holding only an image that is still preparing", () => {
    const store = useComposerDraftStore.getState();
    const destinationDraftId = DraftId.make("draft-2");
    store.setLogicalProjectDraftThreadId(
      deriveLogicalProjectKeyFromSettings(
        added,
        selectProjectGroupingSettings(settings.getClientSettings()),
      ),
      addedRef,
      destinationDraftId,
    );
    const file = new File(["image"], "screenshot.png", { type: "image/png" });
    const targetKeys = [composerTargetKey(draftId), composerTargetKey(destinationDraftId)];
    for (const [index, targetKey] of targetKeys.entries()) {
      addPreparingComposerImages(targetKey, [
        { id: `prep-${index}`, name: file.name, file, hidden: false },
      ]);
    }
    try {
      expect(moveDraftToProject(draftId, added)).toBe(true);
      expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
      expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
      // The destination's own draft is displaced, but its pending image keeps it alive.
      expect(store.getDraftSession(destinationDraftId)).not.toBeNull();
    } finally {
      for (const targetKey of targetKeys) cancelPreparingComposerImages(targetKey);
    }
  });

  it("keeps a saved key on its machine while allowing another local project", () => {
    const store = useComposerDraftStore.getState();
    const prompt = pastedSecretReference("API_KEY", `/state/secrets/files/${"a".repeat(32)}`);
    store.setPrompt(draftId, prompt);
    const remote = { ...added, environmentId: EnvironmentId.make("environment-remote") };

    expect(moveDraftToProject(draftId, remote)).toBe(false);
    expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getComposerDraft(draftId)?.prompt).toBe(prompt);
  });

  it("keeps the draft's multiple-model selections when the project is on another machine", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { environmentSelection: "manual" });
    const threadId = store.getDraftSession(draftId)!.threadId;
    const remote = { ...added, environmentId: EnvironmentId.make("environment-remote") };
    const client = settings.getClientSettings();
    const key = deriveLogicalProjectKeyFromSettings(remote, selectProjectGroupingSettings(client));
    using _settings = vi.spyOn(settings, "getClientSettings").mockReturnValue({
      ...client,
      projectDefaultEnvironmentIds: { [key]: remote.environmentId },
    });
    using _ready = vi.spyOn(routing, "projectHasReadyProvider").mockReturnValue(true);
    const selectionsOn = (id: EnvironmentId) =>
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, threadId)));
    const selections = ["model-a", "model-b"].map((model) =>
      createModelSelection(ProviderInstanceId.make("codex"), model),
    );
    appAtomRegistry.set(selectionsOn(remote.environmentId), null);
    appAtomRegistry.set(selectionsOn(environmentId), selections);

    moveDraftToProject(draftId, remote);

    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId: remote.environmentId,
      environmentSelection: "project-default",
      loadBalancedEnvironmentId: null,
    });
    expect(appAtomRegistry.get(selectionsOn(remote.environmentId))).toEqual(selections);
    expect(moveDraftToProject(draftId, current, true)).toBe(true);
    expect(store.getDraftSession(draftId)).toMatchObject({
      environmentId,
      environmentSelection: "manual",
    });
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("applies the destination's workspace default, which a send waits for", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { envMode: "local" });
    const read = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
    destinationWorkspace.read = read.promise;

    moveDraftToProject(draftId, added);
    const sendWaits = readPendingWorkspaceDefault(draftId);
    expect(sendWaits).not.toBeNull();

    read.resolve({ envMode: "worktree" });
    await sendWaits;
    expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
  });
});

it("moves only drafts without their own workspace onto a changed default", async () => {
  const subscribe = vi.spyOn(appAtomRegistry, "subscribe");
  const stopFollowing = startFollowingWorkspaceDefaults();
  const publish = subscribe.mock.lastCall![1] as (environments: unknown) => void;
  subscribe.mockRestore();
  stopFollowing();
  const store = useComposerDraftStore.getState();
  const open = (
    name: string,
    projectRef = scopeProjectRef(environmentId, ProjectId.make(name)),
  ) => {
    const id = DraftId.make(name);
    store.setLogicalProjectDraftThreadId(name, projectRef, id, { envMode: "local" });
    return id;
  };
  const untouched = open("untouched");
  const picked = open("picked");
  store.setDraftThreadContext(picked, { workspaceExplicit: true });
  const pullRequest = open("pull-request");
  store.setDraftThreadContext(pullRequest, {
    checkoutPullRequest: { url: "https://github.com/acme/app/pull/1", branch: "fix" },
  });
  const ownSetting = open("own-setting");
  const otherMachine = open(
    "other-machine",
    scopeProjectRef(EnvironmentId.make("environment-remote"), added.id),
  );
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultThreadEnvMode: "local",
    projectSettingsOverrides: {
      [ProjectId.make("own-setting")]: { defaultThreadEnvMode: "local" },
    },
  };
  const environments = (localSettings: ServerSettings) =>
    new Map([
      [environmentId, { serverConfig: { settings: localSettings } }],
      [EnvironmentId.make("environment-remote"), { serverConfig: { settings } }],
    ]);
  destinationWorkspace.read = Promise.resolve({ envMode: "worktree" });

  publish(environments(settings));
  expect(readPendingWorkspaceDefault(untouched)).toBeNull();
  publish(environments({ ...settings, defaultThreadEnvMode: "worktree" }));
  await readPendingWorkspaceDefault(untouched);

  const envModes = [untouched, picked, pullRequest, ownSetting, otherMachine].map(
    (id) => store.getDraftSession(id)?.envMode,
  );
  expect(envModes).toEqual(["worktree", "local", "local", "local", "local"]);

  publish(environments({ ...settings, defaultThreadEnvMode: null }));
  const sentIn = readPendingWorkspaceDefault(untouched)?.then(
    () => store.getDraftSession(untouched)?.envMode,
  );
  const newest = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
  destinationWorkspace.read = newest.promise;
  publish(environments(settings));
  vi.useFakeTimers();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  newest.resolve({ envMode: "local" });
  expect(await sentIn).toBe("local");
});
