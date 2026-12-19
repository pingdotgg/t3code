import { HtmlLocator, HtmlPlay, TestHtmlHost } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { Router } from "effect/ui";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { IssuesView } from "../IssuesView.ts";
import { RefocusEditTitle } from "./IssueDetailPanel.ts";
import { ListIssues } from "./issueList.ts";
import { underI18n } from "../../i18n/I18n.test-fixtures.ts";
import * as SourceControlApiFixtures from "../../services/SourceControlApi.test-fixtures.ts";
import { memoryShell } from "../../services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "../../services/layers.test-fixtures.ts";
import { ImageLightbox } from "../../ui/ImageLightbox.ts";

const older = {
  ...memoryShell.threads[0]!,
  id: ThreadId.make("thread-2"),
  title: "Port the sidebar",
  updatedAt: "2026-11-20T00:00:00.000Z",
};

const testLayer = LayersFixtures.makeTestWith(
  { server: { shell: { ...memoryShell, threads: [...memoryShell.threads, older] } } },
  Layer.mergeAll(
    ListIssues.layer.pipe(Layer.provideMerge(SourceControlApiFixtures.layerMemory)),
    ImageLightbox.layer,
    Router.PatchSearch.toLayer(() => Effect.succeed("stale" as const)),
  ),
);

const highlighted = (name: string) =>
  Locator.and(
    HtmlLocator.role("option", { name: new RegExp(name) }),
    Locator.attr("data-highlighted"),
  );

it.effect(
  "the link picker highlights the newest thread, moves with the arrow keys and picks on Enter",
  () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
      yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
      yield* play.click(HtmlLocator.role("button", { name: "Link to thread" }));

      const input = HtmlLocator.placeholder("Search threads or projects...");
      yield* play.expect(highlighted("Try Effect UI")).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: /Port the sidebar/ })).toExist();
      yield* play.focus(input);
      yield* play.keydown(input, "ArrowDown");
      yield* play.expect(highlighted("Port the sidebar")).toExist();
      yield* play.expect(highlighted("Try Effect UI")).toBeAbsent();
      yield* play.keydown(input, "Enter");
      yield* play.expect(input).toBeAbsent();
    }).pipe(Effect.provide(testLayer)),
);

it.effect("a saved or unchanged issue title hands focus back to Edit title", () =>
  Effect.gen(function* () {
    const host = yield* TestHtmlHost.TestHtmlHost;
    const play = yield* HtmlPlay.make(underI18n(IssuesView), { theme: "dark" });
    yield* play.click(HtmlLocator.role("button", { name: /^#98 / }));
    const editTitle = HtmlLocator.label("Edit title");
    const field = HtmlLocator.label("Issue title");

    // Submitting the title unchanged closes the editor as Cancel does.
    yield* play.click(editTitle);
    yield* play.submit(field);
    yield* play.expect(field).toBeAbsent();
    assert.strictEqual(host.activeElement()?.attrs["aria-label"], "Edit title");

    // A saved title brings back Edit title, which takes focus the save left on the page.
    yield* play.click(editTitle);
    yield* play.type(field, " renamed");
    yield* play.submit(field);
    yield* play.expect(field).toBeAbsent();
    yield* play.mounted(editTitle, RefocusEditTitle);
  }).pipe(Effect.provide(testLayer)),
);
