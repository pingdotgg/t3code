import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import type { DraftComposerAttachment } from "../../lib/composerImages";
import { IncomingShareInbox } from "../sharing/incoming-share-inbox";
import {
  selectIncomingShareAttachmentsForServer,
  serverAcceptsWholeShare,
  type IncomingShareDraft,
} from "../sharing/incoming-share-model";
import { undoComposerDraftMergeState, type ComposerDraft } from "../../state/use-composer-drafts";
import type { HomeProjectScope } from "../home/homeThreadList";
import { resolveDraftProjectSelection } from "./new-task-project-selection";
import {
  makeIncomingShareImports,
  type ShareImportDeps,
  type ShareImportPhase,
  type ShareImportTarget,
} from "./incomingShareImport";

function openProject(environmentId: string): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make("project"),
    title: environmentId,
    workspaceRoot: `/work/${environmentId}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function scopeOf(project: EnvironmentProject): HomeProjectScope {
  return {
    key: project.environmentId,
    title: project.title,
    representative: project,
    projects: [project],
    projectRefs: [{ environmentId: project.environmentId, projectId: project.id }],
    pinned: false,
    archived: false,
  };
}

const destination = { environmentId: "env-1", projectId: "project-1" };

/** The draft store's own undo, applied to the test's draft map. */
function undoInto(
  drafts: Map<string, ComposerDraft>,
  draftKey: string,
  snapshot: ComposerDraft,
  merged: ComposerDraft,
): void {
  const next = undoComposerDraftMergeState(Object.fromEntries(drafts), draftKey, snapshot, merged);
  drafts.clear();
  for (const [key, draft] of Object.entries(next)) drafts.set(key, draft);
}

function mergeInto(
  drafts: Map<string, ComposerDraft>,
  draftKey: string,
  content: {
    readonly text: string;
    readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  },
): void {
  const existing = drafts.get(draftKey) ?? { text: "", attachments: [] };
  drafts.set(draftKey, {
    text: `${existing.text}\n${content.text}`,
    attachments: [...existing.attachments, ...content.attachments],
  });
}

function fileAttachment(id: string): DraftComposerAttachment {
  return {
    id,
    type: "file",
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 4,
    fileUri: `file:///${id}.txt`,
  };
}

function share(attachments: ReadonlyArray<DraftComposerAttachment> = []): IncomingShareDraft {
  return {
    schemaVersion: 1,
    id: "share-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    text: "shared text",
    attachments,
    warnings: [],
  };
}

function importTarget(overrides: Partial<ShareImportTarget> = {}): ShareImportTarget {
  return {
    flowKey: "flow-a",
    routeKey: "route-a",
    draftKey: "draft-a",
    destination,
    shareId: "share-1",
    ...overrides,
  };
}

function setup(overrides: Partial<ShareImportDeps> = {}) {
  const drafts = new Map<string, ComposerDraft>([["draft-a", { text: "mine", attachments: [] }]]);
  const inbox = new Map<string, IncomingShareDraft>([["share-1", share()]]);
  const calls: Array<string> = [];
  const registry = overrides.registry ?? AtomRegistry.make();
  const deps: ShareImportDeps = {
    registry,
    getShare: (shareId) => inbox.get(shareId) ?? null,
    reserve: vi.fn(async () => {
      calls.push("reserve");
    }),
    release: vi.fn(async () => {
      calls.push("release");
    }),
    consume: vi.fn(async () => {
      calls.push("consume");
    }),
    readDraft: (draftKey) => drafts.get(draftKey) ?? { text: "", attachments: [] },
    undoMerge: vi.fn(async (draftKey, snapshot, merged) => {
      calls.push("undo");
      undoInto(drafts, draftKey, snapshot, merged);
    }),
    mergeIntoDraft: vi.fn(async (draftKey, content) => {
      calls.push("merge");
      mergeInto(drafts, draftKey, content);
      return { skippedAttachmentCount: 0 };
    }),
    selectAttachments: (incoming) => ({
      status: "ready",
      attachments: incoming.attachments,
      warnings: [],
    }),
    releaseUnusedAttachments: vi.fn(),
    onWarnings: vi.fn(),
    onImportFailure: vi.fn(),
    onCancelFailure: vi.fn(),
    leave: vi.fn(),
    ...overrides,
  };
  const imports = makeIncomingShareImports(deps);
  const watch = (target: ShareImportTarget) => {
    const atom = imports.phaseAtom(target);
    const unmount = registry.mount(atom);
    registry.get(atom);
    return { phase: (): ShareImportPhase => registry.get(atom), unmount };
  };
  return { imports, deps, drafts, inbox, calls, watch, registry };
}

