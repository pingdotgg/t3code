import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { projectKey } from "@t3tools/client-runtime/state/entities";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { AppNoDeps } from "../src/components/App.ts";
import { DraftPendingKeys } from "../src/components/composer/pendingKeys.ts";
import { AppRoute } from "../src/routes.ts";
import { ImageLightbox } from "../src/ui/ImageLightbox.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { makePlayApp, PlayServers, PRIMARY_ENVIRONMENT_ID } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const threeThreads = [
  thread({
    id: "thread-1",
    projectId: "proj-1",
    title: "Try Effect UI",
    updatedAt: at("2026-01-01T03:00:00.000Z"),
  }),
  thread({
    id: "thread-2",
    projectId: "proj-1",
    title: "Port the sidebar",
    updatedAt: at("2026-01-01T02:00:00.000Z"),
  }),
  thread({
    id: "thread-3",
    projectId: "proj-1",
    title: "Wire keybindings",
    updatedAt: at("2026-01-01T01:00:00.000Z"),
  }),
];

/** The whole app on thread-1, with the server's three threads in the sidebar. */
const sidebarApp = Layer.mergeAll(
  makePlayApp({
    url: "/threads/thread-1",
    primary: {
      shell: { threads: threeThreads },
      // Guest links are on, as Settings > Labs turns them on.
      serverConfig: { settings: { ...DEFAULT_SERVER_SETTINGS, guestSharingEnabled: true } },
    },
  }),
  ImageLightbox.layer,
  TestGlobalEvents.layer,
);

const row = (title: string) => HtmlLocator.role("button", { name: new RegExp(`^${title}`) });
/** A thread search result, an option of the search box's listbox as in apps/web. */
const result = (title: string) => HtmlLocator.role("option", { name: new RegExp(`^${title}`) });
const option = (name: string) => HtmlLocator.role("option", { name });
const pointer = { button: 2, x: 40, y: 40, shift: false, ctrl: false, alt: false, meta: false };
const mod = () => (isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });

it.effect(
  "the sidebar selects, searches, filters by project, and moves between threads by keyboard, collapsed or not",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;

      // Shift-click does not reselect a thread Cmd-click deselected, as apps/web.
      const click = { ...pointer, button: 0 };
      yield* play.fire(row("Wire keybindings"), "click", { ...click, ctrl: true });
      yield* play.fire(row("Wire keybindings"), "click", { ...click, ctrl: true });
      yield* play.fire(row("Try Effect UI"), "click", { ...click, shift: true });
      yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Rename…" })).toExist();
      yield* play.expect(HtmlLocator.role("menuitem", { name: "Settle (3)" })).toBeAbsent();
      yield* play.press("Escape");

      const search = HtmlLocator.label("Search threads");
      yield* play.type(search, "keybind");
      yield* play.expect(result("Wire keybindings")).toExist();
      yield* play.expect(result("Try Effect UI")).toBeAbsent();
      yield* play.keydown(search, "Enter");
      assert.strictEqual(router.location().url, "/local/thread-3");
      yield* play.keydown(search, "Escape");
      yield* play.expect(row("Try Effect UI")).toExist();

      // The default keymap's thread.previous: Mod+Shift+[.
      yield* play.press("{", { ...mod(), shift: true });
      assert.strictEqual(router.location().url, "/local/thread-2");

      yield* play.click(HtmlLocator.role("button", { name: "Projects" }));
      yield* play.expect(option("All projects")).toExist();
      yield* play.type(HtmlLocator.label("Search projects"), "nothing-like-this");
      yield* play.expect(option("Add project")).toBeAbsent();
      yield* play.expect(option("All projects")).toBeAbsent();
      yield* play.expect(Locator.text("No matching projects.", { exact: false })).toExist();
      yield* play.type(HtmlLocator.label("Search projects"), "codething");
      yield* play.click(HtmlLocator.label("codething-mvp"));
      yield* play.expect(row("Try Effect UI")).toExist();

      // Collapsed, the sidebar's thread shortcuts still work: thread.next, Mod+Shift+].
      yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play.press("}", { ...mod(), shift: true });
      assert.strictEqual(router.location().url, "/local/thread-3");
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "a fresh undo notice takes Mod+Z from a text field until text is edited, as apps/web",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const settle = (title: string) =>
        play.click(
          Locator.inside(row(title), HtmlLocator.role("button", { name: "Settle thread" })),
        );
      const search = HtmlLocator.label("Search threads");

      yield* settle("Try Effect UI");
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play.focus(search);
      yield* play.press("z", { ...mod(), code: "KeyZ", editable: true });
      yield* play.expect(row("Try Effect UI")).toExist();
      // Held, the key's repeats are swallowed rather than reaching the field's own undo.
      assert.isTrue(
        yield* TestGlobalEvents.fire("document", "keydown", {
          key: "z",
          code: "KeyZ",
          repeat: true,
          editable: true,
          ...mod(),
        }),
      );

      // Once text is edited, Mod+Z is the field's again.
      yield* settle("Try Effect UI");
      yield* TestGlobalEvents.fireCustomEvent("input");
      yield* play.focus(search);
      yield* play.press("z", { ...mod(), code: "KeyZ", editable: true });
      yield* play.expectIgnored();
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "the palette runs thread actions and submenus, searches threads and files, and draws and moves its rows as apps/web [#53134, #52786]",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const search = HtmlLocator.label("Command palette search");

      yield* play.press("k", mod());
      yield* play.expect(Locator.text("Recent Threads", { exact: false })).toExist();
      // thread.settle is Mod+Shift+S: three caps, one per key.
      yield* play
        .expect(Locator.inside(option("Settle thread"), Locator.attr("data-slot", "kbd")))
        .toHaveCount(3);
      // Shift+Home and Shift+End leave the highlighted row; End alone moves it.
      const selected = Locator.and(
        HtmlLocator.role("option"),
        Locator.attr("aria-selected", "true"),
      );
      // By id: a row's text changes when its project's favicon replaces the monogram.
      const selectedId = () => play.root.get(selected).attrs?.id;
      const first = selectedId();
      yield* play.keydown(search, "End", { shift: true });
      yield* play.expectIgnored();
      assert.strictEqual(selectedId(), first);
      yield* play.keydown(search, "End");
      const last = selectedId();
      assert.notStrictEqual(last, first);
      yield* play.keydown(search, "Home", { shift: true });
      yield* play.expectIgnored();
      assert.strictEqual(selectedId(), last);
      // Modified arrows, Home and End move the caret or the text selection instead.
      for (const [key, modifier] of [
        ["ArrowUp", { shift: true }],
        ["ArrowUp", { alt: true }],
        ["Home", { ctrl: true }],
        ["Home", { meta: true }],
      ] as const) {
        yield* play.keydown(search, key, modifier);
        yield* play.expectIgnored();
        assert.strictEqual(selectedId(), last);
      }

      yield* play.click(option("Settle thread"));
      yield* play.expect(row("Try Effect UI")).toBeAbsent();

      // A submenu replaces the list; Backspace on its empty query goes back to the root.
      yield* play.press("k", mod());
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
      yield* play.press("k", mod());
      yield* play.type(search, "go to file");
      yield* play.keydown(search, "Enter");
      yield* play.expect(Locator.text("No files found.", { exact: false })).toExist();
      yield* play.type(search, "App.ts");
      yield* play.expect(Locator.text("No matching files.", { exact: false })).toExist();
      yield* play.keydown(search, "Escape");
      yield* play.expect(option("Go to file")).toExist();
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect("a thread action's key runs it while the palette lists it, as apps/web (#70665)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const search = HtmlLocator.label("Command palette search");
    yield* play.press("k", mod());
    yield* play.expect(option("Settle thread")).toExist();
    yield* play.keydown(search, "s", { ...mod(), shift: true, code: "KeyS", editable: true });
    yield* play.expect(search).toBeAbsent();
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
  }).pipe(Effect.provide(sidebarApp)),
);

