import { isMacPlatform } from "@t3tools/shared/keybindings";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Redacted from "effect/Redacted";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { DraftPendingKeys } from "../src/components/composer/pendingKeys.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { project, refusal, thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const threeThreads = [
  thread({
    id: "thread-1",
    projectId: "proj-1",
    title: "Try Effect UI",
    updatedAt: DateTime.makeUnsafe("2026-01-01T03:00:00.000Z"),
  }),
  thread({
    id: "thread-2",
    projectId: "proj-1",
    title: "Port the sidebar",
    updatedAt: DateTime.makeUnsafe("2026-01-01T02:00:00.000Z"),
  }),
  thread({
    id: "thread-3",
    projectId: "proj-1",
    title: "Wire keybindings",
    updatedAt: DateTime.makeUnsafe("2026-01-01T01:00:00.000Z"),
  }),
];

/** The whole app on thread-1, with the server's three threads in the sidebar. */
const sidebarApp = Layer.mergeAll(
  makePlayApp({ url: "/threads/thread-1", primary: { shell: { threads: threeThreads } } }),
  ImageLightbox.layer,
  TestGlobalEvents.layer,
);

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });
const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };

/** What the server now holds for a thread: its title and whether it is settled. */
const held = (id: string) =>
  Effect.map(PlayServers, (servers) => {
    const shellThread = servers.primary.shell.thread(id);
    return { title: shellThread?.title, settled: shellThread?.settledOverride === "settled" };
  });

it.effect("renames from the context menu, settles with undo, and bulk-settles a selection", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename…" }));
    yield* play.type(HtmlLocator.label("Thread title"), "Port the Effect sidebar");
    yield* play.keydown(HtmlLocator.label("Thread title"), "Enter");
    yield* play.expect(row("Port the Effect sidebar")).toExist();
    assert.deepStrictEqual(yield* held("thread-2"), {
      title: "Port the Effect sidebar",
      settled: false,
    });

    // Settling the open thread advances to the next row, and Undo brings it back.
    yield* play.click(
      Locator.inside(row("Try Effect UI"), HtmlLocator.role("button", { name: "Settle thread" })),
    );
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
    assert.isTrue((yield* held("thread-1")).settled);
    assert.strictEqual(router.location().url, "/local/thread-2");
    yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
    yield* play.expect(row("Try Effect UI")).toExist();
    assert.isFalse((yield* held("thread-1")).settled);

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
    assert.isTrue((yield* held("thread-2")).settled);
    assert.isTrue((yield* held("thread-3")).settled);
    yield* play.expect(Locator.text("Settled 2,", { exact: false })).toExist();
    // The notice leaves after five seconds, as in apps/web.
    yield* TestClock.adjust("5 seconds");
    yield* play.expect(Locator.text("Settled 2,", { exact: false })).toBeAbsent();
  }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "holding Enter on a row menu's Snooze opens its presets without picking the first, as apps/web (#70129)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
      yield* play.keydown(HtmlLocator.role("menuitem", { name: "Snooze" }), "Enter");
      yield* play.expect(HtmlLocator.role("menuitem", { name: "In 1 hour" })).toExist();
      yield* play.keydown(HtmlLocator.role("menuitem", { name: "In 1 hour" }), "Enter", {
        repeat: true,
      });
      yield* play.expectIgnored();
      yield* play.expect(row("Port the sidebar")).toExist();
      yield* play.expect(HtmlLocator.role("menuitem", { name: "In 1 hour" })).toExist();
    }).pipe(Effect.provide(sidebarApp)),
);

const saved = Deferred.makeUnsafe<void>();

