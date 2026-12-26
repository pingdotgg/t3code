import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Router from "effect/ui/Router";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlPlay from "effect/ui/html/testing/HtmlPlay";
import * as TestGlobalEvents from "effect/ui/html/testing/TestGlobalEvents";
import * as Locator from "effect/ui/testing/Locator";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SettingsCoreApi from "../src/services/SettingsCoreApi.ts";
import * as TestClock from "effect/testing/TestClock";

import { AppNoDeps } from "../src/components/App.ts";
import { AppRoute } from "../src/routes.ts";
import { project, thread } from "../testkit/FakeServer.ts";
import { makePlayApp } from "../testkit/PlayApp.ts";

const at = (iso: string) => DateTime.makeUnsafe(iso);
const link = (number: number, snapshot: { readonly title: string } | null) => ({
  host: "github.com",
  repository: "acme/api",
  number,
  url: `https://github.com/acme/api/pull/${number}`,
  source: "agent" as const,
  linkedAt: "2026-01-01T00:10:00.000Z",
  snapshot:
    snapshot === null
      ? null
      : {
          state: "open" as const,
          title: snapshot.title,
          headBranch: "fix/title",
          baseBranch: "main",
          isDraft: false,
          updatedAt: "2026-01-01T00:10:00.000Z",
          syncedAt: "2026-01-01T00:10:00.000Z",
        },
  stack: null,
});

/**
 * This machine's open thread and "Hebrew copy", whose pull request's title is right-to-left; the
 * build box's card on a branch, with a linked pull request not synced yet.
 */
const cardsApp = Layer.mergeAll(
  makePlayApp({
    url: "/local/thread-1",
    primary: {
      shell: {
        projects: [
          project({ id: "proj-1", title: "acme-api", workspaceRoot: "/workspace/acme-api" }),
        ],
        threads: [
          thread({
            id: "thread-1",
            projectId: "proj-1",
            title: "Try Effect UI",
            updatedAt: at("2026-01-01T03:00:00.000Z"),
          }),
          thread({
            id: "thread-3",
            projectId: "proj-1",
            title: "Hebrew copy",
            updatedAt: at("2026-01-01T01:00:00.000Z"),
            pullRequests: [link(7, { title: "תיקון כותרת" })],
          }),
        ],
      },
    },
    saved: [
      {
        environmentId: EnvironmentId.make("build-box"),
        label: "Build box",
        shell: {
          projects: [
            project({ id: "proj-box", title: "acme-api", workspaceRoot: "/srv/acme-api" }),
          ],
          threads: [
            thread({
              id: "thread-2",
              projectId: "proj-box",
              title: "Fix login rate limiter",
              branch: "feature/rate-limit",
              updatedAt: at("2026-01-01T02:00:00.000Z"),
              pullRequests: [link(42, null)],
            }),
          ],
        },
      },
    ],
  }),
  TestGlobalEvents.layer,
);

const card = HtmlLocator.role("button", { name: /^Fix login rate limiter/ });
const inCard = (locator: Locator.Locator) => Locator.inside(card, locator);

it.effect(
  "Customize's arrow keys move a card's item between lines, the cards follow, and Reset brings it back",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      const router = yield* Router.Router;
      // apps/web's default card: the machine on the bottom line, the branch hidden.
      yield* play.expect(inCard(Locator.text("Build box", { exact: false }))).toExist();
      yield* play.expect(inCard(Locator.text("feature/rate-limit", { exact: false }))).toBeAbsent();

      yield* router.push(AppRoute.SettingsSection({ params: { section: "appearance" } }));
      yield* play.click(Locator.text("Customize", { exact: false }));
      // Down moves an item a line down: the machine, on the bottom line, to Hidden.
      yield* play.focus(HtmlLocator.label("Move Environment"));
      yield* play.press("ArrowDown");
      yield* play.expect(Locator.text("Environment moved to Hidden", { exact: false })).toExist();
      yield* play.click(
        Locator.inside(
          Locator.attr("data-slot", "dialog-footer"),
          Locator.text("Done", { exact: false }),
        ),
      );

      yield* router.back;
      yield* play.expect(inCard(Locator.text("Build box", { exact: false }))).toBeAbsent();
      yield* play
        .expect(inCard(Locator.text("Fix login rate limiter", { exact: false })))
        .toExist();

      yield* router.push(AppRoute.SettingsSection({ params: { section: "appearance" } }));
      yield* play.click(HtmlLocator.label("Reset sidebar thread rows to default"));
      yield* router.back;
      yield* play.expect(inCard(Locator.text("Build box", { exact: false }))).toExist();
    }).pipe(Effect.provide(cardsApp)),
);

