import {
  File as FileIcon,
  Image as ImageIcon,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Server,
  Terminal,
} from "lucide";
import { msg, type M } from "gt-i18n";

import type { FileRef } from "../../domain/thread/timeline.ts";
import type { LucideIconNode } from "../../ui/Lucide.ts";

// apps/web's ContextChip and ContextChipLabel, as the composer's prompt chips draw them.
export const CHIP =
  "inline-flex max-w-full items-center gap-[0.2em] align-baseline font-medium leading-[normal] text-(--context-chip-ink) [--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center [button&]:cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm";
export const CHIP_LABEL =
  "block min-w-0 max-w-72 self-baseline overflow-x-clip text-ellipsis whitespace-nowrap underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none [button:hover>&]:decoration-current";

export const CHIP_ACCENT: Readonly<Record<string, string>> = {
  mention: "[--context-chip-accent:var(--context-chip-mention)]",
  skill: "[--context-chip-accent:var(--context-chip-skill)]",
  terminal: "[--context-chip-accent:var(--context-chip-terminal)]",
  image: "[--context-chip-accent:var(--context-chip-image)]",
  video: "[--context-chip-accent:var(--context-chip-video)]",
  file: "[--context-chip-accent:var(--context-chip-file)]",
  "review-comment": "[--context-chip-accent:var(--context-chip-review-comment)]",
  "preview-annotation": "[--context-chip-accent:var(--context-chip-preview-annotation)]",
  element: "[--context-chip-accent:var(--context-chip-element)]",
  thread: "[--context-chip-accent:var(--context-chip-thread)]",
  environment: "[--context-chip-accent:var(--context-chip-environment)]",
  unresolved: "[--context-chip-accent:currentColor]",
};

export const CHIP_ICON: Readonly<Record<string, LucideIconNode>> = {
  terminal: Terminal,
  image: ImageIcon,
  file: FileIcon,
  "review-comment": MessageCircle,
  "preview-annotation": MousePointerClick,
  element: MousePointerClick,
  thread: MessagesSquare,
  environment: Server,
};

/** apps/web BUBBLE_CHIP_CLASS_NAME: chips in a bubble take the message's own ink when set. */
export const BUBBLE_CHIP_INK =
  "[&_[data-slot=context-chip]]:[--context-chip-message-ink:var(--context-chip-message)]";

/** apps/web MEDIA_EDGE_CLASS_NAME: an inset edge, so dark screenshots keep one on a dark page. */
export const MEDIA_EDGE =
  "relative after:pointer-events-none after:absolute after:inset-0 after:z-10 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/9 dark:after:ring-white/12";

function formatScaled(value: number): string {
  const twoDecimals = value.toFixed(2);
  if (Number(twoDecimals) < 10) return twoDecimals;
  const oneDecimal = value.toFixed(1);
  if (Number(oneDecimal) < 100) return oneDecimal;
  return value.toFixed(0);
}

/** apps/web formatBytes, which its sent-file cards show. */
export function formatBytes(value: number): string {
  if (Math.round(value) < 1_024) return `${Math.round(value)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let next = value / 1_024;
  let unitIndex = 0;
  // Pick the unit after rounding, so 1023.6 KB reads "1.00 MB", not "1024 KB".
  while (Number(formatScaled(next)) >= 1_024 && unitIndex < units.length - 1) {
    next /= 1_024;
    unitIndex += 1;
  }
  return `${formatScaled(next)} ${units[unitIndex]}`;
}

/** apps/web userMessageFileLabel. */
export const fileLabel = (file: FileRef, m: M) =>
  file.pastedText ? m(msg("Pasted text")) : file.name;

/** The card's type badge: the extension, or "File". */
export const fileExtension = (file: FileRef, m: M) =>
  /\.([a-z0-9]{1,8})$/i.exec(file.name)?.[1]?.toUpperCase() ??
  m(msg({ context: "file type badge when the name has no extension" })`File`);
