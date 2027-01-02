import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { page, userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "../App.ts";
import { AppRoute } from "../../routes.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const SETUP = { timeout: 30_000 };

// The server's limit of 500 matches, twelve to a file.
const longResult = (count: number, query: string) =>
  Array.from({ length: count }, (_, index) => ({
    path: `src/file-${Math.floor(index / 12)}.ts`,
    lineNumber: index + 1,
    lineContent: `const ${query}${index} = ${index};`,
    matchRanges: [{ start: 6, end: 6 + query.length }],
  }));

const layer = Layer.merge(
  makeBrowserApp({
    url: "/local/thread-1",
    primary: {
      workspace: {
        contentSearches: { helper: longResult(500, "helper"), help: longResult(300, "help") },
      },
    },
  }),
  appHostLayer,
);

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const mountApp = Effect.gen(function* () {
  const container = yield* Effect.acquireRelease(
    Effect.sync(() => document.body.appendChild(document.createElement("div"))),
    (container) => Effect.sync(() => container.remove()),
  );
  yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
});

/** The palette's project search, from its shortcut, ready for a query. */
const openSearch = async () => {
  await expect
    .poll(() => document.querySelector('[data-workspace-area="composer"]'), SETUP)
    .not.toBeNull();
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  document.body.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "f",
      code: "KeyF",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
      ...(mac ? { metaKey: true } : { ctrlKey: true }),
    }),
  );
  await expect.element(page.getByText("Type to search across your project."), SETUP).toBeVisible();
  return page.getByRole("dialog").getByRole("combobox");
};

const rows = () =>
  document.querySelectorAll<HTMLElement>('[aria-label="Search project contents"] [role=option]');
/** A row's line number, its first cell. */
const lineOf = (option: HTMLElement | null) => option?.querySelector("span")?.textContent;
const row = (line: number) => [...rows()].find((option) => lineOf(option) === String(line)) ?? null;
const selected = () =>
  document.querySelector<HTMLElement>(
    '[aria-label="Search project contents"] [role=option][aria-selected=true]',
  );
const viewport = () =>
  document.querySelector<HTMLElement>('[aria-label="Search project contents"]')!;
const inView = (element: HTMLElement | null) => {
  if (element === null) return false;
  const box = element.getBoundingClientRect();
  const view = viewport().getBoundingClientRect();
  return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
};

it.live("project search mounts only the rows near the viewport of a long result, as apps/web", () =>
  Effect.gen(function* () {
    yield* mountApp;
    yield* step(async () => {
      const field = await openSearch();
      await field.fill("helper");
      await expect.poll(() => lineOf(selected()), SETUP).toBe("1");
      expect(rows().length, "mounted search rows").toBeGreaterThan(5);
      expect(rows().length, "mounted search rows").toBeLessThan(40);

      // Up from the top wraps to the last match, far below the rows first drawn.
      await userEvent.keyboard("{ArrowUp}");
      await expect.poll(() => lineOf(selected()), SETUP).toBe("500");
      await expect.poll(() => inView(selected()), SETUP).toBe(true);
      await expect.poll(() => inView(row(495)), SETUP).toBe(true);
      expect(rows().length, "mounted search rows").toBeLessThan(40);
      // A screen reader still hears where the row is in the whole list.
      expect(selected()?.getAttribute("aria-posinset")).toBe("500");
      expect(selected()?.getAttribute("aria-setsize")).toBe("500");
    });
  }).pipe(Effect.provide(layer)),
);

it.live(
  "project search keeps the selected match while scrolled away and starts new results at the top, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* mountApp;
      yield* step(async () => {
        const field = await openSearch();
        await field.fill("helper");
        await expect.poll(() => lineOf(selected()), SETUP).toBe("1");
        await userEvent.keyboard("{ArrowDown}{ArrowDown}");
        await expect.poll(() => lineOf(selected()), SETUP).toBe("3");

        viewport().scrollTop = viewport().scrollHeight / 2;
        await expect.poll(() => inView(row(255)), SETUP).toBe(true);
        // The field points at the selected row, so it stays mounted out of view.
        expect(inView(selected())).toBe(false);
        expect(field.element().getAttribute("aria-activedescendant")).toBe(selected()?.id);
        expect(rows().length, "mounted search rows").toBeLessThan(40);

        await field.fill("help");
        await expect.poll(() => selected()?.textContent, SETUP).toContain("help0 ");
        await expect.poll(() => inView(selected()), SETUP).toBe(true);
        expect(viewport().scrollTop).toBe(0);
      });
    }).pipe(Effect.provide(layer)),
);
