import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId } from "@t3tools/contracts";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  CommandPaletteEvents,
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  SearchProjectFiles,
} from "../CommandPalette.ts";
import type { SidebarProject } from "../sidebar/sidebarLogic.ts";
import { ReachedEnd } from "./ProjectContentSearch.ts";

const project: SidebarProject = {
  id: ProjectId.make("bench"),
  environmentId: LOCAL_ENVIRONMENT_ID,
  title: "bench",
  workspaceRoot: "/work/bench",
  defaultProvider: null,
  defaultModel: null,
  ref: { environmentId: LOCAL_ENVIRONMENT_ID, projectId: ProjectId.make("bench") },
};

const props = {
  open: true,
  primaryEnvironmentId: LOCAL_ENVIRONMENT_ID,
  projects: [project],
  threads: [],
  theme: "dark",
} as const;

const match = (path: string, line: number) => ({
  path,
  line,
  text: `export const helper${line} = 1;`,
  ranges: [{ start: 13, end: 19 }],
});

const status = Locator.attr("data-slot", "content-search-status");

const searched = (
  query: string,
  results: ReadonlyArray<ReturnType<typeof match>>,
  truncated = false,
) =>
  ({
    submenu: "contents",
    query,
    searchQuery: query.trim(),
    searchResults: results,
    searchTruncated: truncated,
    searching: false,
    activeIndex: 0,
  }) as const;

it.effect(
  "content search counts results and files, singular when one, under file headers, as apps/web (#57737)",
  () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
      s.given((model) => ({ ...model, ...searched("helper", [match("src/a.ts", 3)]) }))
        .keepPending("theme")
        .keepPending("configs")
        .keepPending("finalPullRequests")
        .keepPending("favicons")
        .keepPending("highlighted")
        .expect(status)
        .toHaveText("1 result in 1 file")
        .expect(status)
        .toHaveAttribute("aria-live", "polite")
        .loaded("highlighted", new Map())
        .given((model) => ({
          ...model,
          ...searched(
            "helper",
            [match("src/a.ts", 3), match("src/a.ts", 9), match("README.md", 1)],
            true,
          ),
        }))
        .keepPending("theme")
        .keepPending("configs")
        .keepPending("finalPullRequests")
        .keepPending("favicons")
        .keepPending("highlighted")
        .expect(status)
        .toHaveText("3+ results in 2 files")
        .expect(HtmlLocator.role("group", { name: "src/a.ts" }))
        .toHaveText(/^a\.tssrc2/)
        .expect(Locator.tag("mark"))
        .toHaveCount(3);
    }),
);

it.effect("a file's header counts every match of the file, not only the rows shown", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    const results = Array.from({ length: 150 }, (_, index) => match("big.ts", index + 1));
    s.given((model) => ({ ...model, ...searched("helper", results) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .expectMount(ReachedEnd({}))
      .expect(Locator.inside(HtmlLocator.role("group", { name: "big.ts" }), Locator.text("150")))
      .toExist();
  }),
);

it.effect("ArrowUp scrolls the row it lands on into view, clear of its sticky file header", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({
      ...model,
      ...searched("helper", [match("src/a.ts", 3), match("src/b.ts", 9)]),
      activeIndex: 1,
    }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .keydown(HtmlLocator.role("combobox"), "ArrowUp")
      .expectExact(HtmlCommand.ScrollIntoView)
      .resolve(HtmlCommand.ScrollIntoView, { found: true })
      .expect(HtmlLocator.role("option", { name: /helper3/ }))
      .toHaveAttribute("aria-selected", "true")
      // With the viewport's scroll padding, this margin keeps the row below its file's sticky header.
      .expect(HtmlLocator.role("option", { name: /helper3/ }))
      .toHaveAttribute("class", /scroll-mt-2/);
  }),
);

const field = HtmlLocator.role("combobox");
const NO_OPTIONS = { caseSensitive: false, wholeWord: false, useRegex: false };
const search = (query: string, options = NO_OPTIONS) =>
  SearchProjectFiles.make({ mode: "contents", cwd: "/work/bench", query, options });

it.effect("the regex toggle searches again with it on, and says when the pattern isn't one", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({ ...model, ...searched("a(", [match("src/a.ts", 3)]) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .click(HtmlLocator.role("button", { name: "Use regular expression" }))
      .expectExact(search("a(", { ...NO_OPTIONS, useRegex: true }))
      .expect(HtmlLocator.role("button", { name: "Use regular expression" }))
      .toHaveAttribute("aria-pressed", "true")
      .resolve(
        SearchProjectFiles,
        CommandPaletteMessage.FoundProjectMatches({
          query: "a(",
          results: [match("src/a.ts", 3)],
          truncated: false,
          invalidRegex: true,
        }),
      )
      .keepPending("highlighted")
      .expect(status)
      .toHaveText("Invalid regular expression");
  }),
);

it.effect("the last matches stay while the next query runs, and open only once it answers", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({ ...model, ...searched("helper", [match("src/a.ts", 3)]) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .type(field, "helper3")
      .expectExact(search("helper3"))
      .expect(HtmlLocator.role("option", { name: /helper3/ }))
      .toBeDisabled()
      .keydown(field, "Enter")
      .resolve(
        SearchProjectFiles,
        CommandPaletteMessage.FoundProjectMatches({
          query: "helper3",
          results: [match("src/a.ts", 3)],
          truncated: false,
          invalidRegex: false,
        }),
      )
      .expect(HtmlLocator.role("option", { name: /helper3/ }))
      .toBeDisabled(false)
      .keydown(field, "Enter")
      // One open: the Enter pressed while it searched did nothing.
      .emitted(
        CommandPaletteEvents.RequestedOpenFile({ cwd: "/work/bench", path: "src/a.ts", line: 3 }),
        CommandPaletteEvents.RequestedClose(),
      );
  }),
);

it.effect("a query over the server's limit says so and doesn't search", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({ ...model, ...searched("helper", [match("src/a.ts", 3)]) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .type(field, "x".repeat(257))
      .expect(status)
      .toHaveText("Search is limited to 256 characters.")
      .expect(HtmlLocator.role("option"))
      .toHaveCount(0);
  }),
);

it.effect("the file picker sets typed letters bold, an accented one whole when typed without", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({
      ...model,
      submenu: "files",
      query: "cafe",
      searchQuery: "cafe",
      searchResults: [{ path: "docs/café.md", line: 0, text: "", ranges: [] }],
      searching: false,
      activeIndex: 0,
    }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .expect(Locator.and(Locator.tag("strong"), Locator.text("café")))
      .toExist();
  }),
);
