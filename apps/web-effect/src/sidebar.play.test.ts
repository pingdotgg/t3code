import {
  EnvironmentId,
  GitRefName,
  ProjectId,
  ProviderInstanceId,
  type PullRequestRef,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import { Router } from "effect/ui";
import { HtmlLocator, HtmlPlay, TestGlobalEvents } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SidebarApi from "./services/SidebarApi.ts";
import * as SidebarApiFixtures from "./services/SidebarApi.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";

import { AppNoDeps } from "./components/App.ts";
import { threadPreviewTriggerId } from "./components/sidebar/SidebarRows.ts";
import { SidebarRowLeases } from "./components/sidebar/sidebarRowLease.ts";
import { projectKey, threadKey } from "@t3tools/client-runtime/state/entities";
import * as Redacted from "effect/Redacted";
import { AtomRegistry } from "effect/reactivity";
import { DraftPendingKeys } from "./components/composer/pendingKeys.ts";
import type { ShellState, ThreadItem } from "./model.ts";
import { isMacPlatform } from "@t3tools/shared/keybindings";

import { AppRoute } from "./routes.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import * as ServerConfigFixtures from "./services/ServerConfig.test-fixtures.ts";

const thread = (id: string, title: string, updatedAt: string): ThreadItem => ({
  id: ThreadId.make(id),
  environmentId: memoryEnvironmentId,
  projectId: ProjectId.make("proj-1"),
  title,
  status: "idle",
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  runtimeMode: "full-access",
  branch: "main",
  updatedAt,
  latestMessagePreview: null,
  hasPendingApproval: false,
  lastError: null,
});

const shell: ShellState = {
  projects: [
    {
      id: ProjectId.make("proj-1"),
      environmentId: memoryEnvironmentId,
      title: "codething-mvp",
      workspaceRoot: "/workspace/codething-mvp",
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
  ],
  threads: [
    thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
    thread("thread-2", "Port the sidebar", "2026-11-26T02:00:00.000Z"),
    thread("thread-3", "Wire keybindings", "2026-11-26T01:00:00.000Z"),
  ],
};

const testLayer = LayersFixtures.makeTestWith(
  { server: { shell }, url: "/threads/thread-1" },
  TestGlobalEvents.layer,
);

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });
/** A thread search result, an option of the search box's listbox as in apps/web. */
const result = (title: string) => HtmlLocator.role("option", { name: new RegExp(`^${title}`) });
const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

