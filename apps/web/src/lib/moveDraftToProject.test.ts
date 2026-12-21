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
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { getClientSettings } from "../hooks/useSettings";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { moveDraftToProject } from "./moveDraftToProject";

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

describe("moveDraftToProject", () => {
  it("moves a draft the user wrote in, leaving no draft behind in its old project", () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");

    expect(moveDraftToProject(draftId, added)).toBe(true);

    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
    expect(store.getComposerDraft(draftId)?.prompt).toBe("Plan the next project");
  });

  it("moves an empty draft with active voice input", () => {
    voiceInput.ownerKey = composerTargetKey(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    const store = useComposerDraftStore.getState();
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(currentRef)).toBeNull();
  });

  it("leaves an empty draft in its project", () => {
    expect(moveDraftToProject(draftId, added)).toBe(false);

    const store = useComposerDraftStore.getState();
    expect(store.getDraftSessionByProjectRef(currentRef)?.draftId).toBe(draftId);
    expect(store.getDraftSessionByProjectRef(addedRef)).toBeNull();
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
