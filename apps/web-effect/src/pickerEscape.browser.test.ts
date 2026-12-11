import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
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

// One repository, cloned on this machine and on the build box, so either can run its threads.
const repository = {
  canonicalKey: "github.com/pingdotgg/t3code",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "git@github.com:pingdotgg/t3code.git",
  },
  displayName: "t3code",
};

const shellOn = (environmentId: EnvironmentId, project: string, title: string): ShellState => ({
  projects: [
    {
      id: ProjectId.make(project),
      environmentId,
      title,
      repositoryIdentity: repository,
      workspaceRoot: `/workspace/${title}`,
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [
    {
      id: ThreadId.make(`${project}-thread`),
      environmentId,
      projectId: ProjectId.make(project),
      title: `${title} thread`,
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
});

const remote = EnvironmentId.make("remote-env");

const twoMachines = Layer.merge(
  LayersFixtures.makeBrowser({
    url: "/",
    environments: [
      LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
      {
        environmentId: remote,
        label: "Build box",
        primary: false,
        phase: "connected",
        error: null,
        address: "https://build-box.example",
      },
    ],
    seeds: { "remote-env": { shell: shellOn(remote, "proj-box", "t3code-box") } },
    server: { shell: shellOn(memoryEnvironmentId, "proj-local", "t3code") },
  }),
  appHostLayer,
);

/** The app in a real page at the route `go` pushes, for the test's scope. */
const mountApp = (go: (router: Router.Router) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(AppNoDeps, Router.props(AppRoute), container));
    yield* go(yield* Router.Router);
  });

/** A browser step: the page's keyboard, pointer, locators and assertions are promises. */
const step = <A>(run: () => Promise<A>) => Effect.promise(run);

const SETUP = { timeout: 30_000 };

/** New thread, once its draft has opened: `/new` replaces itself with `/draft/<id>`. */
const newThread = (router: Router.Router) =>
  router.push(AppRoute.NewThread()).pipe(
    Effect.andThen(
      step(async () => {
        // Opening the draft and loading its editor take seconds on a loaded machine.
        await expect.poll(() => router.location().url, SETUP).toMatch(/^\/draft\//);
        // The prompt editor loads late and focuses itself as it attaches.
        await expect
          .poll(() => document.querySelector('[data-editor-loaded="true"]'), SETUP)
          .not.toBe(null);
      }),
    ),
  );

const focusOn = (locator: Locator) => {
  const element = locator.element();
  if (element instanceof HTMLElement) element.focus();
};

const focusIsIn = (locator: Locator) => locator.element().contains(document.activeElement);

interface Picker {
  readonly name: string;
  readonly go: (router: Router.Router) => Effect.Effect<void>;
  /** Where focus starts, and where apps/web returns it once Escape closes the picker. */
  readonly trigger: () => Locator;
  readonly popup: () => Locator;
  /** A pin inside the picker. */
  readonly pin: () => Locator;
  /** What the pin turns into once pressed; the memory servers do not organize projects. */
  readonly unpin?: () => Locator;
  /** What stays open behind the picker. */
  readonly behind?: () => Locator;
}

const PICKERS: ReadonlyArray<Picker> = [
  {
    name: "the Run on menu in New thread",
    go: newThread,
    trigger: () => page.getByRole("button", { name: "Run on", exact: true }),
    popup: () => page.getByRole("menu", { name: "Run on" }),
    pin: () => page.getByRole("button", { name: "Pin Build box" }),
    unpin: () => page.getByRole("button", { name: "Unpin Build box" }),
  },
  {
    name: "the Usage environment filter",
    go: (router) => router.push(AppRoute.Usage()),
    trigger: () => page.getByRole("button", { name: /All environments/ }),
    popup: () => page.getByRole("menu"),
    pin: () => page.getByRole("button", { name: "Pin Build box" }),
    unpin: () => page.getByRole("button", { name: "Unpin Build box" }),
  },
  {
    name: "the Settings environment scope picker",
    go: (router) => router.push(AppRoute.SettingsSection({ params: { section: "labs" } })),
    trigger: () => page.getByRole("button", { name: /^Environment scope: / }),
    popup: () => page.getByRole("menu"),
    pin: () => page.getByRole("button", { name: "Pin Build box" }),
    unpin: () => page.getByRole("button", { name: "Unpin Build box" }),
    behind: () => page.getByRole("dialog", { name: "Settings" }),
  },
  {
    name: "the sidebar project filter",
    go: newThread,
    trigger: () => page.getByRole("button", { name: "Projects", exact: true }),
    popup: () => page.getByRole("listbox", { name: "Projects" }),
    pin: () => page.getByTitle(/^Pin t3code/),
  },
  {
    name: "the new thread project picker",
    go: newThread,
    trigger: () => page.getByRole("heading", { level: 1 }).getByRole("button", { name: "t3code" }),
    popup: () => page.getByRole("listbox"),
    pin: () => page.getByTitle(/^Pin t3code/),
  },
];

it.live.each(PICKERS)("Escape closes $name and refocuses its trigger, as apps/web", (picker) =>
  Effect.gen(function* () {
    yield* mountApp(picker.go);
    yield* step(async () => {
      const trigger = picker.trigger();
      await expect.element(trigger).toBeVisible();
      focusOn(trigger);
      await userEvent.keyboard("{Enter}");
      await expect.element(picker.popup()).toBeVisible();
      await userEvent.keyboard("{ArrowDown}");
      expect(document.activeElement).not.toBe(trigger.element());
      await userEvent.keyboard("{Escape}");
      await expect.element(picker.popup()).not.toBeInTheDocument();
      expect(document.activeElement).toBe(trigger.element());
      if (picker.behind) await expect.element(picker.behind()).toBeVisible();
    });
  }).pipe(Effect.provide(twoMachines)),
);

it.live.each(PICKERS)("Escape after pressing a pin closes $name, as apps/web", (picker) =>
  Effect.gen(function* () {
    yield* mountApp(picker.go);
    yield* step(async () => {
      const trigger = picker.trigger();
      await trigger.click();
      await expect.element(picker.popup()).toBeVisible();
      await picker.pin().click();
      if (picker.unpin) await expect.element(picker.unpin()).toBeVisible();
      await expect.element(picker.popup()).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(picker.popup()).not.toBeInTheDocument();
      expect(document.activeElement).toBe(trigger.element());
      if (picker.behind) await expect.element(picker.behind()).toBeVisible();
    });
  }).pipe(Effect.provide(twoMachines)),
);

// The palette's dialog takes its submenu's name; its search box is there throughout.
const palette = () => page.getByRole("combobox", { name: "Command palette search" });
const composer = () => page.getByRole("textbox", { name: "Message" });

it.live("Escape closes the command palette and refocuses the composer, as apps/web", () =>
  Effect.gen(function* () {
    yield* mountApp(newThread);
    yield* step(async () => {
      await expect.element(composer(), SETUP).toBeVisible();
      focusOn(composer());
      await userEvent.keyboard("{ControlOrMeta>}k{/ControlOrMeta}");
      await expect.element(palette(), SETUP).toBeVisible();
      await userEvent.keyboard("{ArrowDown}");
      await userEvent.keyboard("{Escape}");
      await expect.element(palette()).not.toBeInTheDocument();
      expect(focusIsIn(composer())).toBe(true);
    });
  }).pipe(Effect.provide(twoMachines)),
);

it.live("Escape in a submenu closes the command palette, not just the submenu, as apps/web", () =>
  Effect.gen(function* () {
    yield* mountApp(newThread);
    yield* step(async () => {
      await expect.element(composer(), SETUP).toBeVisible();
      focusOn(composer());
      await userEvent.keyboard("{ControlOrMeta>}k{/ControlOrMeta}");
      await expect.element(palette(), SETUP).toBeVisible();
      await userEvent.keyboard("Add project");
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("option", { name: "Build box" }), SETUP).toBeVisible();
      await userEvent.keyboard("{ArrowDown}");
      await userEvent.keyboard("{Escape}");
      await expect.element(palette()).not.toBeInTheDocument();
      expect(focusIsIn(composer())).toBe(true);
    });
  }).pipe(Effect.provide(twoMachines)),
);

it.live("Escape after pressing a pin in a submenu closes the command palette, as apps/web", () =>
  Effect.gen(function* () {
    yield* mountApp(newThread);
    yield* step(async () => {
      await expect.element(composer(), SETUP).toBeVisible();
      focusOn(composer());
      await userEvent.keyboard("{ControlOrMeta>}k{/ControlOrMeta}");
      await expect.element(palette(), SETUP).toBeVisible();
      // With two machines, Add project first asks which one, each row with its pin.
      await page.getByRole("option", { name: "Add project" }).click();
      await page.getByRole("button", { name: "Pin Build box" }).click();
      await expect.element(page.getByRole("button", { name: "Unpin Build box" })).toBeVisible();
      await expect.element(palette(), SETUP).toBeVisible();
      await userEvent.keyboard("{Escape}");
      await expect.element(palette()).not.toBeInTheDocument();
      expect(focusIsIn(composer())).toBe(true);
    });
  }).pipe(Effect.provide(twoMachines)),
);

const ENVIRONMENT_PICKERS = PICKERS.filter((picker) => picker.unpin !== undefined);

/** The Build box row: a radio item in Run on and the scope picker, a checkbox in Usage. */
const buildBoxRow = () => {
  const row = Array.from(document.querySelectorAll("[data-menu-item]")).find(
    (item) => item.textContent?.includes("Build box") === true,
  );
  if (row === undefined) throw new Error("No Build box row");
  return row;
};

it.live.each(ENVIRONMENT_PICKERS)(
  "the pin shortcut pins the row the arrow keys highlight in $name, as apps/web",
  (picker) =>
    Effect.gen(function* () {
      yield* mountApp(picker.go);
      yield* step(async () => {
        const trigger = picker.trigger();
        await expect.element(trigger).toBeVisible();
        focusOn(trigger);
        await userEvent.keyboard("{Enter}");
        await expect.element(picker.popup()).toBeVisible();
        for (let press = 0; press < 6; press++) {
          if (buildBoxRow().hasAttribute("data-highlighted")) break;
          await userEvent.keyboard("{ArrowDown}");
        }
        expect(buildBoxRow().hasAttribute("data-highlighted")).toBe(true);
        const a = document.activeElement;
        console.log("DBGACTIVE", a?.tagName, a?.getAttribute("role"), a?.textContent?.slice(0, 40));
        document.addEventListener(
          "keydown",
          (e) =>
            console.log(
              "DBGDOC",
              e.key,
              e.metaKey,
              e.shiftKey,
              e.target instanceof Element ? e.target.outerHTML.slice(0, 120) : "",
            ),
          true,
        );
        window.addEventListener("keydown", (e) => console.log("DBGBUBBLE", e.key), false);
        await userEvent.keyboard("{Shift>}{ControlOrMeta>}p{/ControlOrMeta}{/Shift}");
        await expect.element(page.getByRole("button", { name: "Unpin Build box" })).toBeVisible();
      });
    }).pipe(Effect.provide(twoMachines)),
);

it.live.each(ENVIRONMENT_PICKERS)(
  "the pin shortcut pins the row under the pointer in $name, as apps/web",
  (picker) =>
    Effect.gen(function* () {
      yield* mountApp(picker.go);
      yield* step(async () => {
        await picker.trigger().click();
        await expect.element(picker.popup()).toBeVisible();
        await userEvent.hover(buildBoxRow());
        await expect.poll(() => buildBoxRow().hasAttribute("data-highlighted")).toBe(true);
        await userEvent.keyboard("{Shift>}{ControlOrMeta>}p{/ControlOrMeta}{/Shift}");
        await expect.element(page.getByRole("button", { name: "Unpin Build box" })).toBeVisible();
      });
    }).pipe(Effect.provide(twoMachines)),
);

it.live.each(PICKERS)("the pins in $name name the pin shortcut, as apps/web", (picker) =>
  Effect.gen(function* () {
    yield* mountApp(picker.go);
    yield* step(async () => {
      await picker.trigger().click();
      await expect.element(picker.popup()).toBeVisible();
      await expect.element(picker.pin()).toBeVisible();
      expect(picker.pin().element().getAttribute("title")).toMatch(/^Pin .+ \(.*P\)$/);
    });
  }).pipe(Effect.provide(twoMachines)),
);

it.live("the prompt editor leaves focus where it is as it attaches, as apps/web", () =>
  Effect.gen(function* () {
    // Something outside the composer holds focus while the editor loads, as an open menu would.
    const elsewhere = yield* Effect.acquireRelease(
      Effect.sync(() => {
        const button = document.body.appendChild(document.createElement("button"));
        button.textContent = "Elsewhere";
        return button;
      }),
      (button) => Effect.sync(() => button.remove()),
    );
    yield* mountApp((router) =>
      router.push(AppRoute.NewThread()).pipe(
        Effect.andThen(
          step(async () => {
            await expect.poll(() => router.location().url).toMatch(/^\/draft\//);
            // A new draft's prompt takes focus as it mounts, so focus moves away only after that.
            await expect
              .poll(() => document.activeElement?.closest('[data-composer-prompt="true"]') ?? null)
              .not.toBe(null);
            elsewhere.focus();
            await expect
              .poll(() => document.querySelector('[data-editor-loaded="true"]'))
              .not.toBe(null);
          }),
        ),
      ),
    );
    yield* step(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(document.activeElement).toBe(elsewhere);
    });
  }).pipe(Effect.provide(twoMachines)),
);
