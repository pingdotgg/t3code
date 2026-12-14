/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import {
  AppWindowIcon,
  CameraIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  LayersIcon,
  NotebookPenIcon,
  Table2Icon,
  VideoIcon,
  Volume2Icon,
  type LucideIcon,
} from "lucide-react";

export type Kind = "page" | "website" | "picture" | "video" | "document" | "data" | "snap" | "note";
export type Show = "all" | Kind;

export const KINDS: Record<Kind, { label: string; many: string; icon: LucideIcon }> = {
  page: { label: "Page", many: "Pages", icon: AppWindowIcon },
  website: { label: "Website", many: "Websites", icon: GlobeIcon },
  picture: { label: "Picture", many: "Pictures", icon: ImageIcon },
  video: { label: "Video", many: "Video and sound", icon: VideoIcon },
  document: { label: "Document", many: "Documents", icon: FileTextIcon },
  data: { label: "Data", many: "Data", icon: Table2Icon },
  snap: { label: "Snap", many: "Snaps", icon: CameraIcon },
  note: { label: "Note", many: "Notes", icon: NotebookPenIcon },
};

/** How one artifact is named. A video and a sound share a place in the list, not a name. */
export const lookOf = ({ kind, file }: Pick<Artifact, "kind" | "file">) =>
  kind === "video" && file?.mimeType.startsWith("audio/")
    ? { label: "Sound", icon: Volume2Icon }
    : KINDS[kind];

export const labelOf = (artifact: Pick<Artifact, "kind" | "file">) => lookOf(artifact).label;

/** What the page can be narrowed to, as it stands on the left. */
export const SHOW_GROUPS = [
  { title: "Show", kinds: ["all", "page", "website", "picture", "video", "document", "data"] },
  { title: "Made by people", kinds: ["snap", "note"] },
] as const satisfies ReadonlyArray<{ title: string; kinds: ReadonlyArray<Show> }>;

export const showLook = (show: Show) =>
  show === "all" ? { many: "All", icon: LayersIcon } : KINDS[show];

export const readKind = (raw: unknown): Kind | undefined =>
  typeof raw === "string" && Object.hasOwn(KINDS, raw) ? (raw as Kind) : undefined;

/** A note's text, as the editor keeps it. */
export interface NoteNode {
  type?: string;
  attrs?: Record<string, unknown> | undefined;
  content?: NoteNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

export interface ArtifactFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: number;
  /** Kept in this browser under this key. Without one it is an example file. */
  readonly key?: string;
}

export interface Artifact {
  readonly number: number;
  readonly kind: Kind;
  readonly title: string;
  readonly thread?: string;
  readonly item?: { number: number; line?: number };
  readonly by: string;
  readonly size: string;
  readonly age: string;
  /** Only a website that needs a program has this: without it, it just opens. */
  readonly running?: boolean;
  /** The Project it belongs to, by slug. */
  readonly project?: string;
  readonly file?: ArtifactFile;
  /** What its maker wrote beside it, such as what is wrong on a Snap. */
  readonly words?: string;
  readonly facts?: ReadonlyArray<readonly [name: string, value: string]>;
  readonly note?: NoteNode;
}

const SAMPLE_PROJECT = "wayfarer-app";
export const projectOf = (artifact: Artifact) => artifact.project ?? SAMPLE_PROJECT;

const THREAD = "Share links that end";

const text = (words: string): NoteNode => ({ type: "text", text: words });
const paragraph = (words: string): NoteNode => ({ type: "paragraph", content: [text(words)] });
const task = (words: string, checked: boolean): NoteNode => ({
  type: "taskItem",
  attrs: { checked },
  content: [paragraph(words)],
});

const FRIENDS: NoteNode = {
  type: "doc",
  content: [
    paragraph(
      "Most friends open the link on a phone, on the way. Keep the map small and the days on top.",
    ),
    { type: "heading", attrs: { level: 2 }, content: [text("Ask again")] },
    {
      type: "taskList",
      content: [
        task("A link that ends by itself", true),
        task("A name before opening?", false),
        task("Save a trip as their own", false),
      ],
    },
    { type: "heading", attrs: { level: 2 }, content: [text("An ended link")] },
    paragraph("Two of them did not see that they can ask for a new one."),
    { type: "picture", attrs: { file: "ended-link.png", alt: "The page of an ended link" } },
    { type: "paragraph" },
  ],
};

