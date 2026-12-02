import { describe, expect, it, vi } from "vite-plus/test";

import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import type { AttachmentUploadState } from "~/lib/attachmentUploadState";

import {
  addNoteLabel,
  buildNoteCreateInput,
  defaultNoteRepository,
  hasUnsavedNoteContent,
  noteFileStatus,
  noteListInput,
  noteSaveBlock,
  resolveNoteCaptureTarget,
  runNoteSave,
  summarizeNoteUploads,
  type ListedNote,
  type NoteUpdatePatch,
  type NoteUploadSummary,
} from "./noteCapture.logic";

const laptop = EnvironmentId.make("laptop");
const vps = EnvironmentId.make("vps");
const web = ProjectId.make("web");
const api = ProjectId.make("api");

const ready = (attachmentId: string, environmentId = laptop): AttachmentUploadState => ({
  status: "ready",
  environmentId,
  attachmentId,
});
const failed = (environmentId = laptop): AttachmentUploadState => ({
  status: "failed",
  environmentId,
  reason: "Upload failed",
});
const uploading = (environmentId = laptop): AttachmentUploadState => ({
  status: "uploading",
  environmentId,
  progress: 0.5,
});

const noUploads: NoteUploadSummary = {
  uploading: 0,
  failedIds: [],
  attachmentIds: [],
  attachmentNames: [],
};

describe("defaultNoteRepository", () => {
  it("joins the owner and name of the current project's repository", () => {
    expect(defaultNoteRepository({ owner: "acme", name: "widgets" })).toBe("acme/widgets");
  });

  it("is empty when there is no repository identity or it lacks an owner or a name", () => {
    expect(defaultNoteRepository(null)).toBe("");
    expect(defaultNoteRepository(undefined)).toBe("");
    expect(defaultNoteRepository({ owner: "acme" })).toBe("");
    expect(defaultNoteRepository({ name: "widgets" })).toBe("");
  });
});

