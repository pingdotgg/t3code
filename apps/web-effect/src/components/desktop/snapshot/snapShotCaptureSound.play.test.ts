import { Component } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import {
  type DesktopSnapShotEvent,
  ProjectId,
  ProviderInstanceId,
  type SnapShotSound,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { I18n } from "../../../i18n/I18n.ts";
import * as ComposerApiFixtures from "../../../services/ComposerApi.test-fixtures.ts";
import * as DesktopHostFixtures from "../../../services/DesktopHost.test-fixtures.ts";
import * as SnapShots from "../../../services/desktop/SnapShots.ts";
import * as LayersFixtures from "../../../services/layers.test-fixtures.ts";
import * as SettingsCoreApiFixtures from "../../../services/SettingsCoreApi.test-fixtures.ts";
import { memoryEnvironmentId } from "../../../services/T3Server.test-fixtures.ts";
import { Toast } from "../../../ui/index.ts";
import { Confirmations } from "../../../ui/Confirmations.ts";
import { ImageLightbox } from "../../../ui/ImageLightbox.ts";
import { Composer, ComposerProps } from "../../Composer.ts";

const HostedComposer = Html.component({
  name: "HostedComposer",
  props: ComposerProps,
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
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
                view: () => Composer(h, { props: h.props }),
              }),
            ],
          }),
      }),
  })
  .pipe(Component.provide([Confirmations.layer, ImageLightbox.layer]));

const props = {
  threadId: ThreadId.make("thread-1"),
  environmentId: memoryEnvironmentId,
  cwd: "/workspace/codething-mvp",
  isRunning: false,
  isSending: false,
  provider: ProviderInstanceId.make("devReplay"),
  model: "showcase",
  interactionMode: "default",
  modelOptions: [
    {
      provider: ProviderInstanceId.make("devReplay"),
      providerLabel: "Replay (dev)",
      model: "showcase",
      modelLabel: "Showcase",
    },
  ],
  sendsDirectly: true,
  projectId: ProjectId.make("proj-1"),
} as const;

/** Runs `test` with a recording `Audio`, answering the sounds it was asked to play. */
const withAudio = <A, E, R>(test: (played: Array<string>) => Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const played: Array<string> = [];
    vi.stubGlobal(
      "Audio",
      class {
        preload = "";
        currentTime = 0;
        constructor(readonly src: string) {}
        play() {
          played.push(this.src);
          return Promise.resolve();
        }
      },
    );
    return test(played);
  }).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllGlobals())));

const composerWith = (sound: SnapShotSound, playSound: boolean) => {
  const listeners = new Set<(event: DesktopSnapShotEvent) => void>();
  const layer = LayersFixtures.makeTestWith(
    { url: "/threads/thread-1" },
    Layer.mergeAll(
      ComposerApiFixtures.makeMemory({}),
      SettingsCoreApiFixtures.makeMemory({
        client: {
          snapShotEnabled: true,
          snapShotAnimations: false,
          snapShotPlaySound: playSound,
          snapShotSound: sound,
        },
      }),
      SnapShots.layerFor(
        DesktopHostFixtures.fakeDesktopBridge({
          onSnapShotEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          listPendingSnapShots: async () => [],
        }),
      ),
    ),
  );
  const start = (id: string) => {
    for (const listener of listeners) listener({ type: "started", id });
  };
  return { layer, start };
};

it.effect("a capture that starts plays the chosen sound once, as apps/web's coordinator", () =>
  withAudio((played) => {
    const { layer, start } = composerWith("camera-shutter", true);
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, props);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      start("capture-1");
      start("capture-1");
      yield* TestHost.settle;
      assert.strictEqual(played.length, 1);
      assert.match(played[0] ?? "", /snap-shot-click/);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("with the sound off a capture starts silently", () =>
  withAudio((played) => {
    const { layer, start } = composerWith("soft-pop", false);
    return Effect.gen(function* () {
      const play = yield* HtmlPlay.make(HostedComposer, props);
      yield* play.expect(HtmlLocator.label("Message")).toExist();
      start("capture-1");
      yield* TestHost.settle;
      assert.deepStrictEqual(played, []);
    }).pipe(Effect.provide(layer));
  }),
);