it.effect(
  "the collapsed sidebar's toggle follows the header's drag region, and palette rows show each pull request's status, a right-to-left title in its tooltip (#53601)",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
      yield* play.click(HtmlLocator.role("button", { name: "Toggle main sidebar" }));
      yield* play.expect(Locator.attr("data-sidebar-state", "collapsed")).toExist();
      // Electron builds drag regions in document order, so a later header would take its clicks.
      const order: ReadonlyArray<unknown> = Locator.elements(play.root.container);
      const control = order.indexOf(play.root.get(Locator.attr("data-sidebar-control")));
      const header = order.indexOf(play.root.get(Locator.className("workspace-titlebar")));
      assert.isAbove(header, -1);
      assert.isAbove(control, header);

      yield* play.press("k", isMacPlatform(navigator.platform) ? { meta: true } : { ctrl: true });
      const inRow = (name: RegExp, locator: Locator.Locator) =>
        Locator.inside(HtmlLocator.role("option", { name }), locator);
      // Rows rank and label by the palette's clock, which reports once the palette shows.
      yield* TestClock.adjust("1 millis");
      yield* play
        .expect(inRow(/^Fix login/, HtmlLocator.role("img", { name: "PR #42, status pending" })))
        .toExist();
      const icon = inRow(
        /^Hebrew copy/,
        HtmlLocator.role("img", { name: "PR #7 - Open: תיקון כותרת" }),
      );
      yield* play.expect(icon).toHaveAttribute("class", /text-emerald-600/);
      // A right-to-left title keeps its opening words, truncating at its own end.
      yield* play.fire(icon, "pointerenter");
      yield* play.fire(icon, "pointermove");
      yield* TestClock.adjust("1 second");
      yield* play.expect(Locator.attr("dir", "rtl")).toHaveText("תיקון כותרת");
    }).pipe(Effect.provide(cardsApp)),
);

it.effect("a hidden project icon stays hidden on Settled rows (#61423)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const settled = HtmlLocator.role("button", { name: /^Old notes/ });
    yield* play.click(HtmlLocator.role("button", { name: /Settled/ }));
    // The project's icon leads the row until the layout hides it. It is a monogram or, once the
    // server mints the icon file's URL, that image, so the check is on its slot, not its text.
    const icon = Locator.inside(
      settled,
      // Either form: neither not-a-monogram nor not-an-image.
      Locator.not(
        Locator.and(
          Locator.not(Locator.attr("data-slot", "project-monogram")),
          Locator.not(Locator.tag("img")),
        ),
      ),
    );
    yield* play.expect(icon).toHaveCount(1);

    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({
      sidebarRowLayout: {
        top: ["spacer", "time"],
        middle: ["title:truncate", "projectName"],
        bottom: ["environment:wide", "spacer", "pullRequest", "issues", "agents"],
        hidden: ["projectIcon", "branch:wide"],
      },
    });
    yield* play.expect(icon).toBeAbsent();
    yield* play.expect(settled).toHaveText(/^Old notes/);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              threads: [
                thread({
                  id: "thread-1",
                  projectId: "proj-1",
                  title: "Try Effect UI",
                  updatedAt: at("2026-01-01T03:00:00.000Z"),
                }),
                thread({
                  id: "thread-4",
                  projectId: "proj-1",
                  title: "Old notes",
                  updatedAt: at("2026-01-01T00:30:00.000Z"),
                  settledOverride: "settled",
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

it.effect("a worktree thread on a detached HEAD shows its worktree, as apps/web (#63047)", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(AppNoDeps, Router.props(AppRoute));
    const settings = yield* SettingsCoreApi.SettingsCoreApi;
    yield* settings.updateClientSettings({
      sidebarRowLayout: {
        top: ["spacer", "time"],
        middle: ["title:truncate"],
        bottom: ["branch:wide"],
        hidden: ["projectIcon", "projectName", "environment:wide"],
      },
    });
    const detached = HtmlLocator.role("button", { name: /^Bisect the flake/ });
    yield* play
      .expect(Locator.inside(detached, Locator.text("Detached HEAD", { exact: false })))
      .toExist();
    // A thread with no worktree and no branch shows no branch item.
    yield* play
      .expect(
        Locator.inside(
          HtmlLocator.role("button", { name: /^Try Effect UI/ }),
          Locator.text("Detached HEAD", { exact: false }),
        ),
      )
      .toBeAbsent();
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        makePlayApp({
          url: "/local/thread-1",
          primary: {
            shell: {
              projects: [
                project({ id: "proj-1", title: "acme-api", workspaceRoot: "/workspace/acme-api" }),
              ],
              threads: [
                thread({
                  id: "thread-1",
                  projectId: "proj-1",
                  title: "Try Effect UI",
                  updatedAt: at("2026-01-01T03:00:00.000Z"),
                }),
                thread({
                  id: "thread-5",
                  projectId: "proj-1",
                  title: "Bisect the flake",
                  worktreePath: "/workspace/.worktrees/acme-api-bisect",
                  updatedAt: at("2026-01-01T02:00:00.000Z"),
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
