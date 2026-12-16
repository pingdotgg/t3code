import { Mount } from "effect/ui";
import { Html } from "effect/ui/html";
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
import { type MinimapGutterBand, ThreadViewMessage } from "./messages.ts";
import type { ThreadRow } from "../../domain/thread/timeline.ts";
import { LucideIcon, PlainButton } from "../../ui/index.ts";
import { ObserveMinimapWave, TrackMinimapGutter } from "./mounts.ts";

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

/**
 * apps/web markdownMinimapPreview: the text a message renders, on one line. The tooltip shows a
 * few lines, so only the start is read.
 */
function minimapPreview(markdown: string, userMessage: boolean): string {
  const key = `${userMessage ? "u" : "a"}:${markdown}`;
  const cached = previewCache.get(key);
  if (cached !== undefined) return cached;
  // Before Markdown, which would reduce a citation link to "Assistant quote".
  const source = userMessage
    ? assistantCitationsToPlainText(
        replaceComposerContextReferences(markdown, (reference) => reference.label),
      )
    : markdown;
  const text = markdownPlainText(
    source.slice(0, splitsSurrogatePair(source, 1_500) ? 1_499 : 1_500),
    userMessage,
  );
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
    readonly gutter: MinimapGutterBand;
    /** Whether the wave follows system audio (desktop only, Settings → Appearance). */
    readonly syncAudio: boolean;
    /** A hidden kept thread keeps its rail but runs no wave. */
    readonly onScreen: boolean;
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
  const navigationRoom = state.gutter === "navigation" || state.gutter === "persistent";
  const step = (direction: "previous" | "next", target: MinimapTurn | undefined) => {
    const label = direction === "previous" ? m(msg("Previous turn")) : m(msg("Next turn"));
    return h.span
      .class(
        "absolute left-1 z-10 inline-flex -translate-x-1/2 opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100",
        navigationRoom ? "pointer-events-auto" : "pointer-events-none",
        direction === "previous" ? "bottom-[calc(100%+6px)]" : "top-[calc(100%+6px)]",
      )
      .children(
        PlainButton(h, {
          onPress: target ? ThreadViewMessage.SelectedMinimapTurn({ rowId: target.id }) : undefined,
        })
          .attr("aria-label", label)
          .attr("title", label)
          .attr("disabled", target ? undefined : "")
          .class(
            "flex size-6 cursor-pointer items-center justify-center rounded-md text-foreground/90 hover:bg-accent disabled:cursor-default disabled:opacity-0",
          )
          .children(
            LucideIcon(h, direction === "previous" ? ChevronUp : ChevronDown, { size: 16 }),
          ),
      );
  };
  const hovered = hover >= 0 ? turns[hover] : undefined;
  const preview =
    hovered === undefined
      ? undefined
      : {
          userText: minimapPreview(hovered.userText, true),
          assistantText: minimapPreview(hovered.assistantText, false),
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
  const persistent = state.gutter === "persistent";
  return h.nav
    .attr("aria-label", m(msg("Timeline")))
    .attr("data-testid", "timeline-minimap")
    .attr("data-persistent-gutter", persistent ? "true" : "false")
    .class(
      "pointer-events-none absolute top-0 left-0 z-10",
      persistent
        ? "opacity-100"
        : "hidden opacity-0 transition-opacity duration-150 hover:opacity-100 focus-within:opacity-100 [@media(pointer:fine)]:block",
    )
    .onMount(
      TrackMinimapGutter({}).pipe(
        Mount.map((band) => ThreadViewMessage.ChangedMinimapGutter({ band })),
      ),
    )
    .on("pointerleave", ThreadViewMessage.HoveredMinimapTurn({ rowId: null }))
    .children(
      h.div
        .class(
          "grid h-full w-full items-center select-none",
          // Keep the arrows clear of the collapsed sidebar handle, as the header's title is.
          navigationRoom && "grid-cols-[minmax(0,max-content)_minmax(1rem,1fr)]",
        )
        .children(
          navigationRoom &&
            h.span.class(
              "timeline-minimap-inset pl-(--workspace-gutter-start) [[data-panel-animations=true]_&]:motion-safe:transition-[padding-left] [[data-panel-animations=true]_&]:motion-safe:duration-(--panel-animation-duration) [[data-panel-animations=true]_&]:motion-safe:ease-out",
            ),
          h.div
            .class(
              "relative w-full",
              navigationRoom ? "max-w-10" : "max-w-2",
              state.gutter === "none" ? "pointer-events-none" : "pointer-events-auto",
            )
            .attr("data-minimap-rail", "")
            .attr("style", `height:${height}`)
            .children(
              step("previous", previous),
              persistent &&
                state.onScreen &&
                h.span
                  // A new wave for a new mode: the system audio stream starts and stops with it.
                  .key(state.syncAudio ? "synced-wave" : "wave")
                  .attr("aria-hidden", "true")
                  .class(
                    "minimap-wave pointer-events-none absolute -inset-y-px right-0 left-[min(0.5rem,33.333%)] max-w-3 overflow-hidden",
                  )
                  // One 2px stripe per strip: the wave shows through each strip's line.
                  .style({ maskSize: `100% calc((100% - 2px) / ${turns.length - 1})` })
                  .onMount(
                    ObserveMinimapWave({ sync: state.syncAudio }).pipe(
                      Mount.map(() => ThreadViewMessage.FailedMinimapAudioSync()),
                    ),
                  ),
              turns.map((turn, index) =>
                PlainButton(h, {
                  onPress: ThreadViewMessage.SelectedMinimapTurn({ rowId: turn.id }),
                })
                  .key(turn.id)
                  .attr(
                    "aria-label",
                    m(
                      msg`Jump to message: ${{ text: labelOf(turn).slice(0, 80) || m(msg("User message")) }}`,
                    ),
                  )
                  .attr("aria-current", index === current ? "true" : undefined)
                  .attr(
                    "tabindex",
                    index === (hover >= 0 ? hover : Math.max(current, 0)) ? "0" : "-1",
                  )
                  .attr("style", `top:${topOf(index)}%`)
                  .ref(MinimapStripRef.at(turn.id))
                  .on("pointerenter", ThreadViewMessage.HoveredMinimapTurn({ rowId: turn.id }))
                  .on("focus", ThreadViewMessage.HoveredMinimapTurn({ rowId: turn.id }))
                  .on("blur", ThreadViewMessage.HoveredMinimapTurn({ rowId: null }))
                  .on("keydown", keydown, { preventDefault: true })
                  .class(
                    "group/strip absolute left-0 h-2 w-6 -translate-y-1/2 cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                    navigationRoom && "max-w-full",
                  )
                  .children(
                    h.span
                      .attr("aria-hidden", "true")
                      .attr("data-minimap-strip", "")
                      .style({ "--beat": `var(--beat-${5 - Math.abs((index % 10) - 5)}, 0.333)` })
                      .attr("data-in-view", index === current ? "true" : "false")
                      .class(
                        "pointer-events-none absolute top-1/2 left-0 h-0.5 w-6 origin-left -translate-y-1/2 rounded-full transition-transform duration-150 after:absolute after:inset-0 after:rounded-full after:bg-foreground/55 after:opacity-0 after:transition-opacity after:duration-150 data-[in-view=true]:after:opacity-100",
                        navigationRoom && "max-w-full",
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
                          .class("block truncate text-sm font-medium leading-5")
                          .children(preview.userText || m(msg("User message"))),
                        preview.assistantText &&
                          h.span
                            .class("mt-1 line-clamp-3 text-sm leading-5 text-muted-foreground")
                            .children(preview.assistantText),
                      ),
                  ),
            ),
        ),
    );
}
