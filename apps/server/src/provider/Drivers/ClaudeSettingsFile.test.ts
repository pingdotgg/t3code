// oxlint-disable effecttsgo/node-builtin-import -- FileSystem cannot create a FIFO.
import * as NodeChildProcess from "node:child_process";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readClaudeSettingsFile } from "./ClaudeSettingsFile.ts";

it.layer(NodeServices.layer)("readClaudeSettingsFile", (it) => {
  it.effect.each(["linux", "darwin"] as const)(
    "reads, misses and refuses files on %s",
    (platform) =>
      Effect.gen(function* () {
        if (yield* HostProcess.isWindows) return;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-settings-" });
        const settings = path.join(dir, "settings.json");
        yield* fs.writeFileString(settings, '{"env":{"A":"1"}}');
        const fifo = path.join(dir, "settings.local.json");
        NodeChildProcess.execFileSync("mkfifo", [fifo]);

        const read = (file: string) =>
          readClaudeSettingsFile(file).pipe(Effect.provideService(HostProcess.Platform, platform));
        assert.equal(yield* read(settings), '{"env":{"A":"1"}}');
        assert.isUndefined(yield* read(path.join(dir, "missing.json")));
        const refused = yield* read(fifo).pipe(Effect.flip);
        assert.equal(refused.reason, "unreadable");
      }),
  );
});
