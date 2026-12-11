import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { BrowserHost } from "effect/ui/html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

import { AppNoDeps, appHostLayer } from "./components/App.ts";
import type { ShellState } from "./model.ts";
import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

const COUNT = 300;
const pad = (index: number) => String(index).padStart(3, "0");

// Hundreds of projects, as a long-lived install collects them.
const shell: ShellState = {
  projects: Array.from({ length: COUNT }, (_, index) => ({
    id: ProjectId.make(`p${index}`),
    environmentId: memoryEnvironmentId,
    title: `project-${pad(index)}`,
    workspaceRoot: `/workspace/project-${pad(index)}`,
    defaultProvider: ProviderInstanceId.make("devReplay"),
    defaultModel: "showcase",
  })),
  threads: [
    {
      id: ThreadId.make("thread"),
      environmentId: memoryEnvironmentId,
      projectId: ProjectId.make("p0"),
      title: "A thread",
      status: "idle",
      provider: ProviderInstanceId.make("devReplay"),
      model: "showcase",
      interactionMode: "default",
      runtimeMode: "full-access",
      branch: "main",
      updatedAt: "2026-11-25T21:00:00.000Z",
      latestMessagePreview: null,
      hasPendingApproval: false,
      lastError: null,
    },
  ],
};

const layer = Layer.merge(
  LayersFixtures.makeBrowser({ url: "/", server: { shell } }),
  appHostLayer,
);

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
  /** Rows left for "project-29": its ten projects, and the sidebar keeps Add and All. */
  readonly narrowed: number;
}

const PICKERS: ReadonlyArray<Picker> = [
  {
    name: "the sidebar project filter",
    go: newThread,
    trigger: () => page.getByRole("button", { name: "Projects", exact: true }),
    last: `project-${pad(COUNT - 1)}`,
    narrowed: 12,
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
          )
          .toContain(picker.last);
        await expect.poll(() => inView(highlighted(field)!)).toBe(true);
        expect(options()).toBeLessThan(60);

        // Typing narrows the list and brings it back to its top.
        await userEvent.keyboard("project-29");
        await expect
          .poll(() => document.querySelectorAll("[data-virtual-list-item]").length)
          .toBe(picker.narrowed);
      });
    }).pipe(Effect.provide(layer)),
);
