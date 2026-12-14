/** What the dev version's Artifacts page starts with, besides what the example threads make. */
import type { MoorageNoteNode } from "@t3tools/contracts";

interface Uploaded {
  readonly type: "file";
  readonly file: string;
  readonly title: string;
  /** Makes it a Snap. */
  readonly snap?: {
    readonly words: string;
    readonly facts: ReadonlyArray<readonly [name: string, value: string]>;
  };
}
interface Note {
  readonly type: "note";
  readonly title: string;
  /** Its pictures name an example file in `attrs.file`. */
  readonly note: MoorageNoteNode;
}

export type ExampleArtifact = (Uploaded | Note) & {
  readonly project: "wayfarer-app" | "wayfarer-api" | "moorage-next" | "lantern";
  readonly inBin?: true;
};

const text = (words: string): MoorageNoteNode => ({ type: "text", text: words });
const paragraph = (words: string): MoorageNoteNode => ({
  type: "paragraph",
  content: [text(words)],
});
const heading = (words: string): MoorageNoteNode => ({
  type: "heading",
  attrs: { level: 2 },
  content: [text(words)],
});
const task = (words: string, checked: boolean): MoorageNoteNode => ({
  type: "taskItem",
  attrs: { checked },
  content: [paragraph(words)],
});

// In the order they are made: the last one stands at the top of the list.
export const EXAMPLE_ARTIFACTS: ReadonlyArray<ExampleArtifact> = [
  {
    type: "file",
    project: "wayfarer-app",
    file: "trip-map.webp",
    title: "The old trip map",
    inBin: true,
  },
  {
    type: "note",
    project: "wayfarer-app",
    title: "Names for the app",
    note: { type: "doc", content: [paragraph("Wayfarer, Tripline, Days out.")] },
    inBin: true,
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "map-jumps-back.webp",
    title: "The map jumps back",
    snap: {
      words: "I moved the map to day 5. After a second it went back to day 3.",
      facts: [["Page", "Trip map, 900 pixels wide"]],
    },
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "how-sharing-works.md",
    title: "How sharing works",
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "map-service-costs.xlsx",
    title: "What map services cost",
  },
  { type: "file", project: "wayfarer-app", file: "map-licence.pdf", title: "Map licence" },
  {
    type: "file",
    project: "wayfarer-api",
    file: "example-trip.json",
    title: "One trip, as the app keeps it",
  },
  {
    type: "file",
    project: "wayfarer-api",
    file: "shared-trips-per-week.csv",
    title: "Shared trips per week",
  },
  {
    type: "note",
    project: "wayfarer-app",
    title: "What friends asked for",
    note: {
      type: "doc",
      content: [
        paragraph(
          "Most friends open the link on a phone, on the way. Keep the map small and the days on top.",
        ),
        heading("Ask again"),
        {
          type: "taskList",
          content: [
            task("A link that ends by itself", true),
            task("A name before opening?", false),
            task("Save a trip as their own", false),
          ],
        },
        heading("An ended link"),
        paragraph("Two of them did not see that they can ask for a new one."),
        {
          type: "picture",
          attrs: { file: "ended-link.png", alt: "The page of an ended link" },
        },
        { type: "paragraph" },
      ],
    },
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "new-photo.mp3",
    title: "The sound for a new photo",
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "open-shared-trip.webm",
    title: "Opening a shared trip",
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "share-button.png",
    title: "The Share button is cut off",
    snap: {
      words: "The Share button is cut off on my phone.",
      facts: [
        ["Page", "Trip, 390 pixels wide"],
        ["Errors", "1 request failed"],
      ],
    },
  },
  {
    type: "file",
    project: "wayfarer-app",
    file: "share-ideas.html",
    title: "Share page, three ideas",
  },
];