it.effect("renames from the context menu, settles with undo, and bulk-settles a selection", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename…" }));
    yield* play.type(HtmlLocator.label("Thread title"), "Port the Effect sidebar");
    yield* play.keydown(HtmlLocator.label("Thread title"), "Enter");
    yield* play.expect(row("Port the Effect sidebar")).toExist();

    // Settling the open thread advances to the next row, and Undo brings it back.
    yield* play.click(
      Locator.inside(row("Try Effect UI"), HtmlLocator.role("button", { name: "Settle thread" })),
    );
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
    assert.strictEqual(router.location().url, "/local/thread-2");
    yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
    yield* play.expect(row("Try Effect UI")).toExist();

    // Cmd/Ctrl-click builds a selection; its context menu acts on every row.
    yield* play.fire(row("Port the Effect sidebar"), "click", {
      ...pointer,
      button: 0,
      ctrl: true,
    });
    yield* play.fire(row("Wire keybindings"), "click", { ...pointer, button: 0, ctrl: true });
    yield* play.fire(row("Wire keybindings"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Settle (2)" }));
    yield* play.expect(row("Wire keybindings")).toBeAbsent();
    yield* play.expect(row("Port the Effect sidebar")).toBeAbsent();
    yield* play.expect(Locator.text("Settled 2,")).toExist();
    // The notice leaves after five seconds, as in apps/web.
    yield* TestClock.adjust("5 seconds");
    yield* play.expect(Locator.text("Settled 2,")).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("Shift-click does not reselect a thread Cmd-click deselected, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const click = { ...pointer, button: 0 };
    yield* play.fire(row("Wire keybindings"), "click", { ...click, ctrl: true });
    yield* play.fire(row("Wire keybindings"), "click", { ...click, ctrl: true });
    yield* play.fire(row("Try Effect UI"), "click", { ...click, shift: true });
    yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Rename…" })).toExist();
    yield* play.expect(HtmlLocator.role("menuitem", { name: "Settle (3)" })).toBeAbsent();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a fresh undo notice takes Mod+Z from a text field until text is edited, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
      const settle = (title: string) =>
        play.click(
          Locator.inside(row(title), HtmlLocator.role("button", { name: "Settle thread" })),
        );
      const search = HtmlLocator.label("Search threads");

      yield* settle("Try Effect UI");
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play.focus(search);
      yield* play.press("z", { ...mod, code: "KeyZ", editable: true });
      yield* play.expect(row("Try Effect UI")).toExist();
      // Held, the key's repeats are swallowed rather than reaching the field's own undo.
      assert.isTrue(
        yield* TestGlobalEvents.fire("document", "keydown", {
          key: "z",
          code: "KeyZ",
          repeat: true,
          editable: true,
          ...mod,
        }),
      );

      // Once text is edited, Mod+Z is the field's again.
      yield* settle("Try Effect UI");
      yield* TestGlobalEvents.fireCustomEvent("input");
      yield* play.focus(search);
      yield* play.press("z", { ...mod, code: "KeyZ", editable: true });
      yield* play.expectIgnored();
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("filters threads by search and project, and moves between threads by keyboard", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.type(HtmlLocator.label("Search threads"), "keybind");
    yield* play.expect(result("Wire keybindings")).toExist();
    yield* play.expect(result("Try Effect UI")).toBeAbsent();
    yield* play.keydown(HtmlLocator.label("Search threads"), "Enter");
    assert.strictEqual(router.location().url, "/local/thread-3");
    yield* play.keydown(HtmlLocator.label("Search threads"), "Escape");
    yield* play.expect(row("Try Effect UI")).toExist();

    // The default keymap's thread.previous: Mod+Shift+[ (Ctrl off macOS).
    const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
    yield* play.press("{", { ...mod, shift: true });
    assert.strictEqual(router.location().url, "/local/thread-2");

    yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
    yield* play.expect(HtmlLocator.role("option", { name: "All projects" })).toExist();
    yield* play.type(HtmlLocator.label("Search projects"), "nothing-like-this");
    yield* play.expect(HtmlLocator.role("option", { name: "Add project" })).toBeAbsent();
    yield* play.expect(HtmlLocator.role("option", { name: "All projects" })).toBeAbsent();
    yield* play.expect(Locator.text("No matching projects.")).toExist();
    yield* play.type(HtmlLocator.label("Search projects"), "codething");
    yield* play.click(HtmlLocator.label("codething-mvp"));
    yield* play.expect(row("Try Effect UI")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("thread shortcuts still work while the sidebar is collapsed, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.expect(row("Try Effect UI")).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
    yield* play.expect(row("Try Effect UI")).toBeAbsent();

    // The default keymap's thread.next: Mod+Shift+].
    const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
    yield* play.press("}", { ...mod, shift: true });
    assert.strictEqual(router.location().url, "/local/thread-2");
  }).pipe(Effect.provide(testLayer)),
);

it.effect("runs current-thread actions, submenus and fuzzy thread search from the palette", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    const search = HtmlLocator.label("Command palette search");
    const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
    const option = (name: string) => HtmlLocator.role("option", { name });

    yield* play.press("k", mod);
    yield* play.expect(Locator.text("Recent Threads")).toExist();
    yield* play.click(option("Settle thread"));
    yield* play.expect(row("Try Effect UI")).toBeAbsent();

    // A submenu replaces the list; Backspace on its empty query goes back to the root, as apps/web
    // (as Escape does: pickerEscape.browser.test.ts).
    yield* play.press("k", mod);
    yield* play.type(search, ">appearance");
    yield* play.click(option("Change appearance"));
    yield* play.expect(option("Light")).toExist();
    yield* play.keydown(search, "Backspace");
    yield* play.expect(option("Change appearance")).toExist();

    // Typo-tolerant thread search across the shell.
    yield* play.type(search, "keybindngs");
    yield* play.keydown(search, "Enter");
    assert.strictEqual(router.location().url, "/local/thread-3");

    // "Go to file" switches the palette into file search over the open thread's checkout.
    yield* play.press("k", mod);
    yield* play.type(search, "go to file");
    yield* play.keydown(search, "Enter");
    yield* play.expect(Locator.text("No files found.")).toExist();
    yield* play.type(search, "App.ts");
    yield* play.expect(Locator.text("No matching files.")).toExist();
    yield* play.keydown(search, "Escape");
    yield* play.expect(option("Go to file")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("palette shortcuts draw one key cap per key, as apps/web (#53134)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
    yield* play.press("k", mod);
    // thread.settle is Mod+Shift+S: three caps, "Ctrl" "Shift" "S" or "⇧" "⌘" "S".
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("option", { name: "Settle thread" }),
          Locator.attr("data-slot", "kbd"),
        ),
      )
      .toHaveCount(3);
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "Shift+Home and Shift+End leave the palette's highlighted row, as apps/web (#52786)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.label("Command palette search");
      const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };
      const selected = Locator.and(
        HtmlLocator.role("option"),
        Locator.attr("aria-selected", "true"),
      );
      yield* play.press("k", mod);
      yield* play.expect(selected).toExist();
      const first = Locator.textOf(play.root.get(selected));
      yield* play.keydown(search, "End", { shift: true });
      yield* play.expectIgnored();
      assert.strictEqual(Locator.textOf(play.root.get(selected)), first);
      yield* play.keydown(search, "End");
      assert.notStrictEqual(Locator.textOf(play.root.get(selected)), first);
      const last = Locator.textOf(play.root.get(selected));
      yield* play.keydown(search, "Home", { shift: true });
      yield* play.expectIgnored();
      assert.strictEqual(Locator.textOf(play.root.get(selected)), last);
    }).pipe(Effect.provide(testLayer)),
);

it.effect("snoozes for a custom duration through the dialog the thread menu shares", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.click(
      Locator.inside(
        row("Port the sidebar"),
        HtmlLocator.role("button", { name: "Snooze thread" }),
      ),
    );
    yield* play.click(HtmlLocator.role("menuitem", { name: "Custom…" }));
    yield* play.expect(HtmlLocator.role("dialog", { name: "Custom snooze" })).toExist();
    yield* play.click(HtmlLocator.role("button", { name: "Duration" }));
    yield* play.click(HtmlLocator.role("button", { name: "Snooze" }));
    yield* play.expect(row("Port the sidebar")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: /^Snoozed\s*1/ })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("snoozes from the clock menu, shares with a guest, and drops files into a draft", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.click(
      Locator.inside(
        row("Port the sidebar"),
        HtmlLocator.role("button", { name: "Snooze thread" }),
      ),
    );
    yield* play.click(HtmlLocator.role("menuitem", { name: "In 1 hour" }));
    yield* play.expect(row("Port the sidebar")).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: /^Snoozed\s*1/ })).toExist();

    yield* play.fire(row("Wire keybindings"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Share with guest…" }));
    // Opening the dialog makes no link: a new one would end a guest's current link.
    yield* play.expect(HtmlLocator.label("Guest link")).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
    yield* play
      .expect(HtmlLocator.label("Guest link"))
      .toHaveValue("https://guest.example/share/thread-3");
    yield* play.click("Stop sharing");
    yield* play.expect(HtmlLocator.label("Guest link")).toBeAbsent();

    // A file dropped on another row joins that thread's draft and opens it.
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(row("Wire keybindings"), { files: [file] });
    assert.strictEqual(router.location().url, "/local/thread-3");
    yield* play.click(row("Try Effect UI"));
    yield* play.expect(HtmlLocator.label("Unsent draft")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect(
  "a draft holding only pasted keys is listed as an API key, and discarding it drops them, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const registry = yield* AtomRegistry.AtomRegistry;
      const key = `new:${projectKey({ environmentId: memoryEnvironmentId, projectId: ProjectId.make("proj-1") })}`;
      registry.set(DraftPendingKeys.family(key), [
        {
          id: 1,
          name: "OPENAI_API_KEY",
          value: Redacted.make("sk-fake-0123456789"),
          text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
        },
      ]);
      const draftRow = HtmlLocator.role("button", { name: /^API key, Unsent draft/ });
      yield* play.expect(draftRow).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Discard draft" }));
      yield* play.expect(draftRow).toBeAbsent();
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family(key)), []);
    }).pipe(Effect.provide(testLayer)),
);

