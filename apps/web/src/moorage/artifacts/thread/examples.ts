/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import type { RunId } from "@t3tools/contracts";

import { ARTIFACTS, inThread, type Artifact, type Scene } from "../sample";
import type { ThreadArtifact } from "./threadArtifacts";

const PICTURES: ReadonlyArray<readonly [title: string, scene: Scene]> = [
  ["The trip page with a long name", "trip"],
  ["The map with twelve stops", "map"],
  ["The Share button on a phone", "phone"],
  ["The share page in the dark", "share"],
  ["An ended link on a tablet", "ended"],
  ["The list of shared trips", "table"],
  ["The map zoomed in", "map"],
  ["The trip page without photos", "trip"],
  ["Choosing the last day", "phone"],
  ["The share page with a date", "share"],
];

const picture = ARTIFACTS.find((entry) => entry.kind === "picture")!;
const paper = ARTIFACTS.find((entry) => entry.kind === "document")!;

const made: ReadonlyArray<Artifact> = [
  ...PICTURES.map(([title, scene], index) => ({
    ...picture,
    number: 330 - index,
    title,
    scene,
    age: "1h",
  })),
  { ...paper, number: 320, title: "What a link may show.pdf", by: "Claude", age: "1h" },
];

// What each finished reply made: a few, then many, then one, so every layout can be looked at.
const REPLIES: ReadonlyArray<ReadonlyArray<Artifact>> = [inThread, made.slice(1), made.slice(0, 1)];

/** The example items, newest first, with each one under one of the thread's replies. */
export function exampleArtifacts(runs: ReadonlyArray<RunId>): ReadonlyArray<ThreadArtifact> {
  return REPLIES.flatMap((items, reply) =>
    items.map((artifact): ThreadArtifact => ({
      ...artifact,
      key: String(artifact.number),
      runId: runs[reply] ?? null,
      drawn: false,
    })),
  ).toSorted((a, b) => b.number - a.number);
}
