import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { pastedSecretReference } from "@t3tools/client-runtime/secret-request";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection } from "@t3tools/shared/model";
import { AtomRegistry } from "effect/reactivity";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { draftFanoutSelectionsAtom } from "../components/chat/chatViewSend";
import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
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

  it("releases idle fanout readers while keeping selections for a returning draft", () => {
    const tasks: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => {};
      },
    });
    onTestFinished(() => registry.dispose());
    const draft = draftFanoutSelectionsAtom("returning");
    const selected = [createModelSelection(ProviderInstanceId.make("codex"), "model-a")];
    registry.set(draft, selected);
    const empty = draftFanoutSelectionsAtom("visited");
    registry.mount(empty)();
    for (let task = tasks.shift(); task !== undefined; task = tasks.shift()) task();
    expect(registry.getNodes().has(empty)).toBe(false);
    expect(registry.get(draft)).toEqual(selected);
  });

  it("moves a draft holding only pasted keys that are not saved yet", () => {
    const store = useComposerDraftStore.getState();
    pendingKeys.ownerKey = composerTargetKey(draftId);

    expect(moveDraftToProject(draftId, added)).toBe(true);
    expect(store.getDraftSessionByProjectRef(addedRef)?.draftId).toBe(draftId);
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