// A server that answers its config, so the footer offers Pull requests.
const configuredLayer = LayersFixtures.makeTestWith(
  { server: { shell }, url: "/threads/thread-1" },
  Layer.merge(
    TestGlobalEvents.layer,
    ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
  ),
);

it.effect("moves focus between rows by keyboard, and Back leaves a utility page", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.keydown(row("Try Effect UI"), "ArrowDown");
    yield* play.expect(row("Port the sidebar")).toBeFocused();
    yield* play.keydown(row("Port the sidebar"), "End");
    yield* play.expect(HtmlLocator.role("button", { name: /^Settled/ })).toBeFocused();

    const sidebar = (name: string) =>
      Locator.inside(HtmlLocator.label("Sidebar"), HtmlLocator.role("button", { name }));
    yield* play.click(sidebar("Pull requests"));
    assert.strictEqual(router.location().route._tag, "PullRequests");
    yield* play.click(sidebar("Back"));
    assert.strictEqual(router.location().url, "/threads/thread-1");
  }).pipe(Effect.provide(configuredLayer)),
);

// The home page would pick other-app, whose thread-3 is the latest.
const twoProjectShell: ShellState = {
  projects: [
    {
      id: ProjectId.make("proj-2"),
      environmentId: memoryEnvironmentId,
      title: "other-app",
      workspaceRoot: "/workspace/other-app",
      defaultProvider: ProviderInstanceId.make("devReplay"),
      defaultModel: "showcase",
    },
    ...shell.projects,
  ],
  threads: [
    thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
    {
      ...thread("thread-3", "Wire keybindings", "2026-11-26T04:00:00.000Z"),
      projectId: ProjectId.make("proj-2"),
    },
  ],
};

