import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId } from "@t3tools/contracts/baseSchemas";

import { LOCAL_ENVIRONMENT_ID } from "../../../testkit/fixtures/ViewModels.ts";
import {
  CommandPaletteMessage,
  CommandPaletteNoDeps,
  SearchProjectFiles,
} from "../CommandPalette.ts";
import { FollowContentSearchWindow } from "./ProjectContentSearch.ts";
import { CommandPaletteEvents } from "./commandPaletteSchema.ts";
import type { SidebarProject } from "../sidebar/sidebarLogic.ts";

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

/** The rows follow the scroll position, which a scene has none of. */
const following = FollowContentSearchWindow({});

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
        .expectMount(following)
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
        .expectMount(following)
        .expect(status)
        .toHaveText("3+ results in 2 files")
        .expect(HtmlLocator.role("group", { name: "src/a.ts" }))
        .toHaveText(/^a\.tssrc2/)
        // apps/web: a screen reader hears the highlighted match in the named results list.
        .expect(field)
        .toHaveAttribute("aria-activedescendant", /^palette-item-/)
        .expect(
          Locator.inside(
            HtmlLocator.role("listbox", { name: "Search project contents" }),
            Locator.attr("aria-selected", "true"),
          ),
        )
        .toHaveCount(1)
        .expect(Locator.tag("mark"))
        .toHaveCount(3);
    }),
);

const field = HtmlLocator.role("combobox");
const NO_OPTIONS = { caseSensitive: false, wholeWord: false, useRegex: false };
const search = (query: string, options = NO_OPTIONS) =>
  SearchProjectFiles.make({ mode: "contents", cwd: "/work/bench", query, options });

it.effect("the last matches stay while the next query runs, and open only once it answers", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({ ...model, ...searched("helper", [match("src/a.ts", 3)]) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("finalPullRequests")
      .keepPending("favicons")
      .keepPending("highlighted")
      .expectMount(following)
      .type(field, "helper3")
      .expectExact(search("helper3"))
      .expect(HtmlLocator.role("option", { name: /helper3/ }))
      .toBeDisabled()
      .keydown(field, "Enter")
      .resolve(
        SearchProjectFiles,
        CommandPaletteMessage.FoundProjectMatches({
          cwd: "/work/bench",
          query: "helper3",
          results: [match("src/a.ts", 3)],
          truncated: false,
          invalidRegex: false,
        }),
      )
      // A new answer is a new list, which starts at the top.
      .expectMount(following)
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
      .expectMount(following)
      .type(field, "x".repeat(257))
      .expect(status)
      .toHaveText("Search is limited to 256 characters.")
      .expect(HtmlLocator.role("option"))
      .toHaveCount(0);
  }),
);