it.effect(
  "a row snoozes from its clock, custom or not, shares with a guest, takes a dropped file, and lists a keys-only draft",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      const snooze = (title: string) =>
        play.click(
          Locator.inside(row(title), HtmlLocator.role("button", { name: "Snooze thread" })),
        );

      yield* play.fire(row("Port the sidebar"), "contextmenu", pointer);
      // With machines to continue on, sharing sits with them under Hand off.
      yield* play.click(HtmlLocator.role("menuitem", { name: "Hand off" }));
      yield* play.click(HtmlLocator.role("menuitem", { name: "Share with guest…" }));
      // Opening the dialog makes no link: a new one would end a guest's current link.
      yield* play.expect(HtmlLocator.label("Guest link")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Create link" }));
      // The link is the invite to the share the server now holds on the thread.
      const server = (yield* PlayServers).primary;
      const share = server.threads.projection("thread-2")?.thread.guestShare;
      yield* play
        .expect(HtmlLocator.label("Guest link"))
        .toHaveValue(`https://${share?.host}/guest#${share?.id}.signature`);
      yield* play.click("Stop sharing");
      yield* play.expect(HtmlLocator.label("Guest link")).toBeAbsent();

      // A file dropped on another row joins that thread's draft and opens it.
      yield* play.drop(row("Wire keybindings"), {
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      });
      assert.strictEqual(router.location().url, "/local/thread-3");
      yield* play.click(row("Try Effect UI"));
      yield* play.expect(HtmlLocator.label("Unsent draft")).toExist();

      yield* snooze("Port the sidebar");
      yield* play.click(HtmlLocator.role("menuitem", { name: "In 1 hour" }));
      yield* play.expect(row("Port the sidebar")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: /^Snoozed\s*1/ })).toExist();

      // The custom dialog the thread menu shares.
      yield* snooze("Wire keybindings");
      yield* play.click(HtmlLocator.role("menuitem", { name: "Custom…" }));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Custom snooze" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Duration" }));
      yield* play.click(HtmlLocator.role("button", { name: "Snooze" }));
      yield* play.expect(row("Wire keybindings")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: /^Snoozed\s*2/ })).toExist();

      // A draft holding only pasted keys is listed as an API key, and discarding it drops them.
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
      yield* play.expect(draftRow).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Discard draft" }));
      yield* play.expect(draftRow).toBeAbsent();
      assert.deepStrictEqual(registry.get(DraftPendingKeys.family(key)), []);
    }).pipe(Effect.provide(sidebarApp)),
);

/** Two projects, so the home page would pick other-app, whose thread-3 is the latest. */
const twoProjects = (history: ReturnType<typeof Router.memoryHistory>) =>
  Layer.mergeAll(
    makePlayApp({
      url: "/local/thread-1",
      history,
      primary: {
        shell: {
          projects: [
            project({ id: "proj-2", title: "other-app", workspaceRoot: "/workspace/other-app" }),
            project({ id: "proj-1" }),
          ],
          threads: [
            threeThreads[0]!,
            thread({
              id: "thread-3",
              projectId: "proj-2",
              title: "Wire keybindings",
              updatedAt: at("2026-01-01T04:00:00.000Z"),
            }),
          ],
        },
      },
    }),
    ImageLightbox.layer,
    TestGlobalEvents.layer,
  );

/** A memory history that also records the URLs the app pushed and replaced, in order. */
const recordedHistory = (url: string) => {
  const history = Router.memoryHistory(url);
  const steps: Array<string> = [];
  return {
    steps,
    history: {
      ...history,
      push: (to: string, state: unknown) => {
        steps.push(`push ${to}`);
        history.push(to, state);
      },
      replace: (to: string, state: unknown) => {
        steps.push(`replace ${to}`);
        history.replace(to, state);
      },
    },
  };
};

it.effect("rows take focus by keyboard, and a utility page leaves on Back", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const router = yield* Router.Router;

    yield* play.keydown(row("Try Effect UI"), "ArrowDown");
    yield* play.expect(row("Port the sidebar")).toBeFocused();
    yield* play.keydown(row("Port the sidebar"), "End");
    // Nothing is settled, so the shelf's header is no toggle and End stops on the last row.
    yield* play.expect(row("Wire keybindings")).toBeFocused();

    const sidebar = (name: string) =>
      Locator.inside(HtmlLocator.label("Sidebar"), HtmlLocator.role("button", { name }));
    yield* play.click(sidebar("Pull requests"));
    assert.strictEqual(router.location().route._tag, "PullRequests");
    yield* play.click(sidebar("Back"));
    assert.strictEqual(router.location().url, "/threads/thread-1");
  }).pipe(Effect.provide(sidebarApp)),
);