it.effect("archiving the open thread opens a draft in its own project", () => {
  const history = Router.memoryHistory("/local/thread-1");
  const pushed: Array<string> = [];
  const recording = {
    ...history,
    push: (url: string, state: unknown) => {
      pushed.push(url);
      history.push(url, state);
    },
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Archive" }));
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
    assert.deepStrictEqual(pushed, ["/new?env=local&project=proj-1"]);

    // Undo brings the thread back and reopens it, since archiving left it.
    yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
    yield* play.expect(row("Try Effect UI")).toExist();
    assert.strictEqual(pushed.at(-1), "/local/thread-1");
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { server: { shell: twoProjectShell }, history: recording },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("the T3 Code brand goes home as a new Back stop, as apps/web", () => {
  const history = Router.memoryHistory("/local/thread-1");
  const steps: Array<string> = [];
  const recording = {
    ...history,
    push: (url: string, state: unknown) => {
      steps.push(`push ${url}`);
      history.push(url, state);
    },
    replace: (url: string, state: unknown) => {
      steps.push(`replace ${url}`);
      history.replace(url, state);
    },
  };
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const brand = HtmlLocator.role("link", { name: "T3 Code home" });
    yield* play.expect(row("Try Effect UI")).toExist();
    steps.length = 0;
    yield* play.click(brand);
    yield* play.expect(brand).toExist();
    // The thread's entry stays, so Back returns to it.
    assert.deepStrictEqual(
      steps.filter((step) => !step.startsWith("replace /draft/")),
      ["replace /local/thread-1", "push /", "replace /new?env=local&project=proj-2"],
    );
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { server: { shell: twoProjectShell }, history: recording },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("lists recent thread searches in place of threads while search is focused (#58774)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const search = HtmlLocator.label("Search threads");
    const recent = HtmlLocator.role("listbox", { name: "Recent searches" });
    const option = (name: string) => HtmlLocator.role("option", { name });

    // A search that finds nothing is kept once it is left, as is one that is used.
    yield* play.type(search, "no matching thread");
    yield* play.keydown(search, "Escape");
    yield* play.expect(search).toHaveValue("");
    yield* play.type(search, "keybind");
    yield* play.keydown(search, "Enter");
    yield* play.click(HtmlLocator.role("button", { name: "Clear thread search" }));

    yield* play.fire(search, "focus");
    yield* play.expect(recent).toExist();
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
    yield* play.expect(option("no matching thread")).toExist();
    // The arrows move through the recent searches; Enter fills the field.
    yield* play.keydown(search, "ArrowDown");
    yield* play.expect(option("keybind")).toHaveAttribute("aria-selected", "true");
    yield* play.keydown(search, "Enter");
    yield* play.expect(search).toHaveValue("keybind");
    yield* play.expect(recent).toBeAbsent();
    yield* play.click(HtmlLocator.role("button", { name: "Clear thread search" }));

    yield* play.fire(search, "focus");
    yield* play.click(option("no matching thread"));
    yield* play.expect(search).toHaveValue("no matching thread");
    yield* play.click(HtmlLocator.role("button", { name: "Clear thread search" }));

    // Leaving the field brings the threads back.
    yield* play.fire(search, "blur");
    yield* play.expect(recent).toBeAbsent();
    yield* play.expect(row("Try Effect UI")).toExist();

    yield* play.fire(search, "focus");
    yield* play.click(HtmlLocator.role("button", { name: "Clear search history" }));
    yield* play.expect(recent).toBeAbsent();
    yield* play.expect(row("Try Effect UI")).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("General hides a navigation entry from the sidebar until it is shown again", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const usage = HtmlLocator.role("button", { name: "Usage" });
    yield* play.expect(usage).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Navigation entries: 3 of 3 on" }));
    const usageItem = HtmlLocator.role("menuitemcheckbox", { name: "Usage" });
    yield* play.expect(usageItem).toHaveAttribute("aria-checked", "true");
    yield* play.click(usageItem);
    yield* play.expect(usageItem).toHaveAttribute("aria-checked", "false");
    yield* play.expect(usage).toBeAbsent();
    yield* play.expect(HtmlLocator.role("button", { name: "Pull requests" })).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Navigation entries: 2 of 3 on" }))
      .toExist();

    yield* play.press("Escape");
    yield* play.click(HtmlLocator.role("button", { name: "Show all navigation entries" }));
    yield* play.expect(usage).toExist();
    yield* play
      .expect(HtmlLocator.role("button", { name: "Navigation entries: 3 of 3 on" }))
      .toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { server: { shell }, url: "/settings/general" },
        ServerConfigFixtures.makeMemory(ServerConfigFixtures.serverConfig()),
      ),
    ),
  ),
);

const buildBox = EnvironmentId.make("build-box");
const withBuildBox = [
  LayersFixtures.PRIMARY_MEMORY_ENVIRONMENT,
  {
    environmentId: buildBox,
    label: "Build box",
    primary: false,
    phase: "connected",
    error: null,
    address: "https://build-box.example",
  } as const,
];
const buildBoxSeeds = {
  [buildBox]: {
    shell: {
      projects: [
        {
          id: ProjectId.make("proj-box"),
          environmentId: buildBox,
          title: "infra",
          workspaceRoot: "/srv/infra",
          defaultProvider: ProviderInstanceId.make("devReplay"),
          defaultModel: "showcase",
        },
      ],
      threads: [
        {
          ...thread("box-1", "Tune the cache", "2026-11-26T00:30:00.000Z"),
          environmentId: buildBox,
          projectId: ProjectId.make("proj-box"),
        },
        {
          ...thread("box-2", "Scratchpad investigation", "2026-11-26T00:20:00.000Z"),
          environmentId: buildBox,
          projectId: ProjectId.make("missing-project"),
          branch: null,
        },
      ],
    },
  },
};

it.effect(
  "search matches a thread's machine and names it on a row without a project, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const mod = isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true };

      // With two machines, the sidebar's search matches the machine's name.
      yield* play.type(HtmlLocator.label("Search threads"), "build box");
      yield* play.expect(result("Tune the cache")).toExist();
      yield* play.expect(result("Try Effect UI")).toBeAbsent();
      yield* play.keydown(HtmlLocator.label("Search threads"), "Escape");

      // A thread whose project is gone still names its machine in the palette.
      yield* play.press("k", mod);
      yield* play.type(HtmlLocator.label("Command palette search"), "Scratchpad");
      const option = HtmlLocator.role("option", { name: /Scratchpad investigation/ });
      yield* play.expect(option).toExist();
      yield* play.expect(Locator.inside(option, Locator.text("Build box"))).toExist();
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {
            server: { shell },
            url: "/threads/thread-1",
            environments: withBuildBox,
            seeds: buildBoxSeeds,
          },
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

/** The memory SidebarApi, recording each message search it is asked for. */
const recordingSearches = (asked: Array<string>) =>
  Layer.effect(
    SidebarApi.SidebarApi,
    Effect.map(Effect.service(SidebarApi.SidebarApi), (memory) =>
      SidebarApi.SidebarApi.of({
        ...memory,
        searchThreadMessages: (query, options) =>
          Effect.suspend(() => {
            asked.push(query);
            return memory.searchThreadMessages(query, options);
          }),
      }),
    ),
  ).pipe(Layer.provide(SidebarApiFixtures.layerMemory));

const searchesAfterPause = (asked: Array<string>, pause: number) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.type(HtmlLocator.label("Search threads"), "zebra");
    yield* TestClock.adjust(pause - 1);
    yield* play.expect(HtmlLocator.label("Search threads")).toHaveValue("zebra");
    assert.deepStrictEqual(asked, []);
    yield* TestClock.adjust(1);
    yield* play.expect(HtmlLocator.label("Search threads")).toHaveValue("zebra");
    assert.isNotEmpty(asked);
    assert.isTrue(asked.every((query) => query === "zebra"));
  });

it.effect("searches one machine 120 ms after typing pauses, as apps/web", () => {
  const asked: Array<string> = [];
  return searchesAfterPause(asked, 120).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { server: { shell }, url: "/threads/thread-1", sidebarApi: recordingSearches(asked) },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("waits 180 ms before searching several machines, as apps/web", () => {
  const asked: Array<string> = [];
  return searchesAfterPause(asked, 180).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: { shell },
          url: "/threads/thread-1",
          environments: withBuildBox,
          seeds: buildBoxSeeds,
          sidebarApi: recordingSearches(asked),
        },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

/**
 * Two machines' message search: the first asked (this one) answers at once with a match inside a
 * word, the other after `lateBy` with a whole-word match, which ranks higher.
 */
const answersLate = (lateBy: number) => {
  let calls = 0;
  return Layer.effect(
    SidebarApi.SidebarApi,
    Effect.map(Effect.service(SidebarApi.SidebarApi), (memory) =>
      SidebarApi.SidebarApi.of({
        ...memory,
        searchThreadMessages: () =>
          Effect.suspend(() =>
            calls++ === 0
              ? Effect.succeed({
                  matches: [
                    {
                      thread: {
                        environmentId: memoryEnvironmentId,
                        threadId: ThreadId.make("thread-1"),
                      },
                      snippet: "zebras",
                      source: "user" as const,
                      quality: 0.3,
                    },
                  ],
                  threads: [],
                })
              : Effect.as(Effect.sleep(lateBy), {
                  matches: [
                    {
                      thread: { environmentId: buildBox, threadId: ThreadId.make("box-1") },
                      snippet: "a zebra",
                      source: "user" as const,
                      quality: 1,
                    },
                  ],
                  threads: [],
                }),
          ),
      }),
    ),
  ).pipe(Layer.provide(SidebarApiFixtures.layerMemory));
};

const searchWithLateMachine = (lateBy: number) =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.type(HtmlLocator.label("Search threads"), "zebra");
    // Past the debounce, this machine answers; the other is still searching.
    yield* TestClock.adjust(180);
    yield* play.expect(result("Try Effect UI")).toExist();
    yield* TestClock.adjust(lateBy);
    yield* play.expect(result("Tune the cache")).toExist();
    // The results' order, by their accessible names (title first).
    return play.root
      .all(HtmlLocator.role("option"))
      .flatMap((node) => (node._tag === "Element" ? [node.attrs["aria-label"] ?? ""] : []))
      .map((label) => label.split(",")[0]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: { shell },
          url: "/threads/thread-1",
          environments: withBuildBox,
          seeds: buildBoxSeeds,
          sidebarApi: answersLate(lateBy),
        },
        TestGlobalEvents.layer,
      ),
    ),
  );

it.effect("a machine answering within 250 ms still ranks its matches first, as apps/web", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* searchWithLateMachine(200), ["Tune the cache", "Try Effect UI"]);
  }),
);

