import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { resolveClaudeSettingsInWorker } from "./ClaudeSettingsResolution.ts";

it.live("resolveClaudeSettingsInWorker resolves settings with the SDK in a child process", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-settings-" });
    yield* fs.makeDirectory(path.join(cwd, ".claude"));
    yield* fs.writeFileString(
      path.join(cwd, ".claude", "settings.local.json"),
      JSON.stringify({ disableAutoMode: "disable" }),
    );

    const resolved = yield* resolveClaudeSettingsInWorker({ cwd, settingSources: ["local"] });

    assert.strictEqual(resolved.effective.disableAutoMode, "disable");
    assert.deepEqual(
      resolved.sources.map(({ source, settings }) => [source, settings.disableAutoMode]),
      [["local", "disable"]],
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
