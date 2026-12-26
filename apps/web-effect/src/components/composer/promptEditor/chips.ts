import type { NodeViewRendererProps } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import type { NodeView } from "@tiptap/pm/view";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { EnvironmentMachineKind } from "@t3tools/contracts/environment";
import type { PullRequestContextMetadata } from "@t3tools/contracts/composerContext";
import { secretRequestPrivacyNote } from "@t3tools/client-runtime/secret-request";
import { assistantCitationLabel } from "@t3tools/shared/assistantCitations";
import { fileDisplayName } from "@t3tools/shared/path";
import { textDirection } from "@t3tools/shared/textDirection";
import { msg } from "gt-i18n";
import {
  Bot,
  CircleDashed,
  Film,
  createElement,
  File as FileIcon,
  Lock,
  Image as ImageIcon,
  MessageCircle,
  MessagesSquare,
  MousePointerClick,
  Paperclip,
  Pencil,
  Quote,
  RefreshCw,
  Server,
  Terminal,
  type IconNode,
} from "lucide";

import { messagesFor } from "../../../i18n/messages.ts";
import { VOICE_NOTE_TAG } from "../../media/VoiceNote.ts";
import { middleTruncateName } from "../../../lib/attachmentName.ts";
import { LINUX_PATH, MACHINE_LUCIDE_ICONS } from "../../../lib/machineGlyphs.ts";
import { citationPath } from "../../../lib/markdown/citations.ts";
import { fileTypeIconStyle } from "../../../ui/fileTypeIcon.ts";
import {
  PULL_REQUEST_CHIP_ICONS,
  pullRequestChipKind,
  pullRequestChipLabel,
} from "../../pullRequest/pullRequestContextChip.ts";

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
  /** Its preview URL could not be minted. */
  readonly previewUnavailable?: boolean | undefined;
  /** An attachment's formatted size; its chip opens it. */
  readonly size?: string | null | undefined;
  /** A recorded voice note's length: its chip is apps/web's voice note player. */
  readonly voiceSeconds?: number | undefined;
  readonly video?: boolean | undefined;
  /** A staged file's upload, while it has not landed; a failed one says why. */
  readonly upload?: "uploading" | "failed" | undefined;
  readonly uploadError?: string | null | undefined;
  /** A file the saved draft named but lost its bytes: apps/web's needs-reattach chip. */
  readonly reattach?: boolean | undefined;
  /** Shown in place of the label the reference carries, as a machine's current name. */
  readonly label?: string | undefined;
  readonly ariaLabel?: string | undefined;
  /** A machine chip's kind, drawn with apps/web's EnvironmentMachineIcon glyph. */
  readonly machine?: EnvironmentMachineKind | undefined;
  /** The accessible name of a chip whose press shows its details, as apps/web's ContextChipPopover. */
  readonly details?: string | undefined;
  /** apps/web's file excerpt chip: quoted file lines, drawn with the quote glyph. */
  readonly quote?: boolean | undefined;
  /** apps/web's PullRequestChip: the pull request a press opens and a rest shows the card of. */
  readonly pullRequest?: PullRequestContextMetadata | undefined;
  /** apps/web's ThreadContextChip: the thread a rest shows the card of. */
  readonly thread?: PromptEditorThread | undefined;
}

export interface PromptEditorThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  /** On another machine, so this machine's agent can't read it. */
  readonly unreadable: boolean;
}

interface ChipState {
  readonly skills: ReadonlyArray<PromptEditorSkill>;
  readonly models: ReadonlyArray<PromptEditorModelChip>;
  readonly records: ReadonlyArray<PromptEditorRecord>;
  readonly locale: string | undefined;
}