it.effect("after 250 ms the shown results hold their places for a late machine, as apps/web", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* searchWithLateMachine(1000), ["Try Effect UI", "Tune the cache"]);
  }),
);

const resultsShell: ShellState = {
  projects: shell.projects,
  threads: [
    {
      ...thread("thread-1", "Port the sidebar", "2026-11-26T01:00:00.000Z"),
      pullRequest: { number: 142, url: "https://github.com/pingdotgg/t3code/pull/142" },
    },
    { ...thread("thread-2", "Port the palette", "2026-11-26T02:00:00.000Z"), settled: true },
    thread("thread-3", "Wire keybindings", "2026-11-26T03:00:00.000Z"),
  ],
};

it.effect("search results are apps/web's result rows: options with the PR, age and highlight", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const search = HtmlLocator.label("Search threads");
    const option = (name: RegExp) => HtmlLocator.role("option", { name });
    yield* play.type(search, "port");
    // A listbox option named by its title and project, not its status, as apps/web.
    const sidebarRow = option(/^Port the sidebar, codething-mvp$/);
    yield* play
      .expect(option(/^Port the palette, codething-mvp$/))
      .toHaveAttribute("aria-selected", "true");
    yield* play.expect(sidebarRow).toHaveAttribute("aria-selected", "false");
    // The project icon (its monogram), the title, then its age: no status, and no pull request
    // until the query names one.
    assert.match(Locator.textOf(play.root.get(sidebarRow)), /^CMPort the sidebar(now|\d+[mhdwy])$/);
    // Moving the pointer over a row takes the highlight, and focus stays in the search box.
    yield* play.fire(sidebarRow, "pointermove", { ...pointer, button: 0 });
    yield* play.expect(sidebarRow).toHaveAttribute("aria-selected", "true");
    // Only the arrow keys' highlight shows a focus ring, as apps/web.
    const noRing = /^(?!.*\bring-2\b)/;
    yield* play.expect(sidebarRow).toHaveAttribute("class", noRing);
    yield* play.keydown(search, "ArrowUp");
    const paletteRow = option(/^Port the palette, codething-mvp$/);
    yield* play.expect(paletteRow).toHaveAttribute("class", /\bring-2 ring-inset ring-ring\b/);
    yield* play.fire(sidebarRow, "pointermove", { ...pointer, button: 0 });
    yield* play.expect(sidebarRow).toHaveAttribute("class", noRing);
    yield* play.expect(search).toHaveAttribute(
      "aria-activedescendant",
      threadPreviewTriggerId({
        environmentId: memoryEnvironmentId,
        threadId: ThreadId.make("thread-1"),
      }),
    );

    // Named by the query, the pull request's number sits between the title and the age.
    yield* play.type(search, "#142");
    yield* play.expect(option(/^Port the sidebar/)).toExist();
    assert.match(
      Locator.textOf(play.root.get(option(/^Port the sidebar/))),
      /^CMPort the sidebar#142(now|\d+[mhdwy])$/,
    );
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { server: { shell: resultsShell }, url: "/threads/thread-3" },
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "thread search names the linked pull request whose number was searched, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.type(HtmlLocator.label("Search threads"), "#42");
      yield* play.expect(HtmlLocator.role("img", { name: /#42\b/ })).toHaveText("#42+1");
    }).pipe(
      Effect.provide(
        LayersFixtures.makeTestWith(
          {
            server: {
              shell: {
                projects: shell.projects,
                threads: [
                  {
                    ...thread("thread-1", "Port the sidebar", "2026-11-26T01:00:00.000Z"),
                    pullRequests: [
                      {
                        host: "github.com",
                        repository: "acme/api",
                        number: 42,
                        url: "https://github.com/acme/api/pull/42",
                        source: "agent",
                        linkedAt: "2026-11-26T00:00:00.000Z",
                        snapshot: null,
                        stack: null,
                      },
                      {
                        host: "github.com",
                        repository: "acme/api",
                        number: 43,
                        url: "https://github.com/acme/api/pull/43",
                        source: "agent",
                        linkedAt: "2026-11-26T00:30:00.000Z",
                        snapshot: null,
                        stack: null,
                      },
                    ],
                  },
                ],
              },
            },
            url: "/",
          },
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

/** The memory SidebarApi, whose host answers every pull request in `state`, recording each read. */
const answersPullRequests = (asked: Array<PullRequestRef>, state: "open" | "merged" = "merged") =>
  Layer.effect(
    SidebarApi.SidebarApi,
    Effect.map(Effect.service(SidebarApi.SidebarApi), (memory) =>
      SidebarApi.SidebarApi.of({
        ...memory,
        pullRequestSummary: (ref) =>
          Effect.sync(() => {
            asked.push(ref);
            return {
              provider: SourceControlProviderKind.make("github"),
              projectId: ref.projectId,
              repository: ref.repository,
              number: ref.number,
              title: "Port the sidebar",
              url: `https://github.com/${ref.repository}/pull/${ref.number}`,
              state,
              headBranch: GitRefName.make("t3code/port-the-sidebar"),
              baseBranch: GitRefName.make("main"),
              updatedAt: "2026-11-26T03:00:00.000Z",
            };
          }),
      }),
    ),
  ).pipe(Layer.provide(SidebarApiFixtures.layerMemory));

it.effect("a row's branch pull request shows its live status from the host, as apps/web", () => {
  const asked: Array<PullRequestRef> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    // The open thread holds its row's lease, so its pull request is read live: merged, not pending.
    yield* play
      .expect(HtmlLocator.role("link", { name: /^PR #142 - Merged: Port the sidebar/ }))
      .toExist();
    assert.deepStrictEqual(asked, [
      {
        projectId: ProjectId.make("proj-1"),
        repository: "pingdotgg/t3code",
        number: 142,
        host: "github.com",
      },
    ]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              projects: shell.projects,
              threads: [
                {
                  ...thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
                  pullRequest: {
                    number: 142,
                    url: "https://github.com/pingdotgg/t3code/pull/142",
                    projectId: ProjectId.make("proj-1"),
                    repository: "pingdotgg/t3code",
                    source: "branch",
                  },
                },
              ],
            },
          },
          url: "/threads/thread-1",
          sidebarApi: answersPullRequests(asked),
        },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

const branchPullRequestThread = (id: string, title: string, number: number) => ({
  ...thread(id, title, "2026-11-26T02:00:00.000Z"),
  pullRequest: {
    number,
    url: `https://github.com/pingdotgg/t3code/pull/${number}`,
    projectId: ProjectId.make("proj-1"),
    repository: "pingdotgg/t3code",
    source: "branch" as const,
  },
});

it.effect("a merged pull request is final: its row stops asking the host, as apps/web", () => {
  const asked: Array<PullRequestRef> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("link", { name: /^PR #143 - Merged/ })).toExist();
    assert.strictEqual(asked.length, 1);
    // apps/web polls an open one every minute; a merged one never again, and still shows merged.
    yield* TestClock.adjust("5 minutes");
    yield* play.expect(HtmlLocator.role("link", { name: /^PR #143 - Merged/ })).toExist();
    assert.strictEqual(asked.length, 1);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              projects: shell.projects,
              threads: [branchPullRequestThread("thread-1", "Try Effect UI", 143)],
            },
          },
          url: "/threads/thread-1",
          sidebarApi: answersPullRequests(asked),
        },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("a row that leaves the list stops asking the host for its pull request", () => {
  const asked: Array<PullRequestRef> = [];
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const leases = yield* SidebarRowLeases;
    const row = threadKey({
      environmentId: memoryEnvironmentId,
      threadId: ThreadId.make("thread-2"),
    });
    // As the row's visibility mount does while the row is listed near the visible part.
    leases.hold(row);
    yield* play.expect(HtmlLocator.role("link", { name: /^PR #144 - Open/ })).toExist();
    yield* TestClock.adjust("60 seconds");
    yield* play.expect(HtmlLocator.role("link", { name: /^PR #144 - Open/ })).toExist();
    assert.strictEqual(asked.length, 2, "a listed open pull request is polled every minute");
    // The list drops the row: its mount's finalizer releases the lease.
    leases.release(row);
    yield* play.expect(Locator.text("Try Effect UI")).toExist();
    yield* TestClock.adjust("5 minutes");
    yield* play.expect(Locator.text("Try Effect UI")).toExist();
    assert.strictEqual(asked.length, 2);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              projects: shell.projects,
              threads: [
                thread("thread-1", "Try Effect UI", "2026-11-26T03:00:00.000Z"),
                branchPullRequestThread("thread-2", "Port the sidebar", 144),
              ],
            },
          },
          url: "/threads/thread-1",
          sidebarApi: answersPullRequests(asked, "open"),
        },
        TestGlobalEvents.layer,
      ),
    ),
  );
});

it.effect("a woken thread's snooze menu leads with Dismiss Woke notification, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const woke = Locator.inside(row("Port the sidebar"), Locator.text("Woke"));
    yield* play.expect(woke).toExist();
    yield* play.click(
      Locator.inside(
        row("Port the sidebar"),
        HtmlLocator.role("button", { name: "Woke from snooze" }),
      ),
    );
    // Dismiss comes first, above the snooze presets.
    yield* play
      .expect(HtmlLocator.role("menuitem", { name: "Dismiss Woke notification" }))
      .toExist();
    yield* play.click(HtmlLocator.role("menuitem", { name: "Dismiss Woke notification" }));
    yield* play.expect(HtmlLocator.role("menu")).toBeAbsent();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              ...shell,
              threads: shell.threads.map((item) =>
                item.id === ThreadId.make("thread-2")
                  ? {
                      ...item,
                      updatedAt: "1969-12-31T20:00:00.000Z",
                      snoozedAt: "1969-12-31T21:00:00.000Z",
                      snoozedUntil: "1969-12-31T22:00:00.000Z",
                      lastVisitedAt: "1969-12-31T20:00:00.000Z",
                    }
                  : item,
              ),
            },
          },
          url: "/threads/thread-1",
        },
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

const demoRepository = {
  canonicalKey: "github.com/example-org/demo-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example-org/demo-repo.git",
  },
  displayName: "example-org/demo-repo",
  owner: "example-org",
  name: "demo-repo",
  rootPath: "/projects/demo-repo",
};

it.effect("a thread row names its subfolder project, not its repository group, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.expect(HtmlLocator.role("button", { name: "Thread 0, storefront" })).toExist();
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        {
          server: {
            shell: {
              projects: [
                {
                  ...shell.projects[0]!,
                  title: "demo-repo",
                  workspaceRoot: "/projects/demo-repo",
                  repositoryIdentity: demoRepository,
                },
                {
                  ...shell.projects[0]!,
                  id: ProjectId.make("proj-storefront"),
                  title: "storefront",
                  workspaceRoot: "/projects/demo-repo/apps/storefront",
                  repositoryIdentity: demoRepository,
                },
              ],
              threads: [
                {
                  ...thread("thread-0", "Thread 0", "2026-11-26T03:00:00.000Z"),
                  projectId: ProjectId.make("proj-storefront"),
                },
              ],
            },
          },
          url: "/",
        },
        TestGlobalEvents.layer,
      ),
    ),
  ),
);