describe("resolveNoteCaptureTarget", () => {
  const environments = [
    { environmentId: laptop, supportsIssues: false },
    { environmentId: vps, supportsIssues: true },
  ];
  const projects = [
    { environmentId: laptop, projectId: web },
    { environmentId: vps, projectId: api },
  ];

  it("keeps the current thread's project when its environment supports issues", () => {
    const current = { environmentId: vps, projectId: api };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "ready",
      target: current,
    });
  });

  it("is unavailable for the current thread's environment while it cannot hold notes, not moved to another", () => {
    const current = { environmentId: laptop, projectId: web };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "unavailable",
      environmentId: laptop,
    });
  });

  it("targets the current thread's project again once its environment can hold notes", () => {
    const current = { environmentId: laptop, projectId: web };
    expect(
      resolveNoteCaptureTarget({
        current,
        environments: environments.map((env) => ({ ...env, supportsIssues: true })),
        projects,
      }),
    ).toEqual({ status: "ready", target: current });
  });

  it("moves to a supporting environment when the current thread's environment is not known", () => {
    const current = { environmentId: EnvironmentId.make("gone"), projectId: web };
    expect(resolveNoteCaptureTarget({ current, environments, projects })).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("uses a supporting environment when there is no current thread", () => {
    expect(resolveNoteCaptureTarget({ current: null, environments, projects })).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("skips a supporting environment that has no project", () => {
    const resolution = resolveNoteCaptureTarget({
      current: null,
      environments: [
        { environmentId: laptop, supportsIssues: true },
        { environmentId: vps, supportsIssues: true },
      ],
      projects: [{ environmentId: vps, projectId: api }],
    });
    expect(resolution).toEqual({
      status: "ready",
      target: { environmentId: vps, projectId: api },
    });
  });

  it("names no environment when there is no current thread and none supports issues", () => {
    const none = environments.map((env) => ({ ...env, supportsIssues: false }));
    expect(resolveNoteCaptureTarget({ current: null, environments: none, projects })).toEqual({
      status: "unavailable",
      environmentId: null,
    });
    expect(resolveNoteCaptureTarget({ current: null, environments: [], projects: [] })).toEqual({
      status: "unavailable",
      environmentId: null,
    });
  });
});

describe("noteFileStatus", () => {
  it("treats a file with no upload state as still uploading", () => {
    expect(noteFileStatus(undefined, laptop)).toBe("uploading");
  });

  it("reads ready, failed and uploading states of the target environment", () => {
    expect(noteFileStatus(ready("a"), laptop)).toBe("ready");
    expect(noteFileStatus(failed(), laptop)).toBe("failed");
    expect(noteFileStatus(uploading(), laptop)).toBe("uploading");
  });

  it("does not count an upload another environment holds as ready", () => {
    expect(noteFileStatus(ready("a", vps), laptop)).toBe("uploading");
  });
});

describe("summarizeNoteUploads", () => {
  it("lists attachment ids and the files' own names in file order and counts the rest", () => {
    const files = [
      { id: "f1", name: "design-spec.pdf" },
      { id: "f2", name: "broken.png" },
      { id: "f3", name: "Screenshot 2026-12-01.png" },
      { id: "f4", name: "slow.mov" },
    ];
    const summary = summarizeNoteUploads(
      files,
      { f1: ready("att-1"), f2: failed(), f3: ready("att-3"), f4: uploading() },
      laptop,
    );
    expect(summary).toEqual({
      uploading: 1,
      failedIds: ["f2"],
      attachmentIds: ["att-1", "att-3"],
      attachmentNames: ["design-spec.pdf", "Screenshot 2026-12-01.png"],
    });
  });

  it("is settled and empty for a note with no files", () => {
    expect(summarizeNoteUploads([], {}, laptop)).toEqual(noUploads);
  });
});

describe("noteSaveBlock", () => {
  const base = { title: "Fix login", body: "", saving: false, hasTarget: true, uploads: noUploads };

  it("allows a titled note with every upload finished", () => {
    expect(noteSaveBlock(base)).toBeNull();
  });

  it("blocks while saving, ahead of every other reason", () => {
    expect(noteSaveBlock({ ...base, saving: true, title: "" })).toBe("saving");
  });

  it("blocks without a target environment", () => {
    expect(noteSaveBlock({ ...base, hasTarget: false })).toBe("no-target");
  });

  it("requires a title that is not only whitespace", () => {
    expect(noteSaveBlock({ ...base, title: "" })).toBe("title");
    expect(noteSaveBlock({ ...base, title: "  \n " })).toBe("title");
  });

  it("accepts a title of exactly 1024 characters and refuses one more", () => {
    expect(noteSaveBlock({ ...base, title: "a".repeat(1024) })).toBeNull();
    expect(noteSaveBlock({ ...base, title: "a".repeat(1025) })).toBe("title-too-long");
    expect(noteSaveBlock({ ...base, title: ` ${"a".repeat(1024)} ` })).toBeNull();
  });

  it("accepts a body of exactly 65536 characters and refuses one more", () => {
    expect(noteSaveBlock({ ...base, body: "b".repeat(65_536) })).toBeNull();
    expect(noteSaveBlock({ ...base, body: "b".repeat(65_537) })).toBe("body-too-long");
  });

  it("blocks on a failed upload until it is resolved, and on a running one", () => {
    expect(noteSaveBlock({ ...base, uploads: { ...noUploads, failedIds: ["f1"] } })).toBe(
      "upload-failed",
    );
    expect(noteSaveBlock({ ...base, uploads: { ...noUploads, uploading: 1 } })).toBe("uploading");
    expect(
      noteSaveBlock({
        ...base,
        uploads: { uploading: 1, failedIds: ["f1"], attachmentIds: [], attachmentNames: [] },
      }),
    ).toBe("upload-failed");
  });
});

describe("hasUnsavedNoteContent", () => {
  const empty = { title: "", body: "", labels: [], fileCount: 0 };

  it("is false for an untouched or whitespace-only form", () => {
    expect(hasUnsavedNoteContent(empty)).toBe(false);
    expect(hasUnsavedNoteContent({ ...empty, title: "  ", body: "\n" })).toBe(false);
  });

  it("is true once a title, body, label or file is there", () => {
    expect(hasUnsavedNoteContent({ ...empty, title: "x" })).toBe(true);
    expect(hasUnsavedNoteContent({ ...empty, body: "x" })).toBe(true);
    expect(hasUnsavedNoteContent({ ...empty, labels: ["bug"] })).toBe(true);
    expect(hasUnsavedNoteContent({ ...empty, fileCount: 1 })).toBe(true);
  });
});

describe("addNoteLabel", () => {
  it("adds a trimmed name", () => {
    expect(addNoteLabel(["bug"], "  ui ")).toEqual(["bug", "ui"]);
  });

  it("ignores a blank name and a name already chosen in any case", () => {
    expect(addNoteLabel(["Bug"], "   ")).toEqual(["Bug"]);
    expect(addNoteLabel(["Bug"], "bUG")).toEqual(["Bug"]);
  });

  it("stops at 50 labels", () => {
    const fortyNine = Array.from({ length: 49 }, (_, index) => `l${index}`);
    const fifty = addNoteLabel(fortyNine, "last");
    expect(fifty).toHaveLength(50);
    expect(addNoteLabel(fifty, "one-more")).toBe(fifty);
  });
});

describe("buildNoteCreateInput", () => {
  const input = {
    projectId: web,
    title: "  Fix login  ",
    body: "  indented code stays\n",
    repository: " acme/widgets ",
    labels: ["bug"],
    attachmentIds: ["att-1", "att-2"],
    attachmentNames: ["design-spec.pdf", "shot.png"],
  };

  it("creates in the notes tracker, host and scope with the repository and attachments", () => {
    expect(buildNoteCreateInput(input)).toEqual({
      projectId: web,
      tracker: "notes",
      host: "notes",
      scope: "notes",
      title: "Fix login",
      body: "  indented code stays\n",
      labels: ["bug"],
      assignees: [],
      repository: "acme/widgets",
      attachmentIds: ["att-1", "att-2"],
      attachmentNames: ["design-spec.pdf", "shot.png"],
    });
  });

  it("leaves out a cleared repository and an empty attachment list", () => {
    const built = buildNoteCreateInput({
      ...input,
      repository: "   ",
      attachmentIds: [],
      attachmentNames: [],
    });
    expect("repository" in built).toBe(false);
    expect("attachmentIds" in built).toBe(false);
    expect("attachmentNames" in built).toBe(false);
  });

  it("sends a whitespace-only body as empty", () => {
    expect(buildNoteCreateInput({ ...input, body: " \n\t" }).body).toBe("");
  });
});

describe("noteListInput", () => {
  it("reads every note of the project, newest created first, past the server's shared copy", () => {
    expect(noteListInput(web)).toEqual({
      state: "all",
      host: "notes",
      projectId: web,
      limit: 200,
      sort: "created",
      refresh: true,
    });
  });
});

describe("runNoteSave", () => {
  const create = buildNoteCreateInput({
    projectId: web,
    title: "Fix login",
    body: "",
    repository: "acme/widgets",
    labels: [],
    attachmentIds: [],
    attachmentNames: [],
  });
  const noUpdate = async () => {};
  const existing: ListedNote = { key: "2026-01-01-aaaaaaaa", title: "Older", repository: "" };
  const mine: ListedNote = {
    key: "2026-12-01-bbbbbbbb",
    title: "Fix login",
    repository: "acme/widgets",
  };

  it("lists the notes, then creates once, on the first try", async () => {
    const order: string[] = [];
    const listNotes = vi.fn(async () => {
      order.push("list");
      return [existing];
    });
    const createNote = vi.fn(async () => {
      order.push("create");
      return { key: mine.key };
    });
    const outcome = await runNoteSave({
      create,
      attempt: null,
      listNotes,
      createNote,
      updateNote: noUpdate,
    });
    expect(outcome).toEqual({ kind: "created", key: mine.key });
    expect(order).toEqual(["list", "create"]);
    expect(createNote).toHaveBeenCalledWith(create);
  });

  it("fails without creating when the first listing fails, and starts over on retry", async () => {
    const createNote = vi.fn(async () => ({ key: mine.key }));
    const outcome = await runNoteSave({
      create,
      attempt: null,
      listNotes: async () => {
        throw new Error("offline");
      },
      updateNote: noUpdate,
      createNote,
    });
    expect(outcome).toMatchObject({ kind: "failed", attempt: null });
    expect(createNote).not.toHaveBeenCalled();
  });

  it("keeps the notes that existed before the create when the create fails", async () => {
    const error = new Error("refused");
    const outcome = await runNoteSave({
      create,
      attempt: null,
      listNotes: async () => [existing],
      updateNote: noUpdate,
      createNote: async () => {
        throw error;
      },
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.error).toBe(error);
    expect([...(outcome.attempt?.knownKeys ?? [])]).toEqual([existing.key]);
  });

  it("takes a note that appeared since the failed try as the answer and does not create another", async () => {
    const createNote = vi.fn(async () => ({ key: "duplicate" }));
    const outcome = await runNoteSave({
      create,
      attempt: { knownKeys: new Set([existing.key]), sent: create },
      listNotes: async () => [mine, existing],
      updateNote: noUpdate,
      createNote,
    });
    expect(outcome).toEqual({ kind: "created", key: mine.key });
    expect(createNote).not.toHaveBeenCalled();
  });

  it("creates when the matching title was already there before the first try", async () => {
    const createNote = vi.fn(async () => ({ key: "fresh" }));
    const outcome = await runNoteSave({
      create,
      attempt: { knownKeys: new Set([existing.key, mine.key]), sent: create },
      listNotes: async () => [mine, existing],
      updateNote: noUpdate,
      createNote,
    });
    expect(outcome).toEqual({ kind: "created", key: "fresh" });
    expect(createNote).toHaveBeenCalledTimes(1);
  });

  it("creates when a new note differs in title or repository", async () => {
    for (const lookalike of [
      { ...mine, title: "Fix logout" },
      { ...mine, repository: "acme/other" },
      { ...mine, repository: undefined },
    ]) {
      const createNote = vi.fn(async () => ({ key: "fresh" }));
      const outcome = await runNoteSave({
        create,
        attempt: { knownKeys: new Set([existing.key]), sent: create },
        listNotes: async () => [lookalike, existing],
        updateNote: noUpdate,
        createNote,
      });
      expect(outcome).toEqual({ kind: "created", key: "fresh" });
      expect(createNote).toHaveBeenCalledTimes(1);
    }
  });

  it("matches a note with no repository against a create with none", async () => {
    const bare = buildNoteCreateInput({
      projectId: web,
      title: "Fix login",
      body: "",
      repository: "",
      labels: [],
      attachmentIds: [],
      attachmentNames: [],
    });
    const createNote = vi.fn(async () => ({ key: "duplicate" }));
    const outcome = await runNoteSave({
      create: bare,
      attempt: { knownKeys: new Set(), sent: bare },
      listNotes: async () => [{ key: "n1", title: "Fix login" }],
      updateNote: noUpdate,
      createNote,
    });
    expect(outcome).toEqual({ kind: "created", key: "n1" });
    expect(createNote).not.toHaveBeenCalled();
  });

  it("keeps the earlier baseline when the retry's listing fails", async () => {
    const attempt = { knownKeys: new Set([existing.key]), sent: create };
    const createNote = vi.fn(async () => ({ key: "x" }));
    const outcome = await runNoteSave({
      create,
      attempt,
      listNotes: async () => {
        throw new Error("offline");
      },
      updateNote: noUpdate,
      createNote,
    });
    expect(outcome).toMatchObject({ kind: "failed", attempt });
    expect(createNote).not.toHaveBeenCalled();
  });

  it("fails a create that never answers once the signal aborts, then recovers the note on retry", async () => {
    const controller = new AbortController();
    const lateCreate = vi.fn(() => new Promise<{ key: string }>(() => {}));
    const pending = runNoteSave({
      create,
      attempt: null,
      listNotes: async () => [existing],
      updateNote: noUpdate,
      createNote: lateCreate,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(lateCreate).toHaveBeenCalledTimes(1));
    controller.abort(new Error("no answer"));
    const failedOutcome = await pending;
    expect(failedOutcome.kind).toBe("failed");
    if (failedOutcome.kind !== "failed") return;
    expect(failedOutcome.attempt).not.toBeNull();

    const retryCreate = vi.fn(async () => ({ key: "duplicate" }));
    const retried = await runNoteSave({
      create,
      attempt: failedOutcome.attempt,
      listNotes: async () => [mine, existing],
      updateNote: noUpdate,
      createNote: retryCreate,
    });
    expect(retried).toEqual({ kind: "created", key: mine.key });
    expect(retryCreate).not.toHaveBeenCalled();
  });

  describe("a create that passed its deadline", () => {
    function deferred() {
      let resolve!: (value: { key: string }) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<{ key: string }>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    async function timedOutAttempt(slow: Promise<{ key: string }>) {
      const controller = new AbortController();
      const createNote = vi.fn(() => slow);
      const first = runNoteSave({
        create,
        attempt: null,
        listNotes: async () => [existing],
        updateNote: noUpdate,
        createNote,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));
      controller.abort(new Error("deadline"));
      const outcome = await first;
      if (outcome.kind !== "failed" || outcome.attempt === null) {
        throw new Error("the timed-out try should fail with an attempt");
      }
      return outcome.attempt;
    }

    it("sends a fresh create on Retry once the original create has rejected", async () => {
      const slow = deferred();
      const attempt = await timedOutAttempt(slow.promise);
      slow.reject(new Error("connection dropped"));

      const createNote = vi.fn(async () => ({ key: "2026-12-01-cccccccc" }));
      const retried = await runNoteSave({
        create,
        attempt,
        listNotes: async () => [existing],
        updateNote: noUpdate,
        createNote,
      });
      expect(retried).toEqual({ kind: "created", key: "2026-12-01-cccccccc" });
      expect(createNote).toHaveBeenCalledTimes(1);
    });

    it("clears the rejected create from the attempt when the fresh create fails too", async () => {
      const slow = deferred();
      const attempt = await timedOutAttempt(slow.promise);
      slow.reject(new Error("connection dropped"));

      const error = new Error("still down");
      const retried = await runNoteSave({
        create,
        attempt,
        listNotes: async () => [existing],
        updateNote: noUpdate,
        createNote: async () => {
          throw error;
        },
      });
      expect(retried.kind).toBe("failed");
      if (retried.kind !== "failed") return;
      expect(retried.error).toBe(error);
      expect(retried.attempt?.pendingCreate).toBeUndefined();
    });

    it("waits for a create that is still writing and does not create again", async () => {
      const slow = deferred();
      const attempt = await timedOutAttempt(slow.promise);

      const controller = new AbortController();
      const listNotes = vi.fn(async () => [existing]);
      const createNote = vi.fn(async () => ({ key: "duplicate" }));
      let settled = false;
      const retried = runNoteSave({
        create,
        attempt,
        listNotes,
        updateNote: noUpdate,
        createNote,
        signal: controller.signal,
      }).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(1));
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      expect(settled).toBe(false);
      expect(createNote).not.toHaveBeenCalled();

      controller.abort(new Error("gave up"));
      const outcome = await retried;
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") return;
      expect(outcome.attempt?.pendingCreate).toBeDefined();
      expect(createNote).not.toHaveBeenCalled();
    });

    it("returns the note of a create that resolves after the deadline, with one create in total", async () => {
      const slow = deferred();
      const createNote = vi.fn(() => slow.promise);
      const controller = new AbortController();
      const first = runNoteSave({
        create,
        attempt: null,
        listNotes: async () => [existing],
        updateNote: noUpdate,
        createNote,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(createNote).toHaveBeenCalledTimes(1));
      controller.abort(new Error("deadline"));
      const outcome = await first;
      if (outcome.kind !== "failed") throw new Error("expected the first try to fail");

      slow.resolve({ key: "2026-12-01-dddddddd" });
      const retried = await runNoteSave({
        create,
        attempt: outcome.attempt,
        listNotes: async () => [existing],
        updateNote: noUpdate,
        createNote,
      });
      expect(retried).toEqual({ kind: "created", key: "2026-12-01-dddddddd" });
      expect(createNote).toHaveBeenCalledTimes(1);
    });

    it("uses the listed note instead of creating again when the rejected create's note shows up", async () => {
      const slow = deferred();
      const attempt = await timedOutAttempt(slow.promise);
      slow.reject(new Error("connection dropped"));

      const createNote = vi.fn(async () => ({ key: "duplicate" }));
      const retried = await runNoteSave({
        create,
        attempt,
        listNotes: async () => [mine, existing],
        updateNote: noUpdate,
        createNote,
      });
      expect(retried).toEqual({ kind: "created", key: mine.key });
      expect(createNote).not.toHaveBeenCalled();
    });

    it("stops waiting without a create when the signal aborts during the wait", async () => {
      const slow = deferred();
      const attempt = await timedOutAttempt(slow.promise);

      const controller = new AbortController();
      const reason = new Error("closed");
      const createNote = vi.fn(async () => ({ key: "duplicate" }));
      const listNotes = vi.fn(async () => [existing]);
      const retried = runNoteSave({
        create,
        attempt,
        listNotes,
        updateNote: noUpdate,
        createNote,
        signal: controller.signal,
      });
      await vi.waitFor(() => expect(listNotes).toHaveBeenCalledTimes(1));
      controller.abort(reason);
      const outcome = await retried;
      expect(outcome.kind).toBe("failed");
      if (outcome.kind !== "failed") return;
      expect(outcome.error).toBe(reason);
      expect(createNote).not.toHaveBeenCalled();
    });
  });

  it("records the body the first try sent, so a failed create can be told apart from an edit", async () => {
    const withBody = { ...create, body: "first draft" };
    const outcome = await runNoteSave({
      create: withBody,
      attempt: null,
      listNotes: async () => [existing],
      createNote: async () => {
        throw new Error("reply lost");
      },
      updateNote: noUpdate,
    });
    expect(outcome.kind).toBe("failed");
    if (outcome.kind !== "failed") return;
    expect(outcome.attempt?.sent).toEqual(withBody);
  });

  it("saves the edit onto the note an earlier try created when the body has changed since", async () => {
    const updateNote = vi.fn(async (_key: string, _patch: NoteUpdatePatch) => {});
    const createNote = vi.fn(async () => ({ key: "duplicate" }));
    const outcome = await runNoteSave({
      create: { ...create, body: "second draft" },
      attempt: { knownKeys: new Set([existing.key]), sent: { ...create, body: "first draft" } },
      listNotes: async () => [mine, existing],
      createNote,
      updateNote,
    });
    expect(outcome).toEqual({ kind: "created", key: mine.key });
    expect(updateNote).toHaveBeenCalledExactlyOnceWith(mine.key, { body: "second draft" });
    expect(createNote).not.toHaveBeenCalled();
  });

  describe("a retry after the draft changed", () => {
    const first = buildNoteCreateInput({
      projectId: web,
      title: "Fix login",
      body: "first draft",
      repository: "acme/widgets",
      labels: ["bug"],
      attachmentIds: ["a1"],
      attachmentNames: ["one.png"],
    });
    const retry = async (current: typeof first) => {
      const updateNote = vi.fn(async (_key: string, _patch: NoteUpdatePatch) => {});
      const createNote = vi.fn(async () => ({ key: "duplicate" }));
      const outcome = await runNoteSave({
        create: current,
        attempt: { knownKeys: new Set([existing.key]), sent: first },
        listNotes: async () => [mine, existing],
        createNote,
        updateNote,
      });
      expect(outcome).toEqual({ kind: "created", key: mine.key });
      expect(createNote).not.toHaveBeenCalled();
      return updateNote;
    };

    it("saves an edited title onto the note the first try created", async () => {
      const updateNote = await retry({ ...first, title: "Fix login for good" });
      expect(updateNote).toHaveBeenCalledExactlyOnceWith(mine.key, { title: "Fix login for good" });
    });

    it("saves a changed repository, and clears one that was removed", async () => {
      const changed = await retry({ ...first, repository: "acme/other" });
      expect(changed).toHaveBeenCalledExactlyOnceWith(mine.key, { repository: "acme/other" });
      const { repository: _removed, ...bare } = first;
      const cleared = await retry(bare);
      expect(cleared).toHaveBeenCalledExactlyOnceWith(mine.key, { repository: null });
    });

    it("saves the whole label set when a label was added or removed", async () => {
      const added = await retry({ ...first, labels: ["bug", "ux"] });
      expect(added).toHaveBeenCalledExactlyOnceWith(mine.key, { labels: ["bug", "ux"] });
      const removed = await retry({ ...first, labels: [] });
      expect(removed).toHaveBeenCalledExactlyOnceWith(mine.key, { labels: [] });
    });

    it("adds only the images that were not part of the first try, with their names", async () => {
      const updateNote = await retry({
        ...first,
        attachmentIds: ["a1", "a2", "a3"],
        attachmentNames: ["one.png", "two.png", "three.png"],
      });
      expect(updateNote).toHaveBeenCalledExactlyOnceWith(mine.key, {
        addAttachmentIds: ["a2", "a3"],
        addAttachmentNames: ["two.png", "three.png"],
      });
    });

    it("sends every change in one update, and none when nothing changed", async () => {
      const updateNote = await retry({
        ...first,
        title: "Fix login",
        body: "second draft",
        labels: ["bug", "ux"],
        attachmentIds: ["a1", "a2"],
        attachmentNames: ["one.png", "two.png"],
      });
      expect(updateNote).toHaveBeenCalledExactlyOnceWith(mine.key, {
        body: "second draft",
        labels: ["bug", "ux"],
        addAttachmentIds: ["a2"],
        addAttachmentNames: ["two.png"],
      });
      expect(await retry(first)).not.toHaveBeenCalled();
    });

    it("still finds the note by the first try's title after the title was edited", async () => {
      const updateNote = vi.fn(async (_key: string, _patch: NoteUpdatePatch) => {});
      const createNote = vi.fn(async () => ({ key: "duplicate" }));
      const outcome = await runNoteSave({
        create: { ...first, title: "Renamed" },
        attempt: { knownKeys: new Set([existing.key]), sent: first },
        listNotes: async () => [{ ...mine, title: "Fix login" }, existing],
        createNote,
        updateNote,
      });
      expect(outcome).toEqual({ kind: "created", key: mine.key });
      expect(createNote).not.toHaveBeenCalled();
    });
  });

  it("leaves the note alone when the body is the one the earlier try sent", async () => {
    const updateNote = vi.fn(async (_key: string, _patch: NoteUpdatePatch) => {});
    const outcome = await runNoteSave({
      create: { ...create, body: "first draft" },
      attempt: { knownKeys: new Set([existing.key]), sent: { ...create, body: "first draft" } },
      listNotes: async () => [mine, existing],
      createNote: async () => ({ key: "duplicate" }),
      updateNote,
    });
    expect(outcome).toEqual({ kind: "created", key: mine.key });
    expect(updateNote).not.toHaveBeenCalled();
  });

  it("keeps the draft open and still owes the edit when saving it fails", async () => {
    const error = new Error("offline");
    const createNote = vi.fn(async () => ({ key: "duplicate" }));
    const attempt = {
      knownKeys: new Set([existing.key]),
      sent: { ...create, body: "first draft" },
    };
    const outcome = await runNoteSave({
      create: { ...create, body: "second draft" },
      attempt,
      listNotes: async () => [mine, existing],
      createNote,
      updateNote: async () => {
        throw error;
      },
    });
    expect(outcome).toEqual({ kind: "failed", error, attempt });
    expect(createNote).not.toHaveBeenCalled();
  });

  it("fails immediately when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("gone"));
    const listNotes = vi.fn(async () => [existing]);
    const outcome = await runNoteSave({
      create,
      attempt: null,
      listNotes,
      updateNote: noUpdate,
      createNote: async () => ({ key: "x" }),
      signal: controller.signal,
    });
    expect(outcome.kind).toBe("failed");
  });
});
