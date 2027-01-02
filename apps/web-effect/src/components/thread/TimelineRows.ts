import * as Html from "effect/ui/html/Html";
import { ChevronDown, ChevronUp } from "lucide";

import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  assistantCitationsToPlainText,
  splitsSurrogatePair,
} from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";

import { markdownPlainText } from "../../lib/wordsMarkdown.ts";
import type { MarkdownModelMention } from "../../lib/markdown/mentions.ts";
import { ThreadViewMessage } from "./messages.ts";
import type { ThreadRow } from "../../domain/thread/timeline.ts";
import { LucideIcon, PlainButton } from "../../ui/index.ts";
import { ForwardMinimapWheel } from "./mounts.ts";

type H = Html.H<ThreadViewMessage>;

export const MinimapStripRef = Html.ref("TimelineMinimapStrip", "button");

const MINIMAP_MIN_TURNS = 2;
const MINIMAP_SPACING_PX = 8;

interface MinimapTurn {
  readonly id: string;
  readonly userText: string;
  readonly assistantText: string;
}

const turnsCache = new WeakMap<ReadonlyArray<ThreadRow>, ReadonlyArray<MinimapTurn>>();

/** apps/web timelineMinimapItems: each user turn with the final reply that followed it. */
export function minimapTurns(rows: ReadonlyArray<ThreadRow>): ReadonlyArray<MinimapTurn> {
  const cached = turnsCache.get(rows);
  if (cached !== undefined) return cached;
  const turns: Array<{ id: string; userText: string; assistantText: string }> = [];
  for (const row of rows) {
    if (row._tag === "UserMessage") {
      const text = isAttachmentOnlyBootstrapPrompt(row.text) ? "" : row.text;
      turns.push({ id: row.id, userText: text, assistantText: "" });
    } else if (row._tag === "AssistantMessage") {
      const turn = turns.at(-1);
      if (turn !== undefined && /\S/.test(row.text)) turn.assistantText = row.text;
    }
  }
  turnsCache.set(rows, turns);
  return turns;
}

const previewCache = new Map<string, string>();
let previewModels: ReadonlyArray<MarkdownModelMention> = [];

/**
 * apps/web markdownMinimapPreview: the text a message renders, on one line, with a model it draws
 * as a chip read as the model's slug. The tooltip shows a few lines, so only the start is read.
 */
function minimapPreview(
  markdown: string,
  userMessage: boolean,
  models: () => ReadonlyArray<MarkdownModelMention>,
): string {
  const key = `${userMessage ? "u" : "a"}:${markdown}`;
  // Read only for a mention: a preview without one never needs the catalog.
  const known = markdown.includes("model:") ? models() : previewModels;
  if (known !== previewModels) {
    previewModels = known;
    previewCache.clear();
  }
  const cached = previewCache.get(key);
  if (cached !== undefined) return cached;
  // Before Markdown, which would reduce a citation link to "Assistant quote".
  const source = userMessage
    ? assistantCitationsToPlainText(
        replaceComposerContextReferences(markdown, (reference) => reference.label),
      )
    : markdown;
  const end = splitsSurrogatePair(source, 1_500) ? 1_499 : 1_500;
  const text = markdownPlainText(source.slice(0, end), userMessage, {
    known,
    cut: source.length > end,
  });
  if (previewCache.size >= 200) previewCache.clear();
  previewCache.set(key, text);
  return text;
}

/** The turn holding `rowId`: the last user turn at or before it. */
export function minimapTurnAt(rows: ReadonlyArray<ThreadRow>, rowId: string | null): string | null {
  if (rowId === null) return null;
  let turn: string | null = null;
  for (const row of rows) {
    if (row._tag === "UserMessage") turn = row.id;
    if (row.id === rowId) return turn;
  }
  return null;
}

const fisheye = (distance: number | null) =>
  distance === 0
    ? "scale-x-100 bg-muted-foreground/60"
    : distance === 1
      ? "scale-x-[0.667] bg-muted-foreground/25"
      : distance === 2
        ? "scale-x-[0.417] bg-muted-foreground/25"
        : "scale-x-[0.333] bg-muted-foreground/25";

/**
 * apps/web TimelineMinimap's keys: arrows step the previewed turn, Home and End jump to the ends.
 * With no preview (after Escape) the step starts from the turn on screen.
 */
