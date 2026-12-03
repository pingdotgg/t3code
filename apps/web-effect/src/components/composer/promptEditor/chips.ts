import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import type { AssistantCitation } from "@t3tools/contracts";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { msg } from "gt-i18n";
import {
  Bot,
  Film,
  createElement,
  File as FileIcon,
  Image as ImageIcon,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Pencil,
  Quote,
  Server,
  Terminal,
  type IconNode,
} from "lucide";

import { messagesFor } from "../../../i18n/messages.ts";
import { citationPath } from "../../../lib/markdown/citations.ts";
import { fileTypeIconStyle } from "../../../ui/fileTypeIcon.ts";

/** A `$name` the provider offers, as its chip names it. */
export interface PromptEditorSkill {
  readonly name: string;
  readonly label: string;
  readonly description: string | null;
}

/** A model a `@model:` mention can name. */
export interface PromptEditorModelChip {
  readonly instanceId: string;
  readonly model: string;
  readonly label: string;
}

/** What a context reference chip shows about its record: a terminal excerpt, an attachment. */
export interface PromptEditorRecord {
  readonly contextId: string;
  readonly title: string | null;
  readonly previewUrl: string | null;
  /** An attachment's formatted size; its chip opens it. */
  readonly size?: string | null | undefined;
  readonly video?: boolean | undefined;
}

interface ChipState {
  readonly skills: ReadonlyArray<PromptEditorSkill>;
  readonly models: ReadonlyArray<PromptEditorModelChip>;
  readonly records: ReadonlyArray<PromptEditorRecord>;
  readonly locale: string | undefined;
}

type ChipEvent =
  | { readonly _tag: "PressedCitationComment"; readonly start: number }
  | { readonly _tag: "PressedCitationSource"; readonly path: string }
  | { readonly _tag: "PressedMention"; readonly path: string }
  | { readonly _tag: "PressedAttachment"; readonly contextId: string };

/** What the chips share with their editor. */
export interface ChipContext {
  readonly state: () => ChipState;
  readonly emit: (event: ChipEvent) => void;
  /** Where the citation chip at `pos` starts in the draft's text. */
  readonly citationStart: (pos: number) => number | null;
  readonly removeChip: (pos: number, size: number) => void;
  readonly isEditable: () => boolean;
  /** The chips on the page, redrawn when the skills, models or records change. */
  readonly views: Set<{ readonly refresh: () => void }>;
}

export const CHIP_NODE_NAMES = [
  "composer-mention",
  "composer-skill",
  "composer-model",
  "composer-citation",
  "composer-context-reference",
] as const;

// apps/web's NodeViewWrapper class: a chip's own box, highlighted when the chip is node-selected.
const CHIP_NODE =
  "relative inline-flex min-w-0 max-w-full select-none items-baseline data-[composer-chip-selected]:after:pointer-events-none data-[composer-chip-selected]:after:absolute data-[composer-chip-selected]:after:inset-0 data-[composer-chip-selected]:after:rounded-sm data-[composer-chip-selected]:after:bg-[Highlight] data-[composer-chip-selected]:after:opacity-30 data-[composer-chip-selected]:after:content-['']";

// apps/web's ContextChip, ContextChipLabel and ContextChipAction.
const CHIP =
  "inline-flex max-w-full items-center gap-[0.2em] font-medium leading-[normal] text-(--context-chip-ink) [--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))] [--document-icon-stroke:var(--context-chip-ink)] [&_svg]:block [&_svg]:size-[1em] [&_svg]:shrink-0 [&_svg]:self-center [button&,a&]:cursor-pointer focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm disabled:cursor-default";
const CHIP_LABEL =
  "block min-w-0 self-baseline overflow-x-clip text-ellipsis whitespace-nowrap underline decoration-transparent decoration-1 underline-offset-[0.2em] transition-colors motion-reduce:transition-none [:is(button:enabled,a):hover>&]:decoration-current";
const CHIP_LINK =
  "inline-flex min-w-0 items-center gap-[0.2em] self-baseline text-inherit no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-current rounded-sm";
const CHIP_ACTION =
  "ml-[0.17em] inline-flex size-[1em] shrink-0 cursor-pointer items-center justify-center rounded-sm text-current transition-colors hover:bg-(--context-chip-accent,var(--color-foreground))/17 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none [&_svg]:size-[0.85em]";

const ACCENT: Record<string, string> = {
  mention: "[--context-chip-accent:var(--context-chip-mention)]",
  skill: "[--context-chip-accent:var(--context-chip-skill)]",
  model: "[--context-chip-accent:var(--context-chip-model)]",
  citation: "[--context-chip-accent:var(--context-chip-citation)]",
  terminal: "[--context-chip-accent:var(--context-chip-terminal)]",
  image: "[--context-chip-accent:var(--context-chip-image)]",
  file: "[--context-chip-accent:var(--context-chip-file)]",
  "review-comment": "[--context-chip-accent:var(--context-chip-review-comment)]",
  "preview-annotation": "[--context-chip-accent:var(--context-chip-preview-annotation)]",
  thread: "[--context-chip-accent:var(--context-chip-thread)]",
  environment: "[--context-chip-accent:var(--context-chip-environment)]",
  unresolved: "[--context-chip-accent:currentColor]",
};