it.effect("a confirmed rename keeps the new title while the server saves it (#62042)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Rename…" }));
    yield* play.type(HtmlLocator.label("Thread title"), "Port the Effect sidebar");
    yield* play.keydown(HtmlLocator.label("Thread title"), "Enter");
    yield* play.expect(row("Port the Effect sidebar")).toExist();
    yield* play.expect(row("Port the sidebar")).toBeAbsent();
    assert.strictEqual((yield* held("thread-2")).title, "Port the sidebar");
    yield* Deferred.succeed(saved, undefined);
    yield* play.expect(row("Port the Effect sidebar")).toExist();
    assert.strictEqual((yield* held("thread-2")).title, "Port the Effect sidebar");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/threads/thread-1",
          primary: {
            shell: { threads: threeThreads },
            commands: {
              decide: (command) =>
                command.type === "thread.metadata.update" ? Deferred.await(saved) : Effect.void,
            },
          },
        }),
        ImageLightbox.layer,
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "an empty Settled shelf names itself without offering a toggle, as apps/web (#63148)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(row("Try Effect UI")).toExist();
      yield* play.expect(Locator.text("Settled", { exact: false })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: /^Settled/ })).toBeAbsent();
      // Settling a thread fills it, and then it opens and closes.
      yield* play.click(
        Locator.inside(
          row("Wire keybindings"),
          HtmlLocator.role("button", { name: "Settle thread" }),
        ),
      );
      yield* play
        .expect(HtmlLocator.role("button", { name: /^Settled/ }))
        .toHaveAttribute("aria-expanded", "false");
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "a settle an older server refuses shows the reason in the UI language, without the thread's id, as apps/web (#61915)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(
        Locator.inside(
          row("Wire keybindings"),
          HtmlLocator.role("button", { name: "Settle thread" }),
        ),
      );
      yield* play.expect(Locator.text("Failed to settle thread")).toExist();
      yield* play
        .expect(
          Locator.text("This thread is still running. Stop it before settling.", { exact: false }),
        )
        .toExist();
      yield* play.expect(Locator.text("thread-3", { exact: false })).toBeAbsent();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              shell: { threads: threeThreads },
              commands: {
                // Older servers name the thread by its id before the reason.
                decide: (command) =>
                  command.type === "thread.settle"
                    ? Effect.fail(
                        refusal(
                          command,
                          `Thread ${command.threadId} is still running. Stop it before settling.`,
                          "rejected",
                        ),
                      )
                    : Effect.void,
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "the sidebar names its active project filter and clears it in one click, as apps/web (#63694)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const chip = HtmlLocator.role("button", { name: /^Show all projects/ });
      const scopeTrigger = HtmlLocator.role("button", { name: "Projects" });
      yield* play.expect(chip).toBeAbsent();
      yield* play.click(scopeTrigger);
      yield* play.click(HtmlLocator.role("option", { name: "docs-site" }));
      yield* play.expect(row("Write the docs")).toExist();
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play
        .expect(Locator.inside(chip, Locator.text("docs-site", { exact: false })))
        .toExist();

      yield* play.click(chip);
      yield* play.expect(chip).toBeAbsent();
      yield* play.expect(row("Try Effect UI")).toExist();

      // A keyboard press unmounts the chip, so focus moves to the filter's trigger.
      yield* play.click(scopeTrigger);
      yield* play.click(HtmlLocator.role("option", { name: "docs-site" }));
      yield* play.fire(chip, "click", { ...pointer, button: 0, pointerType: "" });
      yield* play.expect(chip).toBeAbsent();
      yield* play.expect(scopeTrigger).toBeFocused();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              shell: {
                projects: [
                  project({ id: "proj-1" }),
                  project({ id: "proj-2", title: "docs-site", workspaceRoot: "/workspace/docs" }),
                ],
                threads: [
                  ...threeThreads,
                  thread({ id: "thread-4", projectId: "proj-2", title: "Write the docs" }),
                ],
              },
            },
          }),
          ImageLightbox.layer,
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "opening a thread outside the project filter adds its project, keeping others filtered out, as apps/web (#64816)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
      yield* play.click(HtmlLocator.role("option", { name: "docs-site" }));
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play.expect(row("Ship the API")).toBeAbsent();

      yield* router.push(AppRoute.Thread({ params: { threadId: ThreadId.make("thread-1") } }));
      yield* play.expect(row("Try Effect UI")).toExist();
      yield* play.expect(row("Write the docs")).toExist();
      yield* play.expect(row("Ship the API")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: /^Show all projects/ })).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-4",
            primary: {
              shell: {
                projects: [
                  project({ id: "proj-1" }),
                  project({ id: "proj-2", title: "docs-site", workspaceRoot: "/workspace/docs" }),
                  project({ id: "proj-3", title: "api", workspaceRoot: "/workspace/api" }),
                ],
                threads: [
                  ...threeThreads,
                  thread({ id: "thread-4", projectId: "proj-2", title: "Write the docs" }),
                  thread({ id: "thread-5", projectId: "proj-3", title: "Ship the API" }),
                ],
              },
            },
          }),
          ImageLightbox.layer,
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