it.effect("the brand goes home as a new Back stop, as apps/web", () => {
  const recorded = recordedHistory("/local/thread-1");
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const brand = HtmlLocator.role("link", { name: "T3 Code home" });
    yield* play.expect(row("Try Effect UI")).toExist();
    recorded.steps.length = 0;
    yield* play.click(brand);
    yield* play.expect(brand).toExist();
    // The thread's entry stays, so Back returns to it.
    assert.deepStrictEqual(
      recorded.steps.filter((step) => !step.startsWith("replace /draft/")),
      ["replace /local/thread-1", "push /", "replace /new?env=local&project=proj-2"],
    );
  }).pipe(Effect.provide(twoProjects(recorded.history)));
});

it.effect("archiving the open thread opens a draft in its own project, and Undo reopens it", () => {
  const recorded = recordedHistory("/local/thread-1");
  return Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    yield* play.fire(row("Try Effect UI"), "contextmenu", pointer);
    yield* play.click(HtmlLocator.role("menuitem", { name: "Archive" }));
    yield* play.expect(row("Try Effect UI")).toBeAbsent();
    const pushed = () =>
      recorded.steps.flatMap((step) => (step.startsWith("push ") ? [step.slice(5)] : []));
    assert.deepStrictEqual(pushed(), ["/new?env=local&project=proj-1"]);

    yield* play.click(HtmlLocator.role("button", { name: "Undo" }));
    yield* play.expect(row("Try Effect UI")).toExist();
    assert.strictEqual(pushed().at(-1), "/local/thread-1");
  }).pipe(Effect.provide(twoProjects(recorded.history)));
});

it.effect(
  "the search box lists recent searches once clicked or ArrowDown, they fill it, and clearing it brings the threads back (#58774, #71161)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const search = HtmlLocator.label("Search threads");
      const recent = HtmlLocator.role("listbox", { name: "Recent searches" });
      const clear = HtmlLocator.role("button", { name: "Clear thread search" });

      // A search that finds nothing is kept once it is left, as is one that is used.
      yield* play.type(search, "no matching thread");
      yield* play.keydown(search, "Escape");
      yield* play.expect(search).toHaveValue("");
      yield* play.expect(row("Try Effect UI")).toExist();
      yield* play.type(search, "keybind");
      yield* play.keydown(search, "Enter");
      yield* play.click(clear);
      yield* play.expect(recent).toBeAbsent();
      yield* play.expect(row("Try Effect UI")).toExist();

      yield* play.click(search);
      yield* play.expect(recent).toExist();
      yield* play.expect(row("Try Effect UI")).toBeAbsent();
      yield* play.keydown(search, "ArrowDown");
      yield* play.expect(option("keybind")).toHaveAttribute("aria-selected", "true");
      yield* play.keydown(search, "Enter");
      yield* play.expect(search).toHaveValue("keybind");
      yield* play.expect(recent).toBeAbsent();
      yield* play.click(clear);
      yield* play.expect(row("Try Effect UI")).toExist();

      // ArrowDown over the threads opens the recent searches on the newest.
      yield* play.keydown(search, "ArrowDown");
      yield* play.expect(option("keybind")).toHaveAttribute("aria-selected", "true");
      yield* play.click(option("no matching thread"));
      yield* play.expect(search).toHaveValue("no matching thread");
      yield* play.click(clear);
      yield* play.expect(row("Try Effect UI")).toExist();

      yield* play.click(search);
      yield* play.click(HtmlLocator.role("button", { name: "Clear search history" }));
      yield* play.expect(recent).toBeAbsent();
      yield* play.expect(row("Try Effect UI")).toExist();
    }).pipe(Effect.provide(sidebarApp)),
);

it.effect("a woken thread's snooze menu dismisses its Woke notification first", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const woke = Locator.inside(row("Port the sidebar"), Locator.text("Woke", { exact: false }));
    yield* play.expect(woke).toExist();
    yield* play.click(
      Locator.inside(
        row("Port the sidebar"),
        HtmlLocator.role("button", { name: "Woke from snooze" }),
      ),
    );
    yield* play.click(HtmlLocator.role("menuitem", { name: "Dismiss Woke notification" }));
    yield* play.expect(HtmlLocator.role("menu")).toBeAbsent();
    yield* play.expect(woke).toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/threads/thread-1",
          primary: {
            shell: {
              threads: [
                threeThreads[0]!,
                thread({
                  id: "thread-2",
                  projectId: "proj-1",
                  title: "Port the sidebar",
                  updatedAt: at("2025-12-31T20:00:00.000Z"),
                  snoozedAt: at("2025-12-31T21:00:00.000Z"),
                  snoozedUntil: at("2025-12-31T22:00:00.000Z"),
                  lastVisitedAt: at("2025-12-31T20:00:00.000Z"),
                }),
              ],
            },
          },
        }),
        TestGlobalEvents.layer,
      ),
    ),
  ),
);