export const ARTIFACTS: ReadonlyArray<Artifact> = [
  {
    number: 312,
    kind: "website",
    title: "Trip map prototype",
    thread: "Try a bigger map",
    by: "Claude",
    size: "38 files",
    age: "1h",
    running: true,
  },
  {
    number: 311,
    kind: "page",
    title: "Share page, three ideas",
    thread: THREAD,
    item: { number: 128 },
    by: "Claude",
    size: "4 KB",
    age: "2h",
    file: { name: "share-ideas.html", mimeType: "text/html", bytes: 3628 },
  },
  {
    number: 310,
    kind: "picture",
    title: "An ended link on a phone",
    thread: THREAD,
    item: { number: 128, line: 2 },
    by: "Claude",
    size: "17 KB",
    age: "2h",
    file: { name: "ended-link.png", mimeType: "image/png", bytes: 16_644 },
  },
  {
    number: 309,
    kind: "snap",
    title: "The Share button is cut off",
    by: "Robin",
    size: "39 KB",
    age: "3h",
    file: { name: "share-button.png", mimeType: "image/png", bytes: 38_622 },
    words: "The Share button is cut off on my phone.",
    facts: [
      ["Page", "Trip, 390 pixels wide"],
      ["Errors", "1 request failed"],
    ],
  },
  {
    number: 308,
    kind: "video",
    title: "Opening a shared trip",
    thread: THREAD,
    item: { number: 128, line: 1 },
    by: "Claude",
    size: "0:06",
    age: "5h",
    file: { name: "open-shared-trip.webm", mimeType: "video/webm", bytes: 40_515 },
  },
  {
    number: 307,
    kind: "video",
    title: "The sound for a new photo",
    thread: "A sound for new photos",
    by: "Codex",
    size: "0:01",
    age: "7h",
    file: { name: "new-photo.mp3", mimeType: "audio/mpeg", bytes: 10_492 },
  },
  {
    number: 306,
    kind: "note",
    title: "What friends asked for",
    by: "Robin",
    size: "47 words",
    age: "1d",
    note: FRIENDS,
  },
  {
    number: 305,
    kind: "data",
    title: "Shared trips per week",
    thread: "Count shared trips",
    by: "Codex",
    size: "1 KB",
    age: "1d",
    file: { name: "shared-trips-per-week.csv", mimeType: "text/csv", bytes: 585 },
  },
  {
    number: 304,
    kind: "data",
    title: "One trip, as the app keeps it",
    thread: "Count shared trips",
    by: "Codex",
    size: "1 KB",
    age: "1d",
    file: { name: "example-trip.json", mimeType: "application/json", bytes: 674 },
  },
  {
    number: 303,
    kind: "picture",
    title: "The trip page on a tablet",
    thread: "The trip page on a tablet",
    by: "Codex",
    size: "36 KB",
    age: "2d",
    file: { name: "trip-on-tablet.webp", mimeType: "image/webp", bytes: 35_962 },
  },
  {
    number: 302,
    kind: "website",
    title: "Wayfarer guide",
    thread: "Write the guide",
    by: "Claude",
    size: "6 files",
    age: "3d",
  },
  {
    number: 301,
    kind: "document",
    title: "Map licence",
    by: "Robin",
    size: "20 KB",
    age: "4d",
    file: { name: "map-licence.pdf", mimeType: "application/pdf", bytes: 19_893 },
  },
  {
    number: 300,
    kind: "data",
    title: "What map services cost",
    by: "Sam",
    size: "2 KB",
    age: "4d",
    file: {
      name: "map-service-costs.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      bytes: 2237,
    },
  },
  {
    number: 299,
    kind: "document",
    title: "How sharing works",
    thread: "Write the guide",
    by: "Claude",
    size: "1 KB",
    age: "5d",
    file: { name: "how-sharing-works.md", mimeType: "text/markdown", bytes: 800 },
  },
  {
    number: 298,
    kind: "snap",
    title: "The map jumps back",
    by: "Sam",
    size: "18 KB",
    age: "5d",
    file: { name: "map-jumps-back.webp", mimeType: "image/webp", bytes: 17_854 },
    words: "I moved the map to day 5. After a second it went back to day 3.",
    facts: [["Page", "Trip map, 900 pixels wide"]],
  },
  {
    number: 296,
    kind: "page",
    title: "Where the photos go",
    thread: "Photos stored twice",
    by: "Codex",
    size: "2 KB",
    age: "6d",
    file: { name: "photo-path.html", mimeType: "text/html", bytes: 2387 },
  },
];

export const inThread = ARTIFACTS.filter((entry) => entry.thread === THREAD);

export function filterArtifacts(all: ReadonlyArray<Artifact>, show: Show, query = "") {
  const needle = query.trim().toLowerCase();
  return all.filter(
    (entry) =>
      (show === "all" || entry.kind === show) &&
      (needle === "" ||
        `${entry.number} ${entry.title} ${entry.thread ?? ""}`.toLowerCase().includes(needle)),
  );
}