const CONTEXT_ICON: Record<string, IconNode> = {
  terminal: Terminal,
  image: ImageIcon,
  file: FileIcon,
  "review-comment": MessageCircle,
  "preview-annotation": MousePointerClick,
  element: MousePointerClick,
  thread: MessagesSquare,
  environment: Server,
};

// apps/web's SKILL_CHIP_ICON_SVG.
const SKILL_ICON: IconNode = [
  [
    "path",
    {
      d: "M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z",
    },
  ],
  ["path", { d: "m3.3 7 8.7 5 8.7-5" }],
  ["path", { d: "M12 22V12" }],
];

const icon = (node: IconNode) =>
  createElement(node, { "aria-hidden": "true", width: "1em", height: "1em" });

const el = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  ...children: Array<Node | string>
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  element.className = className;
  element.append(...children);
  return element;
};

const chipShell = (tag: "span" | "button" | "a", kind: string): HTMLElement => {
  const chip = document.createElement(tag);
  chip.className = `${CHIP} ${ACCENT[kind] ?? ACCENT.unresolved}`;
  chip.dataset.slot = "context-chip";
  if (tag === "button") (chip as HTMLButtonElement).type = "button";
  chip.contentEditable = "false";
  chip.spellcheck = false;
  return chip;
};

const basename = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() ?? path;

