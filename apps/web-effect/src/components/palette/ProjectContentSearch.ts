import { Mount } from "effect/ui";
import { Html } from "effect/ui/html";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { msg, plural } from "gt-i18n";
import type { M } from "gt-i18n";
import {
  contentSearchFileCount,
  groupContentMatches,
  splitMatchedLine,
} from "@t3tools/client-runtime/project-content-search";

import type { ContentMatch } from "../../services/SidebarApi.ts";
import { PlainButton, ScrollArea, Spinner } from "../../ui/index.ts";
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
const ReachedEnd = Mount.makeStream(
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
    readonly matches: ReadonlyArray<ContentMatch>;
    readonly truncated: boolean;
  },
) {
  const results = input.matches.length.toLocaleString();
  const fileCount = contentSearchFileCount(input.matches);
  const files = fileCount.toLocaleString();
  return h.div
    .attr("data-slot", "content-search-status")
    .class("flex h-9 shrink-0 items-center border-b px-3 text-xs text-muted-foreground")
    .children(
      input.searching
        ? h.span
            .class("flex items-center gap-2")
            .children(Spinner(h, { resolve: m }), m(msg("Searching…")))
        : input.error !== null
          ? h.span.class("text-destructive").children(input.error)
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
    readonly ids: ReadonlyArray<string>;
    readonly activeIndex: number;
    readonly shown: number;
    readonly onHover: (index: number) => Msg;
    readonly onPress: (id: string) => Msg;
    readonly onReachedEnd: Msg;
  },
) {
  const groups = groupContentMatches(input.matches.slice(0, input.shown));
  return ScrollArea.Root(h, {
    key: "content-search-scroll",
    view: (scrollArea) =>
      ScrollArea.Area(h, scrollArea)
        .class("min-h-0 flex-1")
        .children(
          ScrollArea.Viewport(h, scrollArea)
            .attr("id", "command-palette-results")
            .attr("role", "listbox")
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
                              .class("min-w-0 truncate text-muted-foreground")
                              .children(group.directory),
                          h.span
                            .class(
                              "ml-auto rounded-full bg-muted px-1.5 py-0.5 tabular-nums text-3xs text-muted-foreground",
                            )
                            .children(String(group.matches.length)),
                        ),
                      group.matches.map(({ match, resultIndex }) => {
                        const id = input.ids[resultIndex] ?? String(resultIndex);
                        const active = resultIndex === input.activeIndex;
                        return (
                          PlainButton(h, { onPress: input.onPress(id) })
                            .key(id)
                            .ref(PaletteRowRef.at(id))
                            .attr("id", `palette-item-${id}`)
                            .attr("role", "option")
                            .attr("aria-selected", active ? "true" : "false")
                            .attr("data-active", active ? "true" : undefined)
                            .on("pointermove", input.onHover(resultIndex))
                            // scroll-mt-2 plus the viewport's 1.5rem scroll padding clears the sticky header.
                            .class(
                              "flex h-7 w-full min-w-0 scroll-mt-2 cursor-pointer items-center gap-3 px-3 text-left font-mono text-xs outline-none hover:bg-accent/60",
                              active && "bg-accent text-accent-foreground",
                            )
                            .children(
                              h.span
                                .class(
                                  "w-10 shrink-0 text-right tabular-nums text-muted-foreground/70",
                                )
                                .children(String(match.line)),
                              h.span
                                .class("min-w-0 flex-1 truncate whitespace-pre")
                                .children(
                                  splitMatchedLine(match.text, match.ranges).map((run) =>
                                    run.matched
                                      ? h.mark
                                          .class("rounded-xs bg-primary/25 text-inherit")
                                          .children(run.text)
                                      : run.text,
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
