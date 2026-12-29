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

/** Rendering every one of up to 500 rows at once stalls the UI, so rows show in windows. */
export const CONTENT_SEARCH_WINDOW = 100;

/** How many rows show: the window, stretched to keep the keyboard selection rendered. */
export const contentSearchShown = (visible: number, activeIndex: number) =>
  activeIndex >= visible ? activeIndex + CONTENT_SEARCH_WINDOW : visible;

/** Emits once the node scrolls into view. */
export const ReachedEnd = Mount.makeStream(
  "ProjectContentSearchReachedEnd",
  { args: {} },
  (node: HTMLElement) =>
    Stream.callback<void>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          if (typeof IntersectionObserver === "undefined") return () => {};
          const observer = new IntersectionObserver((entries) => {
            if (entries.some((entry) => entry.isIntersecting)) Queue.offerUnsafe(queue, undefined);
          });
          observer.observe(node);
          return () => observer.disconnect();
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
    readonly shown: number;
    /** While a search runs, its last matches show but don't open, as apps/web. */
    readonly disabled: boolean;
    readonly tokens: AsyncResult.AsyncResult<
      ReadonlyMap<string, ReadonlyArray<SearchLineToken>>,
      never
    >;
    readonly onHover: (index: number) => Msg;
    readonly onPress: (id: string) => Msg;
    readonly onReachedEnd: Msg;
  },
) {
  const visibleMatches = input.matches.slice(0, input.shown);
  const groups = groupContentMatches(visibleMatches);
  // Widen the line number column past five digits so numbers from 100,000 up stay inside it.
  const lineNumberWidth = `max(2.5rem, ${Math.max(0, ...visibleMatches.map((match) => String(match.line).length))}ch)`;
  // A file's badge counts all its matches, not only the rows shown so far.
  const matchCounts = new Map<string, number>();
  for (const { path } of input.matches) matchCounts.set(path, (matchCounts.get(path) ?? 0) + 1);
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
              h.div.class("py-2").children(
                groups.map((group) =>
                  h.section
                    .key(group.path)
                    .attr("role", "group")
                    .attr("aria-label", group.path)
                    .class("pb-2")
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
                            .children(String(matchCounts.get(group.path) ?? group.matches.length)),
                        ),
                      group.matches.map(({ match, resultIndex }) => {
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
                            .attr("data-active", active ? "true" : undefined)
                            .on("pointermove", input.onHover(resultIndex))
                            // scroll-mt-2 plus the viewport's 1.5rem scroll padding clears the sticky header.
                            .class(
                              "flex h-7 w-full min-w-0 scroll-mt-2 cursor-pointer items-center gap-3 px-3 text-left font-mono text-xs outline-none hover:bg-accent/60 data-disabled:pointer-events-none",
                              active &&
                                "bg-accent text-accent-foreground forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2",
                            )
                            .children(
                              h.span
                                .class("shrink-0 text-right tabular-nums text-muted-foreground/70")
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
                input.matches.length > input.shown &&
                  h.div
                    .key(`more:${input.shown}`)
                    .attr("aria-hidden", "true")
                    .class("h-8")
                    .onMount(ReachedEnd({}).pipe(Mount.map(() => input.onReachedEnd))),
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
