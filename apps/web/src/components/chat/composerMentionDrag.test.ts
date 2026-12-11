import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";

import { NOTE_DRAG_MIME, type NoteChipRef } from "../../lib/noteContext";
import {
  COMPOSER_MENTION_DRAG_TYPE,
  type ComposerMentionDropHost,
  makeComposerMentionDragHandlers,
} from "./composerMentionDrag.ts";

const makeDragEvent = (options?: {
  mention?: string;
  types?: ReadonlyArray<string>;
  format?: string;
}) => {
  const mention = options?.mention ?? "[index.md](docs/index.md)";
  const format = options?.format ?? COMPOSER_MENTION_DRAG_TYPE;
  const calls: Array<string> = [];
  const event = {
    dataTransfer: {
      types: options?.types ?? [format, "text/plain"],
      getData: (requested: string) => (requested === format ? mention : ""),
      dropEffect: "none",
    },
    nativeEvent: {
      stopPropagation: () => void calls.push("nativeStopPropagation"),
    },
    preventDefault: () => void calls.push("preventDefault"),
    stopPropagation: () => void calls.push("stopPropagation"),
  };
  return { event, calls };
};

const makeHost = (insertResult = true) => {
  const log: Array<string> = [];
  const host: ComposerMentionDropHost = {
    insertMentionAtEnd: (text) => {
      log.push(`insert:${text}`);
      return insertResult;
    },
    insertPullRequestAtEnd: (pullRequest) => {
      log.push(`pr:${pullRequest.number}`);
      return insertResult;
    },
    setDragActive: (active) => void log.push(`active:${active}`),
    onInsertRejected: () => void log.push("rejected"),
  };
  return { host, log };
};

const makeNoteHost = (accept = true) => {
  const { host, log } = makeHost();
  const notes: Array<NoteChipRef> = [];
  const noteHost: ComposerMentionDropHost = {
    ...host,
    onNote: (note) => {
      notes.push(note);
      return accept;
    },
  };
  return { host: noteHost, log, notes };
};

const draggedNote = {
  environmentId: "local",
  projectId: "project-1",
  tracker: "notes",
  host: "notes",
  scope: "notes",
  key: "2026-12-01-abc12345",
  title: "Flaky login",
};

describe("makeComposerMentionDragHandlers", () => {
  it("leaves drags without the mention payload alone", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent({ types: ["Files"] });
    handlers.onDragEnter(event);
    handlers.onDragOver(event);
    handlers.onDrop(event);
    expect(calls).toEqual([]);
    expect(log).toEqual([]);
  });
<<<<<<< HEAD

  it("stops the native event too, not just the synthetic one", () => {
    const { host } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent();
    handlers.onDrop(event);
    expect(calls).toContain("preventDefault");
    expect(calls).toContain("stopPropagation");
    expect(calls).toContain("nativeStopPropagation");
  });

  it('answers dragover with the "move" effect the tree allows', () => {
    const { host } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event } = makeDragEvent();
    handlers.onDragOver(event);
    expect(event.dataTransfer.dropEffect).toBe("move");
  });

  it("attaches a dragged note to the composer", () => {
    const { host, log, notes } = makeNoteHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent({
      format: NOTE_DRAG_MIME,
      mention: JSON.stringify(draggedNote),
    });
    handlers.onDrop(event);
    expect(notes).toEqual([
      {
        ...draggedNote,
        environmentId: EnvironmentId.make("local"),
        projectId: ProjectId.make("project-1"),
      },
    ]);
    expect(log).toEqual(["active:false"]);
    expect(calls).toContain("preventDefault");
  });

  it("tells the user when the composer refuses a dragged note", () => {
    const { host, log } = makeNoteHost(false);
    const handlers = makeComposerMentionDragHandlers(host);
    const { event } = makeDragEvent({
      format: NOTE_DRAG_MIME,
      mention: JSON.stringify(draggedNote),
    });
    handlers.onDrop(event);
    expect(log).toEqual(["active:false", "rejected"]);
  });

  it.each([
    { name: "not JSON", mention: "{not json" },
    { name: "another tracker", mention: JSON.stringify({ ...draggedNote, tracker: "github" }) },
    { name: "no key", mention: JSON.stringify({ ...draggedNote, key: undefined }) },
    { name: "a blank title", mention: JSON.stringify({ ...draggedNote, title: "  " }) },
  ])("drops a note payload with $name without attaching anything", ({ mention }) => {
    const { host, log, notes } = makeNoteHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event } = makeDragEvent({ format: NOTE_DRAG_MIME, mention });
    handlers.onDrop(event);
    expect(notes).toEqual([]);
    expect(log).toEqual(["active:false"]);
  });

  it("leaves note drags to the editor when the composer cannot take notes", () => {
    const { host, log } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent({
      format: NOTE_DRAG_MIME,
      mention: JSON.stringify(draggedNote),
    });
    handlers.onDragEnter(event);
    handlers.onDrop(event);
    expect(calls).toEqual([]);
    expect(log).toEqual([]);
  });
||||||| 163c174803

  it("stops the native event too, not just the synthetic one", () => {
    const { host } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event, calls } = makeDragEvent();
    handlers.onDrop(event);
    expect(calls).toContain("preventDefault");
    expect(calls).toContain("stopPropagation");
    expect(calls).toContain("nativeStopPropagation");
  });

  it('answers dragover with the "move" effect the tree allows', () => {
    const { host } = makeHost();
    const handlers = makeComposerMentionDragHandlers(host);
    const { event } = makeDragEvent();
    handlers.onDragOver(event);
    expect(event.dataTransfer.dropEffect).toBe("move");
  });
=======
>>>>>>> 48308f146c
});
