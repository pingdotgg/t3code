import { HtmlCommand } from "effect/ui/html";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ProjectId } from "@t3tools/contracts";

import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { CommandPaletteNoDeps } from "../CommandPalette.ts";
import type { SidebarProject } from "../sidebar/sidebarLogic.ts";

const project: SidebarProject = {
  id: ProjectId.make("bench"),
  environmentId: memoryEnvironmentId,
  title: "bench",
  workspaceRoot: "/work/bench",
  defaultProvider: null,
  defaultModel: null,
  ref: { environmentId: memoryEnvironmentId, projectId: ProjectId.make("bench") },
};

const props = {
  open: true,
  primaryEnvironmentId: memoryEnvironmentId,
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

it.effect("content search counts results and files, singular when one, under file headers", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(CommandPaletteNoDeps, props);
    s.given((model) => ({ ...model, ...searched("helper", [match("src/a.ts", 3)]) }))
      .keepPending("theme")
      .keepPending("configs")
      .keepPending("favicons")
      .expect(status)
      .toHaveText("1 result in 1 file")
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
      .keepPending("favicons")
      .expect(status)
      .toHaveText("3+ results in 2 files")
      .expect(HtmlLocator.role("group", { name: "src/a.ts" }))
      .toHaveText(/^a\.tssrc2/)
      .expect(Locator.tag("mark"))
      .toHaveCount(3);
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
      .keepPending("favicons")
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