export type ChipEvent =
  | { readonly _tag: "PressedCitationComment"; readonly start: number }
  | { readonly _tag: "PressedCitationSource"; readonly path: string }
  | { readonly _tag: "PressedMention"; readonly path: string }
  | { readonly _tag: "PressedAttachment"; readonly contextId: string }
  /** A voice note without a local copy came into view: its upload's URL is minted. */
  | { readonly _tag: "RequestedVoiceSource"; readonly contextId: string }
  | {
      readonly _tag: "PressedContextDetails";
      readonly contextId: string;
      readonly anchorId: string;
    }
  | { readonly _tag: "PressedPullRequest"; readonly url: string }
  | {
      readonly _tag: "HoveredPullRequest";
      readonly contextId: string;
      readonly anchorId: string;
    }
  | { readonly _tag: "LeftPullRequest" }
  | { readonly _tag: "HoveredThread"; readonly contextId: string; readonly anchorId: string }
  | { readonly _tag: "LeftThread" };

// apps/web's shared tooltip delay, which its thread chip card opens after.
const THREAD_CARD_DELAY_MS = 600;

// apps/web's PullRequestLinkPreview trigger delay.
const PULL_REQUEST_CARD_DELAY_MS = 350;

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
  "composer-secret",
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
// apps/web's ContextChip `state="invalid"`: a file whose upload failed.
const CHIP_INVALID =
  "data-[state=invalid]:[--context-chip-accent:var(--context-chip-invalid,var(--destructive-foreground))] data-[state=invalid]:[--context-chip-ink:var(--context-chip-message-ink,var(--context-chip-accent))]";
const CHIP_ACTION =
  "ml-[0.17em] inline-flex size-[1em] shrink-0 cursor-pointer items-center justify-center rounded-sm text-current transition-colors hover:bg-(--context-chip-accent,var(--color-foreground))/17 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none [&_svg]:size-[0.85em]";

const ACCENT: Record<string, string> = {
  neutral: "[--context-chip-accent:currentColor]",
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
  "pull-request": "[--context-chip-accent:var(--context-chip-pull-request)]",
  "pr-open": "[--context-chip-accent:var(--context-chip-pr-open)]",
  "pr-draft": "[--context-chip-accent:var(--context-chip-pr-draft)]",
  "pr-merged": "[--context-chip-accent:var(--context-chip-pr-merged)]",
  "pr-closed": "[--context-chip-accent:var(--context-chip-pr-closed)]",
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

/** apps/web's EnvironmentMachineIcon: lucide glyphs, its Mac ones at 1.75 stroke, and a filled Linux. */
const machineIcon = (kind: EnvironmentMachineKind): SVGElement => {
  if (kind !== "linux") {
    return createElement(MACHINE_LUCIDE_ICONS[kind], {
      "aria-hidden": "true",
      width: "1em",
      height: "1em",
      ...(kind === "mac-mini" || kind === "mac-studio" ? { "stroke-width": "1.75" } : {}),
    });
  }
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [name, value] of Object.entries({
    "aria-hidden": "true",
    width: "1em",
    height: "1em",
    viewBox: "-2 -2 28 28",
    fill: "currentColor",
  })) {
    svg.setAttribute(name, value);
  }
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", LINUX_PATH);
  svg.append(path);
  return svg;
};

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

/** apps/web's AttachmentReferenceLabel: an attachment where it sits in the text, by name. */
const attachmentLabel = (name: string, suffix: string | null) =>
  el(
    "span",
    CHIP_LABEL,
    middleTruncateName(name),
    ...(suffix === null ? [] : [el("span", "ms-[0.33em] text-3xs", suffix)]),
  );

const chipShell = (tag: "span" | "button" | "a", kind: string): HTMLElement => {
  const chip = document.createElement(tag);
  chip.className = `${CHIP} ${ACCENT[kind] ?? ACCENT.unresolved}`;
  chip.dataset.slot = "context-chip";
  if (tag === "button") (chip as HTMLButtonElement).type = "button";
  chip.contentEditable = "false";
  chip.spellcheck = false;
  return chip;
};

