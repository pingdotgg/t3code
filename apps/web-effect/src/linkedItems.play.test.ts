import { ProjectId, ThreadId } from "@t3tools/contracts";
import { Router } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { DiffView, DiffViewProps } from "./components/DiffView.ts";
import { I18n } from "./i18n/I18n.ts";
import { AppRoute } from "./routes.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import { Toast } from "./ui/index.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import * as T3ServerFixtures from "./services/T3Server.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";

const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };
const FakeHtmlHost = Layer.succeed(Html.Host, {
  focus: () => {},
  blur: () => {},
  scrollIntoView: () => {},
  measure: () => rect,
  select: () => {},
  requestSubmit: () => true,
  showPicker: () => true,
});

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

const testLayer = Layer.mergeAll(
  T3ServerFixtures.makeMemory(),
  LayersFixtures.layerMemory,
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
  FakeHtmlHost,
  Confirmations.layer,
  ImageLightbox.layer,
  Router.memory({ routes: AppRoute, url: "/" }),
).pipe(Layer.provideMerge(TestHost.layer()));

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
      view: () => Toast.Provider(h, { children: [DiffView(h, { props: h.props })] }),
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
  }).pipe(Effect.provide(testLayer)),
);
