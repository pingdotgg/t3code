/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { RunId } from "@t3tools/contracts";

import { ARTIFACTS, inThread, type Artifact } from "../sample";
import { fromLibrary, type ThreadArtifact } from "./threadArtifacts";

const PICTURES = [
  ["The trip page with a long name", "trip-on-tablet.webp", "image/webp"],
  ["The map with twelve stops", "map-jumps-back.webp", "image/webp"],
  ["The Share button on a phone", "share-button.png", "image/png"],
  ["An ended link in the dark", "ended-link.png", "image/png"],
  ["The trip page on a small tablet", "trip-on-tablet.webp", "image/webp"],
  ["The map zoomed in", "map-jumps-back.webp", "image/webp"],
  ["The trip page without photos", "trip-on-tablet.webp", "image/webp"],
  ["The Share button on a wide phone", "share-button.png", "image/png"],
  ["The map after a reload", "map-jumps-back.webp", "image/webp"],
  ["An ended link on a tablet", "ended-link.png", "image/png"],
] as const;

const { item: _line, ...picture } = ARTIFACTS.find((entry) => entry.kind === "picture")!;
const paper = ARTIFACTS.find((entry) => entry.kind === "document")!;

const made: ReadonlyArray<Artifact> = [
  ...PICTURES.map(([title, name, mimeType], index) => ({
    ...picture,
    number: 290 - index,
    title,
    age: "7d",
    file: { name, mimeType, bytes: 0 },
    size: "",
  })),
  { ...paper, number: 280, title: "What a link may show", by: "Claude", age: "7d" },
];

// What each finished reply made: a few, then many, then one, so every layout can be looked at.
const REPLIES: ReadonlyArray<ReadonlyArray<Artifact>> = [inThread, made.slice(1), made.slice(0, 1)];

/** The example items, newest first, with each one under one of the thread's replies. */
export function exampleArtifacts(runs: ReadonlyArray<RunId>): ReadonlyArray<ThreadArtifact> {
  return REPLIES.flatMap((items, reply) =>
    items.map((artifact) => ({ ...fromLibrary(artifact), runId: runs[reply] ?? null })),
  ).toSorted((a, b) => b.number - a.number);
}
