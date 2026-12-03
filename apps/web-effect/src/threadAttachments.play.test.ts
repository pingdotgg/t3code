import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { ThreadView, ThreadViewProps } from "./components/ThreadView.ts";
import { projectThreadSnapshot } from "./domain/thread/timeline.ts";
import { I18n } from "./i18n/I18n.ts";
import * as Timeline from "./domain/thread/timeline.test-fixtures.ts";
import * as LayersFixtures from "./services/layers.test-fixtures.ts";
import { memoryEnvironmentId } from "./services/T3Server.test-fixtures.ts";
import * as ThreadApiFixtures from "./services/ThreadApi.test-fixtures.ts";
import { Confirmations } from "./ui/Confirmations.ts";
import { ImageLightbox } from "./ui/ImageLightbox.ts";
import { Toast } from "./ui/index.ts";

const HostedThreadView = Html.component({
  name: "HostedThreadView",
  props: ThreadViewProps,
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () => Toast.Provider(h, { children: [ThreadView(h, { props: h.props })] }),
    }),
});

const { threadId, projection } = Timeline;

const openThread = HtmlPlay.make(HostedThreadView, {
  threadId,
  environmentId: memoryEnvironmentId,
  projectTitle: "codething-mvp",
  cwd: "",
  modelOptions: [],
  diffPanelOpen: false,
  terminalOpen: false,
  theme: "dark",
});

const testLayer = LayersFixtures.makeTestWith(
  { url: "/" },
  Layer.mergeAll(
    Confirmations.layer,
    ImageLightbox.layer,
    ThreadApiFixtures.makeMemory({
      snapshots: { [threadId]: projectThreadSnapshot(projection) },
    }),
  ),
);

const conversation = HtmlLocator.role("region", { name: "Conversation" });

it.effect("a file dropped on the conversation attaches to the composer", () =>
  Effect.gen(function* () {
    const play = yield* openThread;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    yield* play.drop(conversation, { files: [file] });
    yield* play.expect(HtmlLocator.role("button", { name: "Remove notes.txt" })).toExist();
  }).pipe(Effect.provide(testLayer)),
);

it.effect("a paste made in the conversation goes into the composer", () =>
  Effect.gen(function* () {
    const play = yield* openThread;
    yield* play.expect(Locator.text("Added clamp to src/math.ts.")).toExist();
    yield* play.fire(conversation, "paste", { text: "from the clipboard", files: [] });
    // The prompt holds the draft's text until its editor loads, which a Play never mounts.
    yield* play.expect(Locator.text("from the clipboard")).toExist();
  }).pipe(Effect.provide(testLayer)),
);
