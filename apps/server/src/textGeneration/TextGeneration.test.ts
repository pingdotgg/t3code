import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TextGeneration from "./TextGeneration.ts";

it.effect("writes side-chat text from one empty folder outside the project", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const observed = yield* Deferred.make<{ cwd: string; entries: ReadonlyArray<string> }>();
    const layerTextGeneration = Layer.mock(TextGeneration.TextGeneration)({
      generateSideChatText: (input) =>
        fs.readDirectory(input.cwd).pipe(
          Effect.orDie,
          Effect.tap((entries) => Deferred.succeed(observed, { cwd: input.cwd, entries })),
          Effect.as({ text: "ok" }),
        ),
    });

    const result = yield* TextGeneration.generateIsolatedSideChatText({
      kind: "opening_summary",
      prompt: "What the side chat covers.",
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.1-codex" },
    }).pipe(Effect.provide(layerTextGeneration));

    const { cwd, entries } = yield* Deferred.await(observed);
    const { providerStatusCacheDir } = yield* ServerConfig.ServerConfig;
    assert.deepStrictEqual(result, { text: "ok" });
    assert.strictEqual(cwd, `${providerStatusCacheDir}/side-chat-text`);
    assert.deepStrictEqual(entries, []);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3code-side-chat-text-test-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
