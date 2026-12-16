import { ProjectId, ThreadId } from "@t3tools/contracts";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import { I18n } from "./i18n/I18n.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { Toast } from "./ui/index.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";

const threadId = ThreadId.make("thread-linked");
const link = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 142,
  url: "https://github.com/pingdotgg/t3code/pull/142",
  source: "created" as const,
  linkedAt: "2026-11-01T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

const testLayer = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(
    // The thread links the pull request the memory source control serves.
    ThreadApiFixtures.makeMemory({
      relations: {
        [threadId]: {
          projectId: ProjectId.make("proj-1"),
          current: link,
          others: [],
          lineage: [],
          runningCount: 0,
          issues: [],
        },
      },
    }),
    Confirmations.layer,
    ImageLightbox.layer,
  ),
);

const HostedDiffView = Html.component({
  name: "HostedDiffView",
  props: DiffViewProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        Toast.Provider(h, {
          children: [
            Toast.ScopedOwner(h, {
              props: { scope: null },
              view: () => DiffView(h, { props: h.props }),
            }),
          ],
        }),
    }),
});

it.effect("opens the branch's pull request and its linked items in the panel", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      cwd: "/repo/codething-mvp",
      files: [],
      theme: "dark" as const,
      threadId,
      environmentId: memoryEnvironmentId,
      turnCount: 0,
    });

    yield* play.click(HtmlLocator.role("button", { name: /^Pull request/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "More pull request actions" })).toExist();

    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Linked items/ }));
    yield* play.expect(HtmlLocator.role("button", { name: "Actions for #142" })).toExist();
    // Linked, open and synced each read on their own, as in apps/web.
    const summary = Locator.attr("data-linked-items-summary", "");
    yield* play.expect(Locator.inside(summary, Locator.text("1 linked"))).toExist();
    yield* play.expect(Locator.inside(summary, Locator.text("1 open"))).toExist();
    // A repository every link shares is named once above them, as in apps/web.
    yield* play
      .expect(Locator.inside(Locator.tag("h2"), Locator.text("pingdotgg/t3code")))
      .toExist();
  }).pipe(Effect.provide(testLayer)),
);

const unchained = (number: number, linkedAt: string) => ({
  ...link,
  number,
  url: `https://github.com/pingdotgg/t3code/pull/${number}`,
  source: "agent" as const,
  linkedAt,
});

it.effect("sorts the thread's linked pull requests by number, as apps/web", () =>
  Effect.gen(function* () {
    const play = yield* HtmlPlay.make(HostedDiffView, {
      cwd: "/repo/codething-mvp",
      files: [],
      theme: "dark" as const,
      threadId,
      environmentId: memoryEnvironmentId,
      turnCount: 0,
    });
    yield* play.click(HtmlLocator.role("button", { name: "Add panel surface" }));
    yield* play.click(HtmlLocator.role("menuitem", { name: /^Linked items/ }));
    const order = () =>
      Locator.all(play.root.container, Locator.attr("data-linked-pull-request")).map(
        (row) => row.attrs?.["data-linked-pull-request"],
      );
    yield* play.expect(HtmlLocator.role("button", { name: "Actions for #150" })).toExist();
    assert.deepStrictEqual(order(), [
      "github.com:pingdotgg/t3code#150",
      "github.com:pingdotgg/t3code#120",
      "github.com:pingdotgg/t3code#142",
    ]);

    yield* play.click(HtmlLocator.role("button", { name: "Sort pull requests: Recently updated" }));
    yield* play.click(HtmlLocator.role("menuitemradio", { name: "Number" }));
    yield* play
      .expect(HtmlLocator.role("button", { name: "Sort pull requests: Number" }))
      .toExist();
    assert.deepStrictEqual(order(), [
      "github.com:pingdotgg/t3code#120",
      "github.com:pingdotgg/t3code#142",
      "github.com:pingdotgg/t3code#150",
    ]);
  }).pipe(
    Effect.provide(
      LayersFixtures.makeTestWith(
        { url: "/" },
        Layer.mergeAll(
          ThreadApiFixtures.makeMemory({
            relations: {
              [threadId]: {
                projectId: ProjectId.make("proj-1"),
                current: unchained(150, "2026-11-03T00:00:00.000Z"),
                others: [
                  unchained(120, "2026-11-02T00:00:00.000Z"),
                  unchained(142, "2026-11-01T00:00:00.000Z"),
                ],
                lineage: [],
                runningCount: 0,
                issues: [],
              },
            },
          }),
          Confirmations.layer,
          ImageLightbox.layer,
        ),
      ),
    ),
  ),
);
