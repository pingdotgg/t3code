/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import type {
  EnvironmentId,
  MoorageArtifactKind,
  MoorageArtifactSummary,
  MoorageNoteNode,
} from "@t3tools/contracts";
import {
  AppWindowIcon,
  CameraIcon,
  GlobeIcon,
  FileTextIcon,
  ImageIcon,
  LayersIcon,
  NotebookPenIcon,
  Table2Icon,
  Trash2Icon,
  VideoIcon,
  Volume2Icon,
  type LucideIcon,
} from "lucide-react";

export type Kind = MoorageArtifactKind;
/** What the list is narrowed to. The bin is a list of its own. */
export type Show = "all" | Kind | "bin";

export type Artifact = MoorageArtifactSummary;

/** An artifact with the server that keeps it, for what can come from more than one. */
export interface ArtifactAt {
  readonly environmentId: EnvironmentId;
  readonly artifact: Artifact;
}

const KINDS: Record<MoorageArtifactKind, { label: string; many: string; icon: LucideIcon }> = {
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
  { title: "Removed", kinds: ["bin"] },
] as const satisfies ReadonlyArray<{ title: string; kinds: ReadonlyArray<Show> }>;

export const showLook = (show: Show) =>
  show === "all"
    ? { many: "All", icon: LayersIcon }
    : show === "bin"
      ? { many: "Bin", icon: Trash2Icon }
      : KINDS[show];

/** What an address asks for; undefined for everything and for anything it can't ask for. */
export const readShow = (raw: unknown): Exclude<Show, "all"> | undefined =>
  raw === "bin" || (typeof raw === "string" && Object.hasOwn(KINDS, raw))
    ? (raw as Kind | "bin")
    : undefined;

/** Only the server's own pages report their height and take the app's colours. */
export const isDrawnPage = ({
  kind,
  madeBy,
  attachmentId,
  messageId,
}: Pick<Artifact, "kind" | "madeBy" | "attachmentId" | "messageId">) =>
  kind === "page" && madeBy.type === "agent" && attachmentId !== null && messageId === null;

export const isPicture = ({ kind }: Pick<Artifact, "kind">) =>
  kind === "picture" || kind === "snap";

/** A website runs from its files and has no one file a message could take along. */
export const isSendable = ({ kind }: Pick<Artifact, "kind">) => kind !== "website";

export function sizeOf({ file, noteWordCount }: Artifact) {
  if (file) return formatAttachmentSize(file.sizeBytes, undefined, undefined);
  return noteWordCount === null ? "" : `${noteWordCount} ${noteWordCount === 1 ? "word" : "words"}`;
}

/** Where it came from, as a list says it. */
export const madeIn = ({ thread, madeBy }: Artifact) =>
  thread ? (thread.title ?? "A thread") : madeBy.type === "person" ? "Added by hand" : "";

export const EMPTY_NOTE: MoorageNoteNode = { type: "doc", content: [{ type: "paragraph" }] };
export const NEW_NOTE = "New note";
