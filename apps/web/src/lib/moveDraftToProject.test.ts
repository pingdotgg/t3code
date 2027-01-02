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
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { createMemoryHistory, createRootRoute, createRouter } from "@tanstack/react-router";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { createNewThreadHandler } from "../hooks/useHandleNewThread";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { startFollowingWorkspaceDefaults } from "./followWorkspaceDefaults";
import { moveDraftToProject, openProjectDraftFrom } from "./moveDraftToProject";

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
vi.mock("../state/entities", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/entities")>()),
  readProjects: () => [current, addedWithDefault],
}));
const destination = vi.hoisted(() => ({
  providers: [] as ReadonlyArray<object>,
  startsSeveralModels: true,
}));
vi.mock("../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../state/environments")>()),
  readEnvironmentProviders: () => destination.providers,
  readEnvironment: () => ({
    serverConfig: {
      environment: { capabilities: { requiredWorktreeBootstrap: destination.startsSeveralModels } },
    },
  }),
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
const projectDefault = createModelSelection(ProviderInstanceId.make("codex"), "project-default");
const addedWithDefault = { ...added, defaultModelSelection: projectDefault };
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);

const provider = (instanceId: string, model: string) => ({
  instanceId,
  driver: instanceId,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
});

beforeEach(() => {
  destination.providers = [];
  destination.startsSeveralModels = true;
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

describe("moveDraftToProject", () => {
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
        selectProjectGroupingSettings(getClientSettings()),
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
    const threadId = store.getDraftSession(draftId)!.threadId;
    const remote = { ...added, environmentId: EnvironmentId.make("environment-remote") };
    const selectionsOn = (id: EnvironmentId) =>
      draftFanoutSelectionsAtom(scopedThreadKey(scopeThreadRef(id, threadId)));
    const selections = ["model-a", "model-b"].map((model) =>
      createModelSelection(ProviderInstanceId.make("codex"), model),
    );
    appAtomRegistry.set(selectionsOn(remote.environmentId), null);
    appAtomRegistry.set(selectionsOn(environmentId), selections);

    moveDraftToProject(draftId, remote);

    expect(store.getDraftSession(draftId)?.environmentId).toBe(remote.environmentId);
    expect(appAtomRegistry.get(selectionsOn(remote.environmentId))).toEqual(selections);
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

it("keeps the models picked on an empty draft when its new project can use them", async () => {
  destination.providers = [provider("claudeAgent", "picked"), provider("codex", "project-default")];
  const openDraft = createNewThreadHandler(
    createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() }),
  );
  const store = useComposerDraftStore.getState();
  const picked = createModelSelection(ProviderInstanceId.make("claudeAgent"), "picked");
  const several = [picked, projectDefault];
  const modelIn = (id: DraftId) => {
    const draft = store.getComposerDraft(id);
    return draft?.activeProvider ? draft.modelSelectionByProvider[draft.activeProvider] : undefined;
  };
  const selectionsFor = (id: DraftId) =>
    draftFanoutSelectionsAtom(
      scopedThreadKey(scopeThreadRef(environmentId, store.getDraftSession(id)!.threadId)),
    );

  store.setModelSelection(draftId, picked);
  const unpicked = await openProjectDraftFrom(draftId, addedRef, openDraft);
  expect(modelIn(unpicked!.draftId)).toEqual(projectDefault);

  store.setModelSelection(draftId, picked, { explicit: true });
  appAtomRegistry.set(selectionsFor(draftId), several);
  const opened = await openProjectDraftFrom(draftId, addedRef, openDraft);

  // The project's own draft opens instead of being replaced, so its browser tabs stay reachable.
  expect(opened?.draftId).toBe(unpicked?.draftId);
  expect(modelIn(opened!.draftId)).toEqual(picked);
  expect(store.getComposerDraft(opened!.draftId)?.modelSelectionExplicit).toBe(true);
  expect(appAtomRegistry.get(selectionsFor(opened!.draftId))).toEqual(several);

  // A selection this server cannot start would be hidden in the picker but still block the send.
  destination.startsSeveralModels = false;
  await openProjectDraftFrom(draftId, addedRef, openDraft);
  expect(modelIn(opened!.draftId)).toEqual(picked);
  expect(appAtomRegistry.get(selectionsFor(opened!.draftId))).toBeNull();

  destination.startsSeveralModels = true;
  destination.providers = [provider("claudeAgent", "other"), provider("codex", "project-default")];
  await openProjectDraftFrom(draftId, addedRef, openDraft);
  expect(modelIn(opened!.draftId)).toEqual(projectDefault);
  expect(store.getComposerDraft(opened!.draftId)?.modelSelectionExplicit).toBeUndefined();
  expect(appAtomRegistry.get(selectionsFor(opened!.draftId))).toBeNull();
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
