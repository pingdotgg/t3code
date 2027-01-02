import * as Mount from "effect/ui/Mount";
import { localeOf } from "../../i18n/messages.ts";
import * as Html from "effect/ui/html/Html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  contentSearchFileCount,
  groupContentMatches,
  splitMatchedLine,
} from "@t3tools/client-runtime/project-content-search";

import { searchLineKey, type SearchLineToken } from "../../queries/HighlightSearchLines.ts";
import type { ContentMatch, ContentSearchOptions } from "../../services/SidebarApi.ts";
import { PlainButton, ScrollArea, Spinner, Toggle, Tooltip } from "../../ui/index.ts";
import { FileTypeIcon } from "../panel/panelIcons.ts";

// apps/web's ProjectContentSearchDialog body: a count line, then matches under sticky file headers.

/** The palette's rows; the selection scrolls them into view. */
export const PaletteRowRef = Html.ref("CommandPaletteOption", "button");

// Sizes in --spacing units, matching the h-8 header, h-7 row and pb-2 group classes below.
const LIST_PADDING = 2;
const GROUP_HEADER_HEIGHT = 8;
const GROUP_PADDING = 2;
const ROW_HEIGHT = 7;
/** Rendered rows follow the scroll position in these steps, with at least one step spare each way. */
const WINDOW_STEP = 4 * ROW_HEIGHT;

/** The part of the list in view, in --spacing units: `top` in `WINDOW_STEP`s, as apps/web. */
export interface ContentSearchWindow {
  readonly top: number;
  readonly height: number;
}

/** What the h-105 palette leaves for the list, until the mount measures it. */
export const INITIAL_CONTENT_SEARCH_WINDOW: ContentSearchWindow = { top: 0, height: 73 };

const spacing = (units: number) => `calc(var(--spacing) * ${units})`;

/** The place of each group and row in the full list, in --spacing units. */
function layOut(matches: ReadonlyArray<ContentMatch>) {
  const rowTops: Array<number> = [];
  let height = LIST_PADDING;
  const groups = groupContentMatches(matches).map((group) => {
    const top = height;
    const rows = group.matches.map(({ match, resultIndex }, position) => {
      const topInGroup = GROUP_HEADER_HEIGHT + position * ROW_HEIGHT;
      rowTops[resultIndex] = top + topInGroup;
      return { match, resultIndex, topInGroup };
    });
    const groupHeight = GROUP_HEADER_HEIGHT + rows.length * ROW_HEIGHT + GROUP_PADDING;
    height += groupHeight;
    return { ...group, rows, top, height: groupHeight };
  });
  return {
    groups,
    rowTops,
    height: height + LIST_PADDING,
    // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
    lineNumberWidth: `max(2.5rem, ${Math.max(0, ...matches.map((match) => String(match.line).length))}ch)`,
  };
}

// The view renders on every highlight move, so each answer is laid out once.
const layouts = new WeakMap<ReadonlyArray<ContentMatch>, ReturnType<typeof layOut>>();
const layoutOf = (matches: ReadonlyArray<ContentMatch>) => {
  const known = layouts.get(matches);
  if (known !== undefined) return known;
  const layout = layOut(matches);
  layouts.set(matches, layout);
  return layout;
};

const isNear = (window: ContentSearchWindow, top: number, size: number) =>
  top < window.top + window.height + 2 * WINDOW_STEP && top + size > window.top - WINDOW_STEP;

/**
 * The groups and rows to render: those near the window, and the selected row wherever it is,
 * since the field points at it.
 */
function renderedGroups(
  matches: ReadonlyArray<ContentMatch>,
  window: ContentSearchWindow,
  activeIndex: number,
) {
  const layout = layoutOf(matches);
  const groups = layout.groups.flatMap((group) => {
    const rows = group.rows.filter(
      ({ resultIndex, topInGroup }) =>
        resultIndex === activeIndex || isNear(window, group.top + topInGroup, ROW_HEIGHT),
    );
    return rows.length === 0 && !isNear(window, group.top, group.height) ? [] : [{ group, rows }];
  });
  return { layout, groups };
}

/** The matches the rows near `window` show, which are the ones worth colouring. */
export const contentSearchRenderedMatches = (
  matches: ReadonlyArray<ContentMatch>,
  window: ContentSearchWindow,
  activeIndex: number,
) =>
  renderedGroups(matches, window, activeIndex).groups.flatMap(({ rows }) =>
    rows.map(({ match }) => match),
  );