it.effect(
  "a run that ended on blocked tool calls asks for you until it is opened, then shows its running work, as apps/web (#64565, #66848)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.expect(row("Blocked, not opened, Needs you")).toExist();
      // Opened, it waits on its running work again, on the Working shelf.
      yield* play.click(HtmlLocator.role("button", { name: /^Working/ }));
      yield* play.expect(row("Blocked and opened, Waiting")).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              shell: {
                threads: [
                  threeThreads[0]!,
                  ...[
                    { id: "thread-2", title: "Blocked, not opened", visited: "20:00" },
                    { id: "thread-3", title: "Blocked and opened", visited: "22:00" },
                  ].map(({ id, title, visited }) =>
                    thread({
                      id,
                      projectId: "proj-1",
                      title,
                      latestRunId: `run-${id}`,
                      latestRunCompletedAt: at("2025-12-31T21:00:00.000Z"),
                      latestRunPermissionDenied: true,
                      // Awaited work still runs, which a block the user hasn't seen outranks.
                      pendingBackgroundTasks: [{ taskId: "watch", kind: "command", awaited: true }],
                      updatedAt: at("2025-12-31T21:00:00.000Z"),
                      lastVisitedAt: at(`2025-12-31T${visited}:00.000Z`),
                    }),
                  ),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "a finished thread stays on the Working shelf while its side chat runs, as apps/web (#71171)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const working = HtmlLocator.role("button", { name: /^Working/ });
      yield* play.click(working);
      yield* play.expect(row("Port the sidebar")).toExist();
      // A failed thread needs the user, whatever its side chat does, so it stays out of Working.
      yield* play.click(working);
      yield* play.expect(row("Port the sidebar")).toBeAbsent();
      yield* play.expect(row("Wire keybindings")).toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({
            url: "/threads/thread-1",
            primary: {
              shell: {
                threads: [
                  threeThreads[0]!,
                  ...[
                    { id: "thread-2", title: "Port the sidebar", status: "completed" as const },
                    { id: "thread-3", title: "Wire keybindings", status: "failed" as const },
                  ].flatMap(({ id, title, status }) => [
                    thread({
                      id,
                      projectId: "proj-1",
                      title,
                      status,
                      latestRunId: `run-${id}`,
                      latestRunCompletedAt: at("2025-12-31T21:00:00.000Z"),
                      updatedAt: at("2025-12-31T21:00:00.000Z"),
                      lastVisitedAt: at("2025-12-31T22:00:00.000Z"),
                    }),
                    thread({
                      id: `side-${id}`,
                      projectId: "proj-1",
                      title: `Side chat of ${title}`,
                      status: "running",
                      latestRunId: `run-side-${id}`,
                      activeRunId: `run-side-${id}`,
                      lineage: {
                        rootThreadId: id,
                        parentThreadId: id,
                        relationshipToParent: "fork",
                        sideChat: true,
                      },
                    }),
                  ]),
                ],
              },
            },
          }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);

it.effect(
  "General hides a navigation entry from the sidebar until it is shown again, and names the links that are on (#67788)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const usage = HtmlLocator.role("button", { name: "Usage" });
      yield* play.expect(usage).toExist();

      yield* play.click(
        HtmlLocator.role("button", { name: "Navigation entries: Pull requests, Issues, Usage" }),
      );
      const usageItem = HtmlLocator.role("menuitemcheckbox", { name: "Usage" });
      yield* play.click(usageItem);
      yield* play.expect(usageItem).toHaveAttribute("aria-checked", "false");
      yield* play.expect(usage).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Pull requests" })).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Navigation entries: Pull requests, Issues" }))
        .toExist();

      yield* play.press("Escape");
      yield* play.click(HtmlLocator.role("button", { name: "Show all navigation entries" }));
      yield* play.expect(usage).toExist();
      yield* play
        .expect(
          HtmlLocator.role("button", { name: "Navigation entries: Pull requests, Issues, Usage" }),
        )
        .toExist();
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          makePlayApp({ url: "/settings/general", primary: { shell: { threads: threeThreads } } }),
          TestGlobalEvents.layer,
        ),
      ),
    ),
);
