import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { archiveCageSession } from "./ClaudeCage.ts";

it.effect("archives only a unique top-level session match and never retries a rejected POST", () =>
  Effect.gen(function* () {
    if ((yield* HostProcess.Platform) === "win32") return; // The fake Cage executable uses /bin/sh.
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const binary = path.join(root, "cage");
    const sessions = path.join(root, "mobile-cli-sessions");
    const id = "90f78934-9bc0-4973-9502-25c63941bdf5";
    const native = "0b30632f-eafa-447d-acdb-cc29732b99c0";
    yield* fs.makeDirectory(sessions);
    yield* fs.writeFileString(
      path.join(sessions, id + ".json"),
      JSON.stringify({
        id,
        turns: [{ text: "example".repeat(20000), cli_id: id }],
        cli_id: native,
        executions: [{ cli_id: id }],
      }),
    );
    yield* fs.writeFileString(
      binary,
      `#!/bin/sh
set -eu
cd "$(dirname "$0")"
echo "$3 $4" >> calls
if [ "$3" = GET ]; then
  cat list
elif [ -f reject ]; then
  echo '{"status":"completed","data":{"body":{"ok":false}}}'
else
  echo '{"status":"completed","data":{"body":{"ok":true}}}'
fi
`,
    );
    yield* fs.chmod(binary, 0o700);
    const env = { PATH: root + ":/usr/bin:/bin" };
    const archive = (key: string) => archiveCageSession("cage", env, key);
    const list = (...ids: string[]) =>
      fs.writeFileString(
        path.join(root, "list"),
        JSON.stringify({
          config_path: path.join(root, "config.json"),
          status: "completed",
          data: { body: { sessions: ids.map((id) => ({ id })) } },
        }),
      );
    yield* list(id);
    assert.isFalse(yield* archive(id));
    const other = "39e71040-36c9-4297-b5d9-71cb02210ce1";
    yield* list(id, other);
    assert.isTrue(yield* Effect.isFailure(archive(native)));
    yield* fs.writeFileString(
      path.join(sessions, other + ".json"),
      JSON.stringify({ id: other, cli_id: native }),
    );
    assert.isFalse(yield* archive(native));
    yield* list(id);
    assert.isTrue(yield* archive(native));
    yield* fs.writeFileString(path.join(root, "reject"), "");
    assert.isTrue(yield* Effect.isFailure(archive(native)));
    // Even skipped fields are subject to the transcript reader's depth limit.
    yield* fs.writeFileString(
      path.join(sessions, id + ".json"),
      JSON.stringify({
        id,
        cli_id: native,
        turns: Array.from({ length: 129 }).reduce<unknown>((value) => [value], null),
      }),
    );
    assert.isFalse(yield* archive(native).pipe(Effect.orElseSucceed(() => false)));
    const calls = (yield* fs.readFileString(path.join(root, "calls"))).trim().split("\n");
    const get = "GET /api/cli/sessions";
    const post = "POST /api/cli/sessions/" + id + "/archive";
    assert.deepEqual(calls, [get, get, get, get, post, get, post, get]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
