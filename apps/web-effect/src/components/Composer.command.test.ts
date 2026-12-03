import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, layer } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SettingsCoreApi from "../services/SettingsCoreApi.ts";
import * as SettingsCoreApiFixtures from "../services/SettingsCoreApi.test-fixtures.ts";
import * as ComposerApiFixtures from "../services/ComposerApi.test-fixtures.ts";
import { StartSideChat, ToggleFavorite } from "./Composer.ts";

const codex = ProviderInstanceId.make("codex");

layer(ToggleFavorite.layer.pipe(Layer.provideMerge(SettingsCoreApiFixtures.makeMemory())), {
  buildPerTest: true,
})("ToggleFavorite", (it) => {
  it.effect("toggles from the saved favorites, so quick toggles all land", () =>
    Effect.gen(function* () {
      const core = yield* SettingsCoreApi.SettingsCoreApi;
      yield* ToggleFavorite.make({ provider: codex, model: "gpt-5" }).effect;
      yield* ToggleFavorite.make({ provider: codex, model: "o3" }).effect;
      yield* ToggleFavorite.make({ provider: codex, model: "gpt-5" }).effect;
      const saved = yield* core.clientSettings.pipe(Stream.take(1), Stream.runHead);
      assert.deepStrictEqual(
        saved._tag === "Some" ? saved.value.favorites.map((fav) => fav.model) : null,
        ["o3"],
      );
    }),
  );
});

const sideChatInput = {
  threadId: ThreadId.make("thread-1"),
  text: "Why this way?",
  provider: codex,
  model: "gpt-5",
  modelOptions: [],
  attachments: [],
  dispatchMode: "auto",
  freshContext: false,
  threadMentions: [],
  compactFirst: false,
} as const;

const discarded: Array<ThreadId> = [];
layer(
  StartSideChat.layer.pipe(
    Layer.provideMerge(
      ComposerApiFixtures.makeMemory({
        failSend: true,
        onDiscardSideChat: (threadId) => discarded.push(threadId),
      }),
    ),
  ),
)("StartSideChat", (it) => {
  it.effect("drops the side chat its message never reached, as apps/web", () =>
    Effect.gen(function* () {
      const result = yield* StartSideChat.make({ input: sideChatInput, runtimeMode: null }).effect;
      assert.strictEqual(result._tag, "FailedSend");
      assert.deepStrictEqual(discarded, [ThreadId.make("thread-side-1")]);
    }),
  );
});