describe("incoming share imports", () => {
  it("reserves, attaches and consumes once, releasing files the draft did not keep", async () => {
    const kept = fileAttachment("kept");
    const skipped = fileAttachment("skipped");
    const { deps, calls, drafts, inbox, imports, watch } = setup({
      selectAttachments: () => ({ status: "ready", attachments: [kept], warnings: ["too big"] }),
    });
    inbox.set("share-1", share([kept, skipped]));
    const target = importTarget();
    const watched = watch(target);

    expect(watched.phase()).toBe("reserving");
    await imports.settled(target);
    expect(watched.phase()).toBe("done");

    expect(calls).toEqual(["reserve", "merge", "consume"]);
    expect(drafts.get("draft-a")?.attachments).toEqual([kept]);
    expect(deps.releaseUnusedAttachments).toHaveBeenCalledWith([skipped]);
    expect(deps.onWarnings).toHaveBeenCalledWith(["too big"]);
  });

  it("runs once when its atom node is removed and rebuilt", async () => {
    const { imports, deps } = setup();
    const tasks: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => undefined;
      },
    });
    const atom = imports.phaseAtom(importTarget());

    registry.get(atom);
    tasks.splice(0).forEach((task) => task());
    expect(registry.getNodes().size).toBe(0);
    const unmount = registry.mount(atom);
    await imports.settled(importTarget());
    expect(registry.get(atom)).toBe("done");
    unmount();

    expect(deps.reserve).toHaveBeenCalledTimes(1);
    expect(deps.consume).toHaveBeenCalledTimes(1);
  });

  it("cancel after a failed consume restores the draft, releases the reservation and leaves", async () => {
    const { deps, calls, drafts, watch, imports } = setup({
      consume: vi.fn(async () => {
        throw new Error("disk full");
      }),
    });
    const target = importTarget();
    const watched = watch(target);
    await imports.settled(target);
    expect(watched.phase()).toBe("failed");
    expect(deps.onImportFailure).toHaveBeenCalledWith(target, new Error("disk full"));

    await imports.cancel(target);

    expect(watched.phase()).toBe("cancelled");
    expect(calls).toEqual(["reserve", "merge", "undo", "release"]);
    expect(drafts.get("draft-a")).toEqual({ text: "mine", attachments: [] });
    // Unconsumed: the inbox still owns the files.
    expect(deps.releaseUnusedAttachments).not.toHaveBeenCalled();
    expect(deps.leave).toHaveBeenCalledWith(target);
  });

  it("cancel frees a share that an interrupted import reserved for another project", async () => {
    let stored: ReadonlyArray<IncomingShareDraft> = [
      { ...share(), destination: { environmentId: "env-1", projectId: "project-2" } },
    ];
    const inbox = new IncomingShareInbox({
      loadDrafts: async () => stored,
      writeDraft: async (draft) => {
        stored = [draft];
      },
      removeDraft: async () => {
        stored = [];
      },
      getPayloads: () => [],
      clearPayloads: () => undefined,
      buildDraft: () => Promise.reject(new Error("no native payloads")),
      idForPayloads: async () => "unused",
      now: () => "2026-01-01T00:00:00.000Z",
    });
    const { imports, watch } = setup({
      getShare: () => stored[0] ?? null,
      reserve: async (shareId, target) => void (await inbox.reserve(shareId, target)),
      release: async (shareId, target) => void (await inbox.releaseReservation(shareId, target)),
      consume: async (shareId) => void (await inbox.consume(shareId)),
    });
    const target = importTarget();
    const watched = watch(target);
    await imports.settled(target);
    expect(watched.phase()).toBe("failed");

    await imports.cancel(target);

    expect(watched.phase()).toBe("cancelled");
    expect(stored).toEqual([share()]);
  });

  it("keeps a file the shown server rejects until a server that takes it is chosen", async () => {
    const file = { ...fileAttachment("report"), sizeBytes: 6 * 1024 * 1024 };
    const { deps, drafts, inbox, imports, watch } = setup({
      selectAttachments: (incoming, environmentId) =>
        selectIncomingShareAttachmentsForServer({
          attachments: incoming.attachments,
          serverConfig: serverWithLimit(environmentId),
        }),
    });
    const serverWithLimit = (environmentId: string) => ({
      environment: {
        capabilities: {
          fileAttachments: { maxUploadBytes: (environmentId === "small" ? 5 : 10) * 1024 * 1024 },
        },
      },
    });
    inbox.set("share-1", share([file]));
    const [small, large] = [openProject("small"), openProject("large")];
    const cancelPicker = (shownProject: EnvironmentProject) =>
      resolveDraftProjectSelection(null, [small, large], [scopeOf(small), scopeOf(large)], {
        incomingShareId: "share-1",
        pickerClosed: true,
        shownProject,
        acceptsShare: ({ environmentId }) =>
          serverAcceptsWholeShare({
            attachments: [file],
            serverConfig: serverWithLimit(environmentId),
          }),
      });

    expect(cancelPicker(small)).toEqual({ kind: "dismiss" });
    expect(cancelPicker(large)).toEqual({ kind: "select", project: large });

    const target = importTarget({ destination: { environmentId: "large", projectId: "project" } });
    const watched = watch(target);
    await imports.settled(target);
    expect(watched.phase()).toBe("done");
    expect(drafts.get("draft-a")?.attachments).toEqual([file]);
    expect(deps.releaseUnusedAttachments).toHaveBeenCalledWith([]);
  });

  it("stops before consuming once its route leaves the stack", async () => {
    const mergeStarted = Promise.withResolvers<void>();
    const merged = Promise.withResolvers<{ readonly skippedAttachmentCount: number }>();
    const { deps, imports, watch } = setup({
      mergeIntoDraft: () => {
        mergeStarted.resolve();
        return merged.promise;
      },
    });
    const watched = watch(importTarget());
    await mergeStarted.promise;
    expect(watched.phase()).toBe("attaching");

    const pruned = imports.prune(new Set(["flow-b"]));
    merged.resolve({ skippedAttachmentCount: 0 });
    await pruned;

    expect(deps.consume).not.toHaveBeenCalled();
    expect(deps.onImportFailure).not.toHaveBeenCalled();
    watched.unmount();
  });
});
