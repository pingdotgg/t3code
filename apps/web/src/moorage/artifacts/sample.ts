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
export const ALL_ICON = LayersIcon;

export type Scene = "trip" | "phone" | "map" | "ended" | "share" | "table" | "text" | "pdf";
export interface Artifact {
  readonly number: number;
  readonly kind: Kind;
  readonly title: string;
  readonly scene: Scene;
  readonly thread?: string;
  readonly item?: { number: number; title: string; line?: number };
  readonly by: string;
  readonly size: string;
  readonly age: string;
  readonly running?: boolean;
}

const SHARE = {
  number: 128,
  title: "A trip can be shared with a link that stops working by itself",
};
const THREAD = "Share links that end";

export const ARTIFACTS: ReadonlyArray<Artifact> = [
  {
    number: 312,
    kind: "website",
    title: "Trip map prototype",
    scene: "map",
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
    scene: "share",
    thread: THREAD,
    item: SHARE,
    by: "Claude",
    size: "84 KB",
    age: "2h",
  },
  {
    number: 310,
    kind: "picture",
    title: "An ended link on a phone",
    scene: "ended",
    thread: THREAD,
    item: { ...SHARE, line: 2 },
    by: "Claude",
    size: "240 KB",
    age: "2h",
  },
  {
    number: 309,
    kind: "snap",
    title: "The Share button is cut off",
    scene: "phone",
    by: "Robin",
    size: "310 KB",
    age: "3h",
  },
  {
    number: 308,
    kind: "video",
    title: "Opening a shared trip",
    scene: "trip",
    thread: THREAD,
    item: { ...SHARE, line: 1 },
    by: "Claude",
    size: "0:42",
    age: "5h",
  },
  {
    number: 306,
    kind: "note",
    title: "What friends asked for",
    scene: "text",
    by: "Robin",
    size: "1 page",
    age: "1d",
  },
  {
    number: 305,
    kind: "data",
    title: "Shared trips per week.csv",
    scene: "table",
    thread: "Count shared trips",
    by: "Codex",
    size: "12 KB",
    age: "1d",
  },
  {
    number: 303,
    kind: "picture",
    title: "The trip page on a tablet",
    scene: "trip",
    thread: "The trip page on a tablet",
    by: "Codex",
    size: "410 KB",
    age: "2d",
  },
  {
    number: 302,
    kind: "website",
    title: "Wayfarer guide",
    scene: "text",
    thread: "Write the guide",
    by: "Claude",
    size: "61 files",
    age: "3d",
  },
  {
    number: 301,
    kind: "document",
    title: "Map licence.pdf",
    scene: "pdf",
    by: "Robin",
    size: "1.2 MB",
    age: "4d",
  },
  {
    number: 298,
    kind: "snap",
    title: "The map jumps back",
    scene: "map",
    by: "Sam",
    size: "280 KB",
    age: "5d",
  },
  {
    number: 296,
    kind: "page",
    title: "Where the photos go",
    scene: "share",
    thread: "Photos stored twice",
    by: "Codex",
    size: "51 KB",
    age: "6d",
  },
];

export const inThread = ARTIFACTS.filter((entry) => entry.thread === THREAD);
export const showing = (show: Show, query = "") =>
  ARTIFACTS.filter(
    (entry) =>
      (show === "all" || entry.kind === show) &&
      `${entry.number} ${entry.title} ${entry.thread ?? ""}`
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
