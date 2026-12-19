import { ProviderInstanceId } from "@t3tools/contracts";
import { assert, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { memoryStorage } from "../../domain/composer/appsWebDrafts.test-fixtures.ts";
import { draftPickOf, SaveDraftPickOptions } from "./draftPicks.ts";

const codex = ProviderInstanceId.make("codex");
const KEY = "t3code.effect.composer.draftPicks";

it.effect("a held pick keeps the traits chosen for its model, not another model's", () =>
  Effect.gen(function* () {
    const { storage } = memoryStorage({
      [KEY]: JSON.stringify({ thread: { model: { provider: "codex", model: "gpt-5" } } }),
    });
    vi.stubGlobal("window", { localStorage: storage });
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllGlobals()));
    const options = [{ id: "reasoningEffort", value: "high" }];

    yield* SaveDraftPickOptions.make({
      key: "thread",
      choice: { provider: codex, model: "gpt-5.5" },
      options,
    }).effect;
    assert.deepStrictEqual(draftPickOf("thread").model, { provider: codex, model: "gpt-5" });

    yield* SaveDraftPickOptions.make({
      key: "thread",
      choice: { provider: codex, model: "gpt-5" },
      options,
    }).effect;
    assert.deepStrictEqual(draftPickOf("thread").model, {
      provider: codex,
      model: "gpt-5",
      options,
    });
  }),
);
