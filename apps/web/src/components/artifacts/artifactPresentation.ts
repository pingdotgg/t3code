import type { ArtifactKind } from "@t3tools/shared/artifacts";
import { msg, type Msg } from "gt-react";
import {
  FileIcon,
  FileTextIcon,
  FilmIcon,
  ImageIcon,
  LayoutTemplateIcon,
  type LucideIcon,
  Music2Icon,
  PresentationIcon,
  SheetIcon,
  WorkflowIcon,
} from "lucide-react";

export const ARTIFACT_KIND_LABELS: Readonly<Record<ArtifactKind, string | Msg>> = {
  document: msg("Document"),
  page: msg({ context: "a web page an agent made" })`Page`,
  slides: msg("Slides"),
  spreadsheet: msg("Spreadsheet"),
  pdf: msg("PDF"),
  image: msg("Image"),
  video: msg("Video"),
  audio: msg("Audio"),
  diagram: msg("Diagram"),
  file: msg("File"),
};

export const ARTIFACT_KIND_ICONS: Readonly<Record<ArtifactKind, LucideIcon>> = {
  document: FileTextIcon,
  page: LayoutTemplateIcon,
  slides: PresentationIcon,
  spreadsheet: SheetIcon,
  pdf: FileTextIcon,
  image: ImageIcon,
  video: FilmIcon,
  audio: Music2Icon,
  diagram: WorkflowIcon,
  file: FileIcon,
};