/** The window of the scroll area holding the node: on scroll and resize, once per step. */
export const FollowContentSearchWindow = Mount.makeStream(
  "ProjectContentSearchWindow",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<ContentSearchWindow>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const scroller = node.closest<HTMLElement>('[data-slot="scroll-area-viewport"]');
          if (scroller === null) return () => {};
          // New matches remount the list, and start at the top, as apps/web.
          scroller.scrollTop = 0;
          let last: ContentSearchWindow | null = null;
          const update = () => {
            const unit = node.offsetHeight / Number(node.dataset.units);
            if (!(unit > 0)) return;
            const next = {
              top: Math.floor(scroller.scrollTop / unit / WINDOW_STEP) * WINDOW_STEP,
              height: Math.ceil(scroller.clientHeight / unit),
            };
            if (last !== null && last.top === next.top && last.height === next.height) return;
            last = next;
            Queue.offerUnsafe(queue, next);
          };
          scroller.addEventListener("scroll", update, { passive: true });
          const observer =
            typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
          observer?.observe(scroller);
          observer?.observe(node);
          update();
          return () => {
            scroller.removeEventListener("scroll", update);
            observer?.disconnect();
          };
        }),
        (cleanup) => Effect.sync(cleanup),
      ),
    ),
);

/** apps/web's status line over the matches. */
export function ContentSearchStatus<Msg>(
  h: Html.H<Msg>,
  m: M,
  input: {
    readonly searching: boolean;
    readonly error: string | null;
    readonly invalidRegex: boolean;
    readonly matches: ReadonlyArray<ContentMatch>;
    readonly truncated: boolean;
  },
) {
  const results = input.matches.length.toLocaleString(localeOf(m));
  const fileCount = contentSearchFileCount(input.matches);
  const files = fileCount.toLocaleString(localeOf(m));
  return h.div
    .attr("data-slot", "content-search-status")
    .attr("aria-live", "polite")
    .class("flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground")
    .children(
      input.searching
        ? h.span
            .class("flex items-center gap-2")
            .children(Spinner(h, { resolve: m }), m(msg("Searching…")))
        : input.error !== null
          ? h.span.class("text-destructive").children(input.error)
          : input.invalidRegex
            ? h.span.class("text-destructive").children(m(msg("Invalid regular expression")))
            : input.truncated
              ? m(
                  msg`${{ results }}+ results in ${{ files }} ${plural({ fileCount }, { one: "file", other: "files" })}`,
                )
              : m(
                  msg`${{ results }} ${plural({ resultCount: input.matches.length }, { one: "result", other: "results" })} in ${{ files }} ${plural({ fileCount }, { one: "file", other: "files" })}`,
                ),
    );
}

