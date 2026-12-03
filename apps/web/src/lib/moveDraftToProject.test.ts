import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId, useComposerDraftStore } from "../composerDraftStore";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { moveDraftToProject } from "./moveDraftToProject";

const destinationWorkspace = vi.hoisted(() => ({
  read: null as Promise<{ envMode?: "local" | "worktree" }> | null,
  calls: 0,
}));
const voiceInput = vi.hoisted(() => ({ ownerKey: null as string | null }));
vi.mock("../speech/voiceInputSession", () => ({
  hasActiveVoiceInput: (ownerKey: string) => voiceInput.ownerKey === ownerKey,
}));
const shell = vi.hoisted(() => ({
  synced: null as Promise<EnvironmentProject> | null,
}));
vi.mock("./retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: () => {
    destinationWorkspace.calls += 1;
    return destinationWorkspace.read ?? Promise.resolve({});
  },
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readProject: () => null,
  waitForProject: () => shell.synced ?? Promise.reject(new Error("The project did not appear.")),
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

const repository = {
  canonicalKey: "example.com/team/added",
  locator: {
    source: "git-remote",
    remoteName: "origin",
    remoteUrl: "https://example.com/team/added.git",
  },
} as const;
const current = makeProject("current");
const added = makeProject("added");
const currentRef = scopeProjectRef(environmentId, current.id);
const addedRef = scopeProjectRef(environmentId, added.id);

beforeEach(() => {
  destinationWorkspace.read = null;
  destinationWorkspace.calls = 0;
  shell.synced = null;
  voiceInput.ownerKey = null;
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

  it("waits for a project the shell has not synced before resolving its workspace", async () => {
    const store = useComposerDraftStore.getState();
    store.setPrompt(draftId, "Plan the next project");
    store.setDraftThreadContext(draftId, { envMode: "local" });
    const synced = Promise.withResolvers<EnvironmentProject>();
    shell.synced = synced.promise;
    const read = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
    destinationWorkspace.read = read.promise;

    moveDraftToProject(draftId, added);
    const sendWaits = readPendingWorkspaceDefault(draftId);
    expect(sendWaits).not.toBeNull();
    await Promise.resolve();
    expect(destinationWorkspace.calls).toBe(0);

    synced.resolve({ ...added, repositoryIdentity: repository });
    await synced.promise;
    expect(store.getDraftSessionByLogicalProjectKey(repository.canonicalKey)?.draftId).toBe(
      draftId,
    );
    read.resolve({ envMode: "worktree" });
    await sendWaits;
    expect(destinationWorkspace.calls).toBe(1);
    expect(store.getDraftSession(draftId)?.envMode).toBe("worktree");
  });
});