/** One chip node view: its wrapper and the chip drawn into it from the node and shared state. */
export function chipView(props: NodeViewRendererProps, context: ChipContext): NodeView {
  let node = props.node;
  const getPos = () => {
    const pos = typeof props.getPos === "function" ? props.getPos() : undefined;
    return typeof pos === "number" ? pos : undefined;
  };
  const dom = document.createElement("span");
  dom.className = CHIP_NODE;
  dom.contentEditable = "false";
  const drawByName: Record<string, (current: ProseMirrorNode) => HTMLElement> = {
    "composer-mention": drawMention,
    "composer-skill": drawSkill,
    "composer-model": drawModel,
    "composer-citation": drawCitation,
    "composer-context-reference": drawContextReference,
  };
  const draw = drawByName[node.type.name] ?? drawUnknown;
  const paint = () => dom.replaceChildren(draw(node));
  const handle = { refresh: paint };
  context.views.add(handle);
  paint();

  function drawMention(current: ProseMirrorNode): HTMLElement {
    const path = String(current.attrs.path ?? "");
    const m = messagesFor(context.state().locale);
    const chip = chipShell("button", "mention");
    chip.dir = "ltr";
    chip.title = path;
    chip.dataset.composerMentionChip = "true";
    chip.setAttribute("aria-label", m(msg`Preview ${{ path }}`));
    const glyph = el("span", "inline-block shrink-0 self-center");
    glyph.setAttribute("aria-hidden", "true");
    glyph.setAttribute("style", fileTypeIconStyle(path, 14) ?? "");
    chip.append(glyph, el("span", CHIP_LABEL, basename(path).normalize("NFC")));
    chip.addEventListener("click", () => context.emit({ _tag: "PressedMention", path }));
    return chip;
  }

  function drawSkill(current: ProseMirrorNode): HTMLElement {
    const name = String(current.attrs.skillName ?? "");
    // The node outlives a provider switch, so its stored label can be another provider's.
    const skill = context.state().skills.find((entry) => entry.name === name);
    const label = skill?.label ?? (String(current.attrs.skillLabel ?? "") || name);
    const description =
      skill?.description ?? (current.attrs.skillDescription as string | null) ?? null;
    const chip = chipShell("span", "skill");
    if (description) chip.title = description;
    chip.append(icon(SKILL_ICON), el("span", CHIP_LABEL, label));
    return chip;
  }

  function drawModel(current: ProseMirrorNode): HTMLElement {
    const instanceId = String(current.attrs.instanceId ?? "");
    const model = String(current.attrs.model ?? "");
    const entry = context
      .state()
      .models.find((candidate) => candidate.instanceId === instanceId && candidate.model === model);
    if (!entry) return el("span", "", String(current.attrs.source ?? ""));
    const chip = chipShell("span", "model");
    chip.title = `${entry.label} (${instanceId})`;
    chip.append(icon(Bot), el("span", CHIP_LABEL, entry.label));
    return chip;
  }

  function drawCitation(current: ProseMirrorNode): HTMLElement {
    const citation = current.attrs.citation as AssistantCitation | null;
    const m = messagesFor(context.state().locale);
    const chip = chipShell("span", "citation");
    chip.dataset.assistantCitationChip = "true";
    dom.dataset.composerCitationChip = "true";
    if (!citation) return chip;
    const label = assistantCitationLabel(citation);
    const path = citationPath(citation);
    const link = el(
      "a",
      CHIP_LINK,
      icon(Quote),
      Object.assign(el("span", `${CHIP_LABEL} max-w-[16em]`, label), { dir: "auto" }),
    );
    link.href = path;
    link.setAttribute("aria-label", m(msg`View cited assistant text: ${{ label }}`));
    link.addEventListener("click", (event) => {
      event.preventDefault();
      context.emit({ _tag: "PressedCitationSource", path });
    });
    const comment = el("button", CHIP_ACTION, icon(Pencil));
    comment.type = "button";
    comment.dataset.citationCommentTrigger = "true";
    comment.setAttribute(
      "aria-label",
      citation.comment ? m(msg("Edit citation comment")) : m(msg("Add comment to citation")),
    );
    comment.addEventListener("click", () => {
      if (!context.isEditable()) return;
      const pos = getPos();
      const start = pos === undefined ? null : context.citationStart(pos);
      if (start !== null) context.emit({ _tag: "PressedCitationComment", start });
    });
    chip.append(link, comment);
    return chip;
  }

  function drawContextReference(current: ProseMirrorNode): HTMLElement {
    const kind = String(current.attrs.kind ?? "");
    const contextId = String(current.attrs.contextId ?? "");
    const label = String(current.attrs.label ?? "");
    const record = context.state().records.find((entry) => entry.contextId === contextId);
    const m = messagesFor(context.state().locale);
    const size = record?.size ?? null;
    // apps/web's ImageChipButton and FileChip: an attachment's chip shows its size and opens it.
    const opens = record !== undefined && size !== null && (kind === "image" || kind === "file");
    const chip = chipShell(opens ? "button" : "span", record ? kind : "unresolved");
    if (!record) chip.dataset.state = "unresolved";
    chip.title =
      record?.title ??
      (record
        ? label
        : m(msg("This context is no longer available. Remove it or attach it again.")));
    const glyph =
      record?.previewUrl && kind === "image"
        ? Object.assign(document.createElement("img"), {
            src: record.previewUrl,
            alt: "",
            className: "size-[1em] shrink-0 self-center rounded-sm object-cover",
          })
        : icon(record?.video === true ? Film : (CONTEXT_ICON[kind] ?? FileIcon));
    if (opens) {
      chip.setAttribute(
        "aria-label",
        kind === "image"
          ? m(msg`Image attachment, ${{ name: label }}, ${{ size }}`)
          : record.video === true
            ? m(msg`Preview video attachment, ${{ name: label }}, ${{ size }}`)
            : m(msg`File attachment, ${{ name: label }}, ${{ size }}`),
      );
      chip.title = `${record.title ?? label}\n${size}`;
      chip.append(
        glyph,
        el(
          "span",
          `${CHIP_LABEL} flex items-baseline gap-[0.33em]`,
          el("span", "min-w-0 max-w-72 overflow-x-clip text-ellipsis whitespace-nowrap", label),
          el("span", "shrink-0 text-3xs text-current", size),
        ),
      );
      chip.addEventListener("click", () => context.emit({ _tag: "PressedAttachment", contextId }));
    } else {
      chip.append(glyph, el("span", `${CHIP_LABEL} max-w-72`, label));
    }
    // Paste and drop still add chips while dictation makes the editor read-only; a focused chip
    // removes itself.
    chip.tabIndex = -1;
    chip.addEventListener("keydown", (event) => {
      if (context.isEditable() || (event.key !== "Backspace" && event.key !== "Delete")) return;
      const pos = getPos();
      if (pos === undefined) return;
      event.preventDefault();
      context.removeChip(pos, node.nodeSize);
    });
    return chip;
  }

  function drawUnknown(current: ProseMirrorNode): HTMLElement {
    return el("span", "", String(current.attrs.source ?? ""));
  }

  return {
    dom,
    update: (next) => {
      if (next.type !== node.type) return false;
      if (next.attrs !== node.attrs && JSON.stringify(next.attrs) !== JSON.stringify(node.attrs)) {
        node = next;
        paint();
      } else {
        node = next;
      }
      return true;
    },
    selectNode: () => dom.setAttribute("data-composer-chip-selected", ""),
    deselectNode: () => dom.removeAttribute("data-composer-chip-selected"),
    // The chip's own controls take their presses; ProseMirror would select the chip instead.
    stopEvent: (event) =>
      event.target instanceof Element &&
      event.target !== dom &&
      event.target.closest("button, a[href]") !== null &&
      dom.contains(event.target),
    ignoreMutation: () => true,
    destroy: () => {
      context.views.delete(handle);
    },
  };
}