/** The matches grouped under sticky file headers; `ids[i]` is result `i`'s palette row id. */
export function ContentSearchResults<Msg>(
  h: Html.H<Msg>,
  input: {
    readonly matches: ReadonlyArray<ContentMatch>;
    /** The listbox's accessible name. */
    readonly label: string;
    readonly ids: ReadonlyArray<string>;
    readonly activeIndex: number;
    /** The part of the list in view, as `FollowContentSearchWindow` reports it. */
    readonly window: ContentSearchWindow;
    /** Each answer's own list, so new matches start at the top. */
    readonly generation: number;
    /** While a search runs, its last matches show but don't open, as apps/web. */
    readonly disabled: boolean;
    readonly tokens: AsyncResult.AsyncResult<
      ReadonlyMap<string, ReadonlyArray<SearchLineToken>>,
      never
    >;
    readonly onHover: (index: number) => Msg;
    readonly onPress: (id: string) => Msg;
    readonly onScrolled: (window: ContentSearchWindow) => Msg;
  },
) {
  const { layout, groups } = renderedGroups(input.matches, input.window, input.activeIndex);
  const lineNumberWidth = layout.lineNumberWidth;
  const colours = AsyncResult.isSuccess(input.tokens) ? input.tokens.value : undefined;
  return ScrollArea.Root(h, {
    key: "content-search-scroll",
    view: (scrollArea) =>
      ScrollArea.Area(h, scrollArea)
        .class("min-h-0 flex-1")
        .children(
          ScrollArea.Viewport(h, scrollArea)
            .attr("id", "command-palette-results")
            .attr("role", "listbox")
            .attr("aria-label", input.label)
            .class(ScrollArea.FADE)
            .children(
              // The list's full height, holding only the rows near the viewport and the selected one.
              h.div
                .key(`content-search-list:${input.generation}`)
                .attr("data-units", String(layout.height))
                .class("relative")
                .style({ height: spacing(layout.height) })
                .onMount(FollowContentSearchWindow({}).pipe(Mount.map(input.onScrolled)))
                .children(
                  groups.map(({ group, rows }) =>
                    h.section
                      .key(group.path)
                      .attr("role", "group")
                      .attr("aria-label", group.path)
                      .class("absolute inset-x-0 pb-2")
                      .style({ top: spacing(group.top), height: spacing(group.height) })
                      .children(
                        h.div
                          .attr("role", "presentation")
                          .class(
                            "sticky top-0 z-10 flex h-8 items-center gap-2 bg-popover/95 px-3 text-xs backdrop-blur-sm",
                          )
                          .children(
                            FileTypeIcon(h, group.path, 14),
                            h.span.class("font-medium text-foreground").children(group.name),
                            group.directory !== "" &&
                              h.span
                                .attr("dir", "ltr")
                                .class("min-w-0 truncate text-muted-foreground")
                                .children(group.directory),
                            h.span
                              .class(
                                "ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground",
                              )
                              .children(String(group.matches.length)),
                          ),
                        rows.map(({ match, resultIndex, topInGroup }) => {
                          const id = input.ids[resultIndex] ?? String(resultIndex);
                          const active = resultIndex === input.activeIndex;
                          return (
                            PlainButton(h, {
                              onPress: input.onPress(id),
                              props: { disabled: input.disabled },
                            })
                              .key(id)
                              .ref(PaletteRowRef.at(id))
                              .attr("id", `palette-item-${id}`)
                              .attr("role", "option")
                              .attr("aria-selected", active ? "true" : "false")
                              .attr("aria-posinset", String(resultIndex + 1))
                              .attr("aria-setsize", String(input.matches.length))
                              .attr("data-active", active ? "true" : undefined)
                              .on("pointermove", input.onHover(resultIndex))
                              // scroll-mt-2 plus the viewport's 1.5rem scroll padding clears the sticky header.
                              .class(
                                "absolute inset-x-0 flex h-7 w-full min-w-0 scroll-mt-2 cursor-pointer items-center gap-3 px-3 text-left font-mono text-xs outline-none hover:bg-accent/60 data-disabled:pointer-events-none",
                                active &&
                                  "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                              )
                              .style({ top: spacing(topInGroup) })
                              .children(
                                h.span
                                  .class(
                                    "shrink-0 text-right tabular-nums text-muted-foreground/70",
                                  )
                                  .style({ width: lineNumberWidth })
                                  .children(String(match.line)),
                                h.span
                                  .attr("dir", "ltr")
                                  .class("min-w-0 flex-1 truncate whitespace-pre")
                                  .children(
                                    splitMatchedLine(
                                      match.text,
                                      match.ranges,
                                      colours?.get(searchLineKey(match)) ?? [
                                        { content: match.text, offset: 0 },
                                      ],
                                    ).map((run) =>
                                      (run.matched
                                        ? h.mark.class("rounded-xs bg-primary/25 text-inherit")
                                        : h.span
                                      )
                                        .attr("style", tokenStyle(run.token))
                                        .children(run.text),
                                    ),
                                  ),
                              )
                          );
                        }),
                      ),
                  ),
                ),
            ),
          ScrollArea.Scrollbar(h, scrollArea),
        ),
  });
}

/** apps/web's tokenStyle: a token's colour, and its italic, bold and underline bits. */
const tokenStyle = (token: {
  readonly color?: string | undefined;
  readonly fontStyle?: number | undefined;
}) => {
  const fontStyle = token.fontStyle ?? 0;
  const style = [
    token.color === undefined ? "" : `color:${token.color}`,
    fontStyle & 1 ? "font-style:italic" : "",
    fontStyle & 2 ? "font-weight:700" : "",
    fontStyle & 4 ? "text-decoration:underline" : "",
  ]
    .filter((part) => part !== "")
    .join(";");
  return style === "" ? undefined : style;
};

type SearchOption = keyof ContentSearchOptions;

/** apps/web's Match case, Match whole word and Use regular expression toggles in the field. */
export function ContentSearchOptionToggles<Msg>(
  h: Html.H<Msg>,
  m: M,
  input: {
    readonly options: ContentSearchOptions;
    readonly onToggle: (option: SearchOption) => Msg;
  },
) {
  const toggle = (option: SearchOption, label: string, glyph: string) =>
    Tooltip.Trigger(h, {
      key: `content-search-${option}`,
      label,
      render: (trigger) =>
        Toggle(h, {
          pressed: input.options[option],
          variant: "segmented",
          size: "segmented",
          onPressedChange: () => input.onToggle(option),
          element: trigger(h.button),
        })
          .attr("aria-label", label)
          // Keeps focus in the field, as apps/web's onMouseDown.
          .on("mousedown", () => undefined, { preventDefault: "always" })
          .children(
            h.span
              .class(
                "font-mono",
                option === "wholeWord" && "underline decoration-2 underline-offset-2",
              )
              .children(glyph),
          ),
    });
  return h.div
    .class(
      "absolute inset-e-0.5 top-1/2 flex shrink-0 -translate-y-1/2 items-center gap-0.5 rounded-lg border bg-muted/30 p-0.5",
    )
    .children(
      toggle("caseSensitive", m(msg("Match case")), "Aa"),
      toggle("wholeWord", m(msg("Match whole word")), "ab"),
      toggle("useRegex", m(msg("Use regular expression")), ".*"),
    );
}