const infra = { id: "group-infra", name: "Infra" };

it.effect(
  "a group change says both why a thread moved elsewhere and why another failed, as apps/web (#61029)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Group actions for Infra" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Ungroup threads" }));
      yield* play.click(
        Locator.inside(
          HtmlLocator.role("dialog"),
          HtmlLocator.role("button", { name: "Ungroup threads" }),
        ),
      );
      yield* play
        .expect(Locator.text("The thread group changed.", { exact: false }))
        .toHaveText(/membership and try again\..*The machine is offline\./);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true } },
              shell: {
                threads: threeThreads.map((entry) =>
                  entry.id === "thread-1" ? entry : { ...entry, group: infra },
                ),
              },
              commands: {
                decide: (command) =>
                  command.type !== "thread.group.set"
                    ? Effect.void
                    : Effect.fail(
                        refusal(
                          command,
                          command.threadId === "thread-2"
                            ? "The thread group changed. Review its membership and try again."
                            : "The machine is offline.",
                          "rejected",
                        ),
                      ),
              },
            },
          }),
          ImageLightbox.layer,
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect("a row's menu starts a new thread on its branch, as apps/web (#68826)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;
    yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "New thread on feature/sidebar" }));
    assert.match(router.location().url, /^\/draft\//);
    yield* play.expect(HtmlLocator.label("Branch: feature/sidebar")).toExist();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/threads/thread-1",
          primary: {
            shell: {
              threads: threeThreads.map((entry) =>
                entry.title === "Port the sidebar"
                  ? { ...entry, branch: "feature/sidebar" }
                  : entry,
              ),
            },
          },
        }),
        ImageLightbox.layer,
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "collapsing a group drops its selected rows from bulk actions, as apps/web (#69105)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settled = HtmlLocator.role("button", { name: /^Settled/ });
      yield* play.click(
        Locator.inside(
          row("Wire keybindings"),
          HtmlLocator.role("button", { name: "Settle thread" }),
        ),
      );
      yield* play.click(settled);
      yield* play.expect(settled).toHaveAttribute("aria-expanded", "true");
      const modClick = {
        ...pointer,
        button: 0,
        pointerId: 1,
        pointerType: "mouse",
        clickCount: 1,
        ...(isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true }),
      };
      yield* play.fire(row("Port the sidebar"), "click", modClick);
      yield* play.fire(row("Wire keybindings"), "click", modClick);
      yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Delete (2)" })).toExist();
      yield* play.press("Escape");

      // A bulk delete must spare the selected row the heading hides.
      yield* play.click(settled);
      yield* play.expect(settled).toHaveAttribute("aria-expanded", "false");
      yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Delete (1)" })).toExist();
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "a modified Enter, Space or F2 on a row neither opens nor renames it, and a rename ends on its row, as apps/web (#69249, #70826)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const target = row("Port the sidebar");
      const opened = router.location().url;
      yield* play.keydown(target, "Enter", { shift: true });
      yield* play.expectIgnored();
      yield* play.keydown(target, " ", { alt: true });
      yield* play.expectIgnored();
      yield* play.keydown(target, "F2", { shift: true });
      yield* play.expectIgnored();
      yield* play.expect(HtmlLocator.label("Thread title")).toBeAbsent();
      assert.strictEqual(router.location().url, opened);

      yield* play.keydown(target, "F2");
      yield* play.expect(HtmlLocator.label("Thread title")).toExist();
      yield* play.keydown(HtmlLocator.label("Thread title"), "Escape");
      // Ending a rename leaves focus on its row, where Enter held to save it does not open it.
      yield* play.expect(target).toBeFocused();
      yield* play.keydown(target, "F2");
      yield* play.keydown(HtmlLocator.label("Thread title"), "Enter");
      yield* play.expect(target).toBeFocused();
      yield* play.keydown(target, "Enter", { repeat: true });
      yield* play.expectIgnored();
      assert.strictEqual(router.location().url, opened);
      yield* play.keydown(target, "Enter");
      yield* play.expect(HtmlLocator.label("Thread title")).toBeAbsent();
      assert.strictEqual(router.location().url, "/local/thread-2");
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "a group's custom snooze leaves a member snoozed elsewhere meanwhile at its own wake time, as apps/web (#71051)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const server = (yield* PlayServers).primary;
      yield* play.click(HtmlLocator.role("button", { name: "Group actions for Infra" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: /^Snooze/ }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Custom…" }));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Custom snooze" })).toExist();
      // Another device snoozes one member while the dialog is open.
      const wakeAt = "2099-01-01T00:00:00.000Z";
      server.shell.setRow({
        ...server.shell.thread("thread-3")!,
        snoozedAt: DateTime.makeUnsafe("2026-01-01T04:00:00.000Z"),
        snoozedUntil: DateTime.makeUnsafe(wakeAt),
      });
      yield* play.click(HtmlLocator.role("button", { name: "Duration" }));
      yield* play.click(HtmlLocator.role("button", { name: "Snooze" }));
      yield* play.expect(row("Port the sidebar")).toBeAbsent();
      assert.deepStrictEqual(
        server.commands.log.flatMap((command) =>
          command.type === "thread.snooze" ? [command.threadId] : [],
        ),
        ["thread-2"],
      );
      assert.strictEqual(
        DateTime.formatIso(server.shell.thread("thread-3")!.snoozedUntil!),
        wakeAt,
      );
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, threadGroupsEnabled: true } },
              shell: {
                threads: threeThreads.map((entry) =>
                  entry.id === "thread-1" ? entry : { ...entry, group: infra },
                ),
              },
            },
          }),
          ImageLightbox.layer,
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a modified key on a draft row, or a modified F2 after clicking the open row, neither opens nor renames, as apps/web (#69249)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const title = HtmlLocator.label("Thread title");
      // Clicking the open thread's row arms F2 on the page to rename it; only a plain F2 does.
      const pressF2 = (modifier: { readonly [key: string]: boolean } = {}) =>
        TestGlobalEvents.fire("document", "keydown", { key: "F2", code: "F2", ...modifier });
      yield* play.click(row("Try Effect UI"));
      for (const modifier of [{ shift: true }, { ctrl: true }, { alt: true }, { meta: true }]) {
        yield* pressF2(modifier);
        yield* play.expect(title).toBeAbsent();
      }
      yield* pressF2();
      yield* play.expect(title).toExist();
      yield* play.keydown(title, "Escape");

      const registry = yield* AtomRegistry.AtomRegistry;
      const key = `new:${projectKey({ environmentId: PRIMARY_ENVIRONMENT_ID, projectId: ProjectId.make("proj-1") })}`;
      registry.set(DraftPendingKeys.family(key), [
        {
          id: 1,
          name: "OPENAI_API_KEY",
          value: Redacted.make("sk-fake-0123456789"),
          text: Redacted.make("OPENAI_API_KEY=sk-fake-0123456789"),
        },
      ]);
      const draftRow = HtmlLocator.role("button", { name: /^API key, Unsent draft/ });
      const before = router.location().url;
      for (const [key, modifier] of [
        ["Enter", { shift: true }],
        ["Enter", { ctrl: true }],
        [" ", { alt: true }],
        [" ", { meta: true }],
      ] as const) {
        yield* play.keydown(draftRow, key, modifier);
        yield* play.expectIgnored();
      }
      assert.strictEqual(router.location().url, before);
      // A plain Enter opens it, asking where the new thread goes.
      const palette = HtmlLocator.role("dialog");
      yield* play.expect(palette).toBeAbsent();
      yield* play.keydown(draftRow, "Enter");
      yield* play.expect(palette).toExist();
    }).pipe(Effect.provide(sidebarApp)),
);