export function minimapKeyTarget(
  count: number,
  hover: number,
  current: number,
  key: string,
): number | null {
  if (count === 0) return null;
  const base = hover >= 0 ? hover : current >= 0 ? current : 0;
  const clamp = (index: number) => Math.max(0, Math.min(count - 1, index));
  switch (key) {
    case "ArrowDown":
      return clamp(base + 1);
    case "ArrowUp":
      return clamp(base - 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * apps/web TimelineMinimap: a rail of strips, one per user turn, centred beside the timeline. A
 * strip jumps to its turn, hovering one previews it, the turn on screen is marked, and the
 * chevrons step between turns. Wheel over the rail scrolls the timeline. Hidden on touch.
 */
export function renderMinimap(
  h: H,
  rows: ReadonlyArray<ThreadRow>,
  m: M,
  state: {
    readonly hoverRowId: string | null;
    readonly currentRowId: string | null;
    /** The models a message draws as chips. */
    readonly models: () => ReadonlyArray<MarkdownModelMention>;
  },
) {
  const turns = minimapTurns(rows);
  if (turns.length < MINIMAP_MIN_TURNS) return null;
  const height = `min(${(turns.length - 1) * MINIMAP_SPACING_PX}px, max(4rem, calc(100% - 14.75rem)))`;
  const topOf = (index: number) => (index / (turns.length - 1)) * 100;
  const hover = state.hoverRowId === null ? -1 : turns.findIndex((t) => t.id === state.hoverRowId);
  const current =
    state.currentRowId === null ? -1 : turns.findIndex((t) => t.id === state.currentRowId);
  const previous = current > 0 ? turns[current - 1] : undefined;
  const next = current >= 0 ? turns[current + 1] : undefined;
  const step = (direction: "previous" | "next", target: MinimapTurn | undefined) => {
    const label = direction === "previous" ? m(msg("Previous turn")) : m(msg("Next turn"));
    return PlainButton(h, {
      onPress: target ? ThreadViewMessage.SelectedMinimapTurn({ rowId: target.id }) : undefined,
    })
      .attr("aria-label", label)
      .attr("title", label)
      .attr("disabled", target ? undefined : "")
      .class(
        "pointer-events-auto absolute left-0 flex size-6 cursor-pointer items-center justify-center rounded-md text-muted-foreground opacity-0 transition-opacity group-hover/minimap:opacity-100 focus-visible:opacity-100 hover:text-foreground disabled:cursor-default disabled:opacity-0",
        direction === "previous" ? "-top-8" : "-bottom-8",
      )
      .children(LucideIcon(h, direction === "previous" ? ChevronUp : ChevronDown, { size: 14 }));
  };
  const hovered = hover >= 0 ? turns[hover] : undefined;
  const preview =
    hovered === undefined
      ? undefined
      : {
          userText: minimapPreview(hovered.userText, true, state.models),
          assistantText: minimapPreview(hovered.assistantText, false, state.models),
        };
  const keydown = (press: {
    readonly key: string;
    readonly shift: boolean;
    readonly ctrl: boolean;
    readonly alt: boolean;
    readonly meta: boolean;
  }) => {
    if (press.shift || press.ctrl || press.alt || press.meta) return undefined;
    if (press.key === "Escape")
      return hovered === undefined
        ? undefined
        : ThreadViewMessage.HoveredMinimapTurn({ rowId: null });
    const target = minimapKeyTarget(turns.length, hover, current, press.key);
    const turn = target === null ? undefined : turns[target];
    return turn === undefined
      ? undefined
      : ThreadViewMessage.SteppedMinimapTurn({ rowId: turn.id });
  };
  const labelOf = (turn: MinimapTurn) =>
    turn === hovered ? (preview?.userText ?? "") : turn.userText.trim();
  return h.nav
    .attr("aria-label", m(msg("Timeline")))
    .attr("data-testid", "timeline-minimap")
    .class(
      "group/minimap pointer-events-none absolute inset-y-0 left-0 z-10 hidden w-18 [@media(pointer:fine)]:block",
    )
    .onMount(ForwardMinimapWheel())
    .on("pointerleave", ThreadViewMessage.HoveredMinimapTurn({ rowId: null }))
    .children(
      h.div
        .class("absolute top-1/2 left-8 w-6 -translate-y-1/2")
        .attr("style", `height:${height}`)
        .children(
          step("previous", previous),
          turns.map((turn, index) =>
            PlainButton(h, { onPress: ThreadViewMessage.SelectedMinimapTurn({ rowId: turn.id }) })
              .key(turn.id)
              .attr(
                "aria-label",
                m(
                  msg`Jump to message: ${{ text: labelOf(turn).slice(0, 80) || m(msg("User message")) }}`,
                ),
              )
              .attr("aria-current", index === current ? "true" : undefined)
              .attr("tabindex", index === (hover >= 0 ? hover : Math.max(current, 0)) ? "0" : "-1")
              .attr("style", `top:${topOf(index)}%`)
              .ref(MinimapStripRef.at(turn.id))
              .on("pointerenter", ThreadViewMessage.HoveredMinimapTurn({ rowId: turn.id }))
              .on("focus", ThreadViewMessage.HoveredMinimapTurn({ rowId: turn.id }))
              .on("blur", ThreadViewMessage.HoveredMinimapTurn({ rowId: null }))
              .on("keydown", keydown, { preventDefault: true })
              .class(
                "group/strip pointer-events-auto absolute left-0 h-2 w-6 -translate-y-1/2 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
              )
              .children(
                h.span
                  .attr("aria-hidden", "true")
                  .attr("data-minimap-strip", "")
                  .attr("data-in-view", index === current ? "true" : "false")
                  .class(
                    "pointer-events-none absolute top-1/2 left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                    fisheye(hover < 0 ? null : Math.abs(index - hover)),
                  ),
              ),
          ),
          step("next", next),
          preview !== undefined &&
            h.span
              .attr("aria-hidden", "true")
              .class("pointer-events-none absolute left-8 z-20 w-80 -translate-y-1/2")
              .attr("style", `top:${topOf(hover)}%`)
              .children(
                h.span
                  .class(
                    "block rounded-xl border border-border bg-popover p-3 text-left text-popover-foreground shadow-xl shadow-black/25",
                  )
                  .children(
                    h.span
                      .attr("dir", "auto")
                      .class("block truncate text-sm font-medium leading-5")
                      .children(preview.userText || m(msg("User message"))),
                    preview.assistantText &&
                      h.span
                        .attr("dir", "auto")
                        .class("mt-1 line-clamp-3 text-sm leading-5 text-muted-foreground")
                        .children(preview.assistantText),
                  ),
              ),
        ),
    );
}