/** One chip node view: its wrapper and the chip drawn into it from the node and shared state. */
export function chipView(props: NodeViewRendererProps, context: ChipContext): NodeView {
  let node = props.node;
  const getPos = () => {
    const pos = typeof props.getPos === "function" ? props.getPos() : undefined;
    return typeof pos === "number" ? pos : undefined;
  };
  // apps/web's ReactRenderer span: a plain inline box around the chip's own box, so its caret
  // spacer (promptEditor.css) sits on the preceding text's line when the chip wraps.
  const dom = document.createElement("span");
  dom.className = "composer-chip-node";
  dom.contentEditable = "false";
  const box = document.createElement("span");
  box.className = CHIP_NODE;
  dom.append(box);
  // A voice note's player, kept across redraws so a note that is playing keeps playing.
  let voice: HTMLElement | null = null;
  const drawByName: Record<string, (current: ProseMirrorNode) => HTMLElement> = {
    "composer-mention": drawMention,
    "composer-secret": drawSecret,
    "composer-skill": drawSkill,
    "composer-model": drawModel,
    "composer-citation": drawCitation,
    "composer-context-reference": drawContextReference,
  };
  const draw = drawByName[node.type.name] ?? drawUnknown;
  const paint = () => box.replaceChildren(draw(node));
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
    chip.append(glyph, el("span", CHIP_LABEL, fileDisplayName(path)));
    chip.addEventListener("click", () => context.emit({ _tag: "PressedMention", path }));
    return chip;
  }

  /** apps/web's SavedSecretChip: a key kept in a file, named but never shown. */
  function drawSecret(current: ProseMirrorNode): HTMLElement {
    const chip = chipShell("span", "neutral");
    chip.title = secretRequestPrivacyNote(
      { delivery: "file" },
      messagesFor(context.state().locale),
    );
    const lock = icon(Lock);
    lock.setAttribute("class", "text-success");
    chip.append(lock, el("span", CHIP_LABEL, String(current.attrs.name ?? "")));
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
    const record = context.state().records.find((entry) => entry.contextId === contextId);
    const label = record?.label ?? String(current.attrs.label ?? "");
    const m = messagesFor(context.state().locale);
    const size = record?.size ?? null;
    if (record?.reattach === true && size !== null) return drawReattach(record, label, size, m);
    if (record?.pullRequest !== undefined)
      return drawPullRequest(record.pullRequest, contextId, label, m);
    if (record?.details !== undefined)
      return drawDetails(record.details, kind, contextId, label, m, record.quote === true);
    // apps/web's ImageChipButton and FileChip: an attachment's chip is its name in the text's own
    // color, and opens it.
    if (
      record?.voiceSeconds !== undefined &&
      kind === "file" &&
      record.upload !== "failed" &&
      record.reattach !== true
    ) {
      return drawVoice(record, record.voiceSeconds, contextId);
    }
    const opens = record !== undefined && size !== null && (kind === "image" || kind === "file");
    if (opens) return drawAttachment(record, kind, contextId, label, size, m);
    const chip = chipShell("span", record ? kind : "unresolved");
    if (!record) chip.dataset.state = "unresolved";
    if (record?.thread !== undefined) {
      hoverThread(chip, contextId, record.thread.unreadable);
    } else {
      chip.title =
        record?.title ??
        (record
          ? label
          : m(msg("This context is no longer available. Remove it or attach it again.")));
    }
    const glyph =
      record?.machine !== undefined && kind === "environment"
        ? machineIcon(record.machine)
        : icon(
            record !== undefined && kind === "file"
              ? record.video === true
                ? Film
                : Paperclip
              : (CONTEXT_ICON[kind] ?? FileIcon),
          );
    if (record?.ariaLabel !== undefined) chip.setAttribute("aria-label", record.ariaLabel);
    const text = el("span", `${CHIP_LABEL} max-w-72`, label);
    const dir = kind === "thread" ? textDirection(label) : undefined;
    if (dir !== undefined) text.dir = dir;
    chip.append(glyph, text);
    removableWhileReadOnly(chip);
    return chip;
  }

  // apps/web's ThreadContextChip: a rest shows the thread's card instead of a title.
  function hoverThread(chip: HTMLElement, contextId: string, unreadable: boolean) {
    const anchorId = `composer-thread-${contextId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    chip.id = anchorId;
    if (unreadable) chip.dataset.state = "invalid";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enter = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => context.emit({ _tag: "HoveredThread", contextId, anchorId }),
        THREAD_CARD_DELAY_MS,
      );
    };
    const leave = () => {
      clearTimeout(timer);
      context.emit({ _tag: "LeftThread" });
    };
    chip.addEventListener("pointerenter", enter);
    chip.addEventListener("pointerleave", leave);
    chip.addEventListener("focus", enter);
    chip.addEventListener("blur", leave);
  }

  // Paste and drop still add chips while dictation makes the editor read-only; a focused chip
  // removes itself.
  function removableWhileReadOnly(chip: HTMLElement) {
    chip.tabIndex = -1;
    chip.addEventListener("keydown", (event) => {
      if (context.isEditable() || (event.key !== "Backspace" && event.key !== "Delete")) return;
      const pos = getPos();
      if (pos === undefined) return;
      event.preventDefault();
      context.removeChip(pos, node.nodeSize);
    });
  }

  function drawAttachment(
    record: PromptEditorRecord,
    kind: string,
    contextId: string,
    label: string,
    size: string,
    m: ReturnType<typeof messagesFor>,
  ): HTMLElement {
    const chip = chipShell("button", "neutral");
    // apps/web's upload status suffix and failed state; it shows no progress before 150 ms, and
    // this upload reports none.
    const failed = record.upload === "failed";
    const suffix = failed ? m(msg("upload failed")) : null;
    // apps/web marks only a file chip invalid; its press retries, as the file has no tile.
    const retries = failed && kind !== "image";
    if (retries) {
      chip.dataset.state = "invalid";
      chip.classList.add(...CHIP_INVALID.split(" "));
    }
    const accessible =
      kind === "image"
        ? suffix === null
          ? m(msg`Image attachment, ${{ name: label }}, ${{ size }}`)
          : m(msg`Image attachment, ${{ name: label }}, ${{ size }}, ${{ status: suffix }}`)
        : retries
          ? m(msg`Retry upload for ${{ name: label }}`)
          : record.video === true
            ? m(msg`Preview video attachment, ${{ name: label }}, ${{ size }}`)
            : m(msg`File attachment, ${{ name: label }}, ${{ size }}`);
    chip.setAttribute(
      "aria-label",
      kind === "image" || suffix === null ? accessible : `${accessible}, ${suffix}`,
    );
    chip.title = [
      record.title ?? label,
      size,
      ...(failed ? ["", record.uploadError ?? m(msg("Upload failed"))] : []),
    ].join("\n");
    chip.append(
      icon(
        kind === "image"
          ? ImageIcon
          : retries
            ? RefreshCw
            : record.video === true
              ? Film
              : Paperclip,
      ),
      attachmentLabel(label, suffix),
    );
    chip.addEventListener("click", () => context.emit({ _tag: "PressedAttachment", contextId }));
    removableWhileReadOnly(chip);
    return chip;
  }

  // apps/web's FileContextChip for a recording: the voice note player, which discards its chip.
  function drawVoice(record: PromptEditorRecord, seconds: number, contextId: string): HTMLElement {
    if (voice === null) {
      voice = document.createElement(VOICE_NOTE_TAG);
      voice.addEventListener("requestedvoiceopen", () =>
        context.emit({ _tag: "PressedAttachment", contextId }),
      );
      voice.addEventListener("requestedvoicesource", (event) => {
        if (event.currentTarget instanceof Element && !event.currentTarget.getAttribute("src")) {
          context.emit({ _tag: "RequestedVoiceSource", contextId });
        }
      });
      voice.addEventListener("requestedvoiceremove", () => {
        const pos = getPos();
        if (pos !== undefined) context.removeChip(pos, node.nodeSize);
      });
    }
    const attributes = {
      src: record.previewUrl ?? "",
      name: record.title ?? "",
      seconds: String(seconds),
      variant: "draft",
      openable: "true",
      unavailable: record.previewUnavailable === true ? "true" : "false",
      locale: context.state().locale ?? "",
    };
    for (const [name, value] of Object.entries(attributes)) {
      if (voice.getAttribute(name) !== value) voice.setAttribute(name, value);
    }
    return voice;
  }

  // apps/web's PullRequestChip: its state's colour and glyph; a press opens the pull request and
  // a rest shows its card.
  function drawPullRequest(
    pullRequest: PullRequestContextMetadata,
    contextId: string,
    label: string,
    m: ReturnType<typeof messagesFor>,
  ): HTMLElement {
    const kind = pullRequestChipKind(pullRequest);
    const chip = chipShell("button", kind);
    // Stable across redraws, so an open card keeps its anchor.
    const anchorId = `composer-pull-request-${contextId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    chip.id = anchorId;
    chip.setAttribute("aria-label", pullRequestChipLabel(pullRequest, label, m));
    chip.append(
      icon(PULL_REQUEST_CHIP_ICONS[kind] ?? FileIcon),
      el("span", `${CHIP_LABEL} max-w-72`, label),
    );
    chip.addEventListener("click", () =>
      context.emit({ _tag: "PressedPullRequest", url: pullRequest.url }),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enter = () => {
      clearTimeout(timer);
      timer = setTimeout(
        () => context.emit({ _tag: "HoveredPullRequest", contextId, anchorId }),
        PULL_REQUEST_CARD_DELAY_MS,
      );
    };
    const leave = () => {
      clearTimeout(timer);
      context.emit({ _tag: "LeftPullRequest" });
    };
    chip.addEventListener("pointerenter", enter);
    chip.addEventListener("pointerleave", leave);
    chip.addEventListener("focus", enter);
    chip.addEventListener("blur", leave);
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

  // apps/web's ContextChipPopover trigger: the press shows the record's details over the chip.
  function drawDetails(
    details: string,
    kind: string,
    contextId: string,
    label: string,
    m: ReturnType<typeof messagesFor>,
    quote: boolean,
  ): HTMLElement {
    const chip = chipShell("button", kind);
    // Stable across redraws, so an open popover keeps its anchor.
    const anchorId = `composer-context-details-${contextId.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    chip.id = anchorId;
    chip.setAttribute("aria-label", m(msg`${{ label: details }}. Show details`));
    chip.append(
      icon(quote ? Quote : (CONTEXT_ICON[kind] ?? FileIcon)),
      el("span", `${CHIP_LABEL} max-w-72`, label),
    );
    chip.addEventListener("click", () =>
      context.emit({ _tag: "PressedContextDetails", contextId, anchorId }),
    );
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

  // apps/web's FileChip `unresolved`: not openable, and its tooltip says how to send it.
  function drawReattach(
    record: PromptEditorRecord,
    label: string,
    size: string,
    m: ReturnType<typeof messagesFor>,
  ): HTMLElement {
    const name = record.title ?? label;
    const suffix = m(msg("attach again"));
    const chip = chipShell("span", "unresolved");
    chip.dataset.state = "unresolved";
    chip.dataset.contextUnresolved = "true";
    chip.setAttribute(
      "aria-label",
      `${m(msg`File attachment, ${{ name }}, ${{ size }}`)}, ${suffix}`,
    );
    chip.title = m(msg`${{ name }} was not saved with this draft. Attach it again to send it.`);
    chip.append(icon(CircleDashed), attachmentLabel(label, suffix));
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
    selectNode: () => {
      dom.setAttribute("data-composer-chip-selected", "");
      box.setAttribute("data-composer-chip-selected", "");
    },
    deselectNode: () => {
      dom.removeAttribute("data-composer-chip-selected");
      box.removeAttribute("data-composer-chip-selected");
    },
    // The chip's own controls take their presses; ProseMirror would select the chip instead.
    stopEvent: (event) =>
      event.target instanceof Element &&
      event.target !== dom &&
      event.target !== box &&
      event.target.closest("button, a[href]") !== null &&
      dom.contains(event.target),
    ignoreMutation: () => true,
    destroy: () => {
      context.views.delete(handle);
    },
  };
}
