import * as Router from "effect/ui/Router";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import { AppRoute } from "./routes.ts";
import {
  CODEX_ENCODED,
  project as projectRow,
  provider,
  thread as threadRow,
} from "../testkit/FakeServer.ts";
import { makeBrowserApp } from "../testkit/PlayApp.ts";

const COUNT = 300;
const pad = (index: number) => String(index).padStart(3, "0");

// Hundreds of projects, as a long-lived install collects them.
const shell = {
  projects: Array.from({ length: COUNT }, (_, index) =>
    projectRow({
      id: `p${index}`,
      title: `project-${pad(index)}`,
      workspaceRoot: `/workspace/project-${pad(index)}`,
    }),
  ),
  threads: [threadRow({ id: "thread", projectId: "p0", title: "A thread", branch: "main" })],
};

const layer = Layer.merge(makeBrowserApp({ url: "/", primary: { shell } }), appHostLayer);

const mountApp = (go: (router: Router.Router) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    yield* go(yield* Router.Router);
  });

const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const SETUP = { timeout: 30_000 };

const newThread = (router: Router.Router) =>
  router
    .push(AppRoute.NewThread())
    .pipe(
      Effect.andThen(
        step(() => expect.poll(() => router.location().url, SETUP).toMatch(/^\/draft\//)),
      ),
    );

interface Picker {
  readonly name: string;
  readonly go: (router: Router.Router) => Effect.Effect<void>;
  readonly trigger: () => Locator;
  /** The row the up arrow wraps to from the top, the list's last. */
  readonly last: string;
  /** Rows left for "project-29": its ten projects. */
  readonly narrowed: number;
}

const PICKERS: ReadonlyArray<Picker> = [
  {
    name: "the sidebar project filter",
    go: newThread,
    trigger: () => page.getByRole("button", { name: "Projects", exact: true }),
    last: `project-${pad(COUNT - 1)}`,
    narrowed: 10,
  },
  {
    name: "the new thread project picker",
    go: newThread,
    trigger: () => page.getByRole("heading", { level: 1 }).getByRole("button").first(),
    last: "Add project",
    narrowed: 10,
  },
  {
    name: "the Settings project scope picker",
    go: (router) => router.push(AppRoute.SettingsSection({ params: { section: "threads" } })),
    trigger: () => page.getByRole("button", { name: /^Project scope: / }),
    last: `project-${pad(COUNT - 1)}`,
    narrowed: 10,
  },
];

const highlighted = (search: HTMLElement) => {
  const id = search.getAttribute("aria-activedescendant");
  return id === null ? null : document.getElementById(id);
};

const inView = (element: Element) => {
  const box = element.getBoundingClientRect();
  const scroller = element.closest("[data-slot=virtual-list-viewport]");
  if (scroller === null) return false;
  const view = scroller.getBoundingClientRect();
  return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
};

it.live.each(PICKERS)(
  "$name draws only the rows near view and scrolls to a row the keys reach, as apps/web",
  (picker) =>
    Effect.gen(function* () {
      yield* mountApp(picker.go);
      yield* step(async () => {
        await expect.element(picker.trigger(), SETUP).toBeVisible();
        await picker.trigger().click();
        const search = page.getByLabelText("Search projects");
        await expect.element(search, SETUP).toBeVisible();
        const options = () => document.querySelectorAll("[data-virtual-list-item]").length;
        expect(options()).toBeGreaterThan(5);
        expect(options()).toBeLessThan(60);

        const field = search.element();
        if (!(field instanceof HTMLElement)) throw new Error("no search field");
        field.focus();
        // Up from the top wraps to the last row, far below the rows drawn.
        await userEvent.keyboard("{ArrowUp}");
        await expect
          .poll(
            () => highlighted(field)?.getAttribute("aria-label") ?? highlighted(field)?.textContent,
            SETUP,
          )
          .toContain(picker.last);
        // The list scrolls to the row in a later frame, which a loaded run can push past a second.
        await expect.poll(() => inView(highlighted(field)!), SETUP).toBe(true);
        expect(options()).toBeLessThan(60);

        // Typing narrows the list and brings it back to its top.
        await userEvent.keyboard("project-29");
        await expect
          .poll(() => document.querySelectorAll("[data-virtual-list-item]").length, SETUP)
          .toBe(picker.narrowed);
      });
    }).pipe(Effect.provide(layer)),
);

// Hundreds of skills, as a user with many installed collects them.
const skillLayer = Layer.merge(
  makeBrowserApp({
    url: "/",
    primary: {
      shell,
      serverConfig: {
        providers: [
          provider({
            ...CODEX_ENCODED,
            skills: Array.from({ length: 500 }, (_, index) => ({
              name: `skill-${pad(index)}`,
              path: `/skills/skill-${pad(index)}/SKILL.md`,
              enabled: true,
            })),
          }),
        ],
      },
    },
  }),
  appHostLayer,
);

it.live(
  "the $ suggestions draw only the rows near view and scroll to a row the keys reach, as apps/web",
  () =>
    Effect.gen(function* () {
      yield* mountApp(newThread);
      yield* step(async () => {
        const prompt = page.getByRole("textbox", { name: "Message" });
        await expect.element(prompt, SETUP).toBeVisible();
        await prompt.click();
        await userEvent.keyboard("$");
        const menu = page.getByRole("listbox", { name: /skills/i });
        await expect.element(menu, SETUP).toBeVisible();
        const rows = () => menu.element().querySelectorAll("[role=option]");
        expect(rows().length).toBeGreaterThan(5);
        expect(rows().length).toBeLessThan(60);
        expect(rows()[0]?.getAttribute("aria-setsize")).toBe("500");

        // Up from the top wraps to the last skill, far below the rows drawn.
        await userEvent.keyboard("{ArrowUp}");
        const last = () =>
          menu.element().querySelector<HTMLElement>("[role=option][aria-selected=true]");
        await expect.poll(() => last()?.getAttribute("aria-label"), SETUP).toContain("skill-499");
        expect(last()?.getAttribute("aria-posinset")).toBe("500");
        await expect.poll(() => inView(last()!), SETUP).toBe(true);
        expect(rows().length).toBeLessThan(60);
      });
    }).pipe(Effect.provide(skillLayer)),
);
