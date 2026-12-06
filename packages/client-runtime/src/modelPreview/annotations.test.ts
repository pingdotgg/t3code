import { describe, expect, it } from "vite-plus/test";

import {
  formatModelNotes,
  formatModelViewHash,
  markModelNotesStale,
  modelAnnotationTarget,
  modelAnnotationUrl,
  modelNotesFit,
  modelViewFromHref,
  modelViewHref,
  parseModelNotes,
  parseModelViewHash,
  type ModelNote,
} from "./annotations.ts";

const view = {
  position: [0.1234567891, -2.5, 1e-7],
  target: [0, 0.333333333, -12],
} as const;

const note = (number: number, text: string, stale = false): ModelNote => ({
  id: `note-${number}`,
  number,
  text,
  point: [0.0123456, 1, -2.5],
  normal: [0, 1, 0],
  stale,
});

describe("model camera links", () => {
  it("reads back the exact camera it was given", () => {
    expect(parseModelViewHash(formatModelViewHash(view))).toEqual(view);
    const orbited = {
      position: [Math.PI * 13.7, -Math.E / 3, 0.1 + 0.2],
      target: [Number.MIN_VALUE, -1e21, 2 ** 53 + 2],
    } as const;
    expect(parseModelViewHash(formatModelViewHash(orbited))).toEqual(orbited);
  });

  it.each([
    "#view=1,2,3",
    "#view=1,2,3,4,5,x",
    "#view=1,2,3,1,2,3",
    "#view=1,,3,4,5,6",
    "#L12",
    "",
  ])("rejects %j", (hash) => {
    expect(parseModelViewHash(hash)).toBeNull();
  });

  it.each([
    "assets/mount_bracket.glb",
    "out/bracket#2.glb",
    "report.pdf#page=2.glb",
    "page.html?x=1.stl",
    "docs/My File (draft).obj",
    "R&D/a,b;c.3mf",
    "100%.gltf",
    "C#/part.stl",
    "../shared/part.glb",
    "/abs/part.glb",
  ])("opens %j at its saved camera", (path) => {
    const href = modelViewHref(path, view);
    expect(modelViewFromHref(href)).toEqual({ path, view });
  });

  it("ignores a camera on a file that is not a model", () => {
    expect(modelViewFromHref(modelViewHref("docs/page.html", view))).toBeNull();
    expect(modelViewFromHref("assets/part.glb#L3")).toBeNull();
  });

  it("names workspace models by link and attachments by name", () => {
    const workspace = modelAnnotationUrl({ name: "b.glb", path: "a/b.glb", view });
    expect(modelAnnotationTarget(workspace)).toMatchObject({ path: "a/b.glb", name: "b.glb" });
    const attachment = modelAnnotationUrl({ name: "scan #2.stl", path: null, view });
    expect(modelAnnotationTarget(attachment)).toEqual({
      path: null,
      name: "scan #2.stl",
      view: null,
    });
    expect(modelAnnotationTarget("https://example.com/#view=1,2,3,0,0,0")).toBeNull();
  });
});

describe("model notes", () => {
  it("reads back the numbered lines it writes, stale or not", () => {
    const notes = [note(1, "Lift the clamp (block) 3 mm"), note(3, "Chamfer\nthe arm end", true)];
    const text = formatModelNotes(notes);
    expect(text).toBe(
      "1. Lift the clamp (block) 3 mm (at model point 0.01235, 1, -2.5)\n" +
        "3. Chamfer the arm end (stale: placed on an earlier version of the model; the point may have moved)",
    );
    expect(parseModelNotes(text)).toEqual([
      { number: 1, text: "Lift the clamp (block) 3 mm", stale: false },
      { number: 3, text: "Chamfer the arm end", stale: true },
    ]);
    expect(parseModelNotes("")).toEqual([]);
    expect(parseModelNotes("Check the header")).toBeNull();
  });

  it("keeps whole rows within the message limit and shows the complete rows of a cut comment", () => {
    const long = Array.from({ length: 40 }, (_, index) => note(index + 1, "x".repeat(900)));
    const text = formatModelNotes(long);
    expect(text.length).toBeLessThanOrEqual(8_000);
    const rows = parseModelNotes(text);
    expect(rows?.length).toBeGreaterThan(1);
    expect(rows?.every((row) => row.text === "x".repeat(500))).toBe(true);

    const cut = formatModelNotes([note(1, "Lift"), note(2, "Move")]).slice(0, -20);
    expect(parseModelNotes(cut)).toEqual([{ number: 1, text: "Lift", stale: false }]);
  });

  it("accepts only notes that all reach the agent, live or stale", () => {
    const notes = Array.from({ length: 13 }, (_, index) => note(index + 1, "x".repeat(500)));
    expect(modelNotesFit(notes)).toBe(true);
    // Every row survives even once the file changes and each carries the longer stale label.
    const stale = markModelNotesStale(notes);
    expect(parseModelNotes(formatModelNotes(stale))).toHaveLength(13);
    expect(modelNotesFit([...notes, note(14, "x".repeat(500))])).toBe(false);
    const short = [...notes, note(14, "Move this hole 4 mm inward")];
    expect(modelNotesFit(short)).toBe(true);
    expect(parseModelNotes(formatModelNotes(markModelNotesStale(short)))).toHaveLength(14);
  });

  it("keeps stale notes' text when the file changes", () => {
    const stale = markModelNotesStale([note(1, "a"), note(2, "b", true)]);
    expect(stale.map((entry) => [entry.text, entry.stale])).toEqual([
      ["a", true],
      ["b", true],
    ]);
  });
});
