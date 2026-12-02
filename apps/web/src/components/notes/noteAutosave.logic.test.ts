import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createNoteAutosave,
  notePatch,
  type NoteFields,
  type NotePatch,
} from "./noteAutosave.logic";

const saved: NoteFields = {
  title: "Ship the release notes",
  body: "Draft the summary.",
  repository: "mayberuk/rucode",
  labels: ["release"],
};

function setup(save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>()) {
  save.mockResolvedValue(undefined);
  const autosave = createNoteAutosave({ initial: saved, save, deadlineMs: 30_000 });
  return { autosave, save };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("notePatch", () => {
  it("is null when nothing changed", () => {
    expect(notePatch(saved, saved)).toBeNull();
  });

  it("carries only the fields that changed", () => {
    expect(notePatch(saved, { ...saved, body: "Draft the summary. Add links." })).toEqual({
      body: "Draft the summary. Add links.",
    });
    expect(notePatch(saved, { ...saved, labels: ["release", "docs"] })).toEqual({
      labels: ["release", "docs"],
    });
  });

  it("never carries a blank title, and trims one that has words", () => {
    expect(notePatch(saved, { ...saved, title: "   " })).toBeNull();
    expect(notePatch(saved, { ...saved, title: "" })).toBeNull();
    expect(notePatch(saved, { ...saved, title: "  Ship it  " })).toEqual({ title: "Ship it" });
    expect(notePatch(saved, { ...saved, title: " Ship the release notes " })).toBeNull();
  });

  it("clears a repository emptied to whitespace and trims a typed one", () => {
    expect(notePatch(saved, { ...saved, repository: "  " })).toEqual({ repository: null });
    expect(notePatch(saved, { ...saved, repository: " acme/widgets " })).toEqual({
      repository: "acme/widgets",
    });
  });
});

describe("createNoteAutosave", () => {
  it("sends one save with only the changed field 800 ms after the last keystroke", async () => {
    const { autosave, save } = setup();
    autosave.edit({ body: "D" });
    await vi.advanceTimersByTimeAsync(500);
    autosave.edit({ body: "Do" });
    await vi.advanceTimersByTimeAsync(799);
    expect(save).not.toHaveBeenCalled();
    expect(autosave.getSnapshot().status).toBe("saving");

    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toEqual({ body: "Do" });
    expect(autosave.getSnapshot().status).toBe("saved");
  });

  it("saves at once on flush, without waiting for the pause", async () => {
    const { autosave, save } = setup();
    autosave.edit({ title: "Ship the notes" });
    autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      { title: "Ship the notes" },
      expect.any(AbortSignal),
    );

    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledOnce();
  });

  it("does not send a cleared title and marks it invalid", async () => {
    const { autosave, save } = setup();
    autosave.edit({ title: "  " });
    expect(autosave.getSnapshot().titleInvalid).toBe(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(save).not.toHaveBeenCalled();

    autosave.edit({ body: "Only the body" });
    await vi.advanceTimersByTimeAsync(800);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      { body: "Only the body" },
      expect.any(AbortSignal),
    );
    expect(autosave.getSnapshot().draft.title).toBe("  ");
  });

  it("keeps the edit after a refusal and sends it again on retry", async () => {
    const { autosave, save } = setup();
    save.mockRejectedValueOnce(new Error("disk full"));
    autosave.edit({ body: "Kept" });
    await vi.advanceTimersByTimeAsync(800);
    expect(autosave.getSnapshot()).toMatchObject({ status: "failed", draft: { body: "Kept" } });

    autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toEqual({ body: "Kept" });
    expect(autosave.getSnapshot().status).toBe("saved");
  });

  it("fails a save that gets no answer by the deadline and aborts it", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const { autosave } = setup(save);
    save.mockReturnValueOnce(new Promise(() => {}));
    autosave.edit({ body: "Slow" });
    await vi.advanceTimersByTimeAsync(800);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(autosave.getSnapshot().status).toBe("saving");

    await vi.advanceTimersByTimeAsync(1);
    expect(autosave.getSnapshot().status).toBe("failed");
    expect(save.mock.calls[0]![1].aborted).toBe(true);
  });

  it("says whether a save was refused or timed out, and neither once it succeeds", async () => {
    const { autosave, save } = setup();
    save.mockRejectedValueOnce(new Error("disk full"));
    autosave.edit({ body: "Kept" });
    await vi.advanceTimersByTimeAsync(800);
    expect(autosave.getSnapshot().failure).toBe("refused");

    save.mockReturnValueOnce(new Promise(() => {}));
    autosave.flush();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(autosave.getSnapshot().failure).toBe("timed-out");

    autosave.flush();
    await vi.advanceTimersByTimeAsync(0);
    expect(autosave.getSnapshot().failure).toBeNull();
  });

  it("reports a failed save to the leaving handler with the patch it held", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const onLeaveFailure = vi.fn();
    const autosave = createNoteAutosave({ initial: saved, save, onLeaveFailure });
    const error = new Error("offline");
    save.mockRejectedValueOnce(error);
    autosave.edit({ body: "Edited", labels: ["docs"] });
    autosave.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(onLeaveFailure).toHaveBeenCalledExactlyOnceWith(
      { body: "Edited", labels: ["docs"] },
      error,
    );
  });

  it("reports a deadline as an undefined error, and a save in flight once, with its queued edit", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const onLeaveFailure = vi.fn();
    const autosave = createNoteAutosave({
      initial: saved,
      save,
      onLeaveFailure,
      deadlineMs: 1_000,
    });
    save.mockReturnValue(new Promise(() => {}));
    autosave.edit({ body: "First" }, { immediate: true });
    autosave.edit({ title: "Second" });
    autosave.leave();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onLeaveFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onLeaveFailure).toHaveBeenCalledExactlyOnceWith(
      { body: "First", title: "Second" },
      undefined,
    );
  });

  it("does not report a failure to the leaving handler while the pane stays", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const onLeaveFailure = vi.fn();
    const autosave = createNoteAutosave({ initial: saved, save, onLeaveFailure });
    save.mockRejectedValueOnce(new Error("offline"));
    autosave.edit({ body: "Edited" }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(autosave.getSnapshot().status).toBe("failed");
    expect(onLeaveFailure).not.toHaveBeenCalled();
  });

  it("does not report a save that succeeds on the way out", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const onLeaveFailure = vi.fn();
    const autosave = createNoteAutosave({ initial: saved, save, onLeaveFailure });
    save.mockResolvedValue(undefined);
    autosave.edit({ body: "Edited" });
    autosave.leave();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledOnce();
    expect(onLeaveFailure).not.toHaveBeenCalled();
  });

  it("sends an immediate edit at once", async () => {
    const { autosave, save } = setup();
    autosave.edit({ labels: ["release", "docs"] }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledExactlyOnceWith(
      { labels: ["release", "docs"] },
      expect.any(AbortSignal),
    );
  });

  it("sends an edit made during a save after it, carrying only what is still unsaved", async () => {
    const save = vi.fn<(patch: NotePatch, signal: AbortSignal) => Promise<void>>();
    const { autosave } = setup(save);
    const first = Promise.withResolvers<void>();
    save.mockReturnValueOnce(first.promise);
    autosave.edit({ body: "First" }, { immediate: true });
    autosave.edit({ repository: "acme/widgets" }, { immediate: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledOnce();

    first.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]![0]).toEqual({ repository: "acme/widgets" });
  });

  it("takes a newer read only while nothing is unsaved", async () => {
    const { autosave } = setup();
    autosave.adopt({ ...saved, body: "Changed elsewhere" });
    expect(autosave.getSnapshot().draft.body).toBe("Changed elsewhere");

    autosave.edit({ body: "Typing" });
    autosave.adopt({ ...saved, body: "Changed again" });
    expect(autosave.getSnapshot().draft.body).toBe("Typing");
  });
});
