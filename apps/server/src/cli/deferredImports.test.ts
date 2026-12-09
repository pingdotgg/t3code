// oxlint-disable effecttsgo/node-builtin-import -- CLI integration uses temporary Node paths.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t2code/shared/Net";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const PROBE_SCRIPT = `
import * as NodeModule from "node:module";
import * as NodeUrl from "node:url";

const binCliUrl = NodeUrl.pathToFileURL("src/binCli.ts").href;
const authUrl = NodeUrl.pathToFileURL("src/auth/EnvironmentAuth.ts").href;
const deferred = new Set([
  authUrl,
  NodeUrl.pathToFileURL("src/server.ts").href,
  NodeUrl.pathToFileURL("src/persistence/DatabaseMaintenance.ts").href,
  NodeUrl.pathToFileURL("src/orchestration-v2/runtimeLayer.ts").href,
  NodeUrl.pathToFileURL("src/project/ProjectService.ts").href,
  NodeUrl.pathToFileURL("src/workspace/WorkspaceFolders.ts").href,
  NodeUrl.pathToFileURL("src/claudeHistoryWorker.ts").href,
]);

let binCliLoaded = false;
const deferredLoaded = [];

NodeModule.registerHooks({
  load(url, context, nextLoad) {
    if (url === binCliUrl) binCliLoaded = true;
    if (deferred.has(url)) deferredLoaded.push(url);
    return nextLoad(url, context);
  },
});
vi.mock("../claudeHistoryWorker.ts", async () => {
  hooks.importsAttempted.push("claudeHistoryWorker");
  hooks.historyImportStarted.resolve();
  await hooks.releaseHistoryImport.promise;
  return { runClaudeHistoryWorker: hooks.runClaudeHistoryWorker };
});

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NetService.layer, FetchHttpClient.layer);
const runCli = (args: ReadonlyArray<string>) =>
  Command.runWith(cli, { version: "0.0.0" })(args).pipe(Effect.provide(layerCliRuntime));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("CLI deferred imports", (it) => {
  it.effect("runs commands that do not need them without loading them", () =>
    Effect.gen(function* () {
      hooks.importsAttempted.length = 0;
      for (const args of [["--version"], ["--help"], ["project", "--help"], ["thread", "--help"]]) {
        yield* runCli(args);
      }
      assert.deepEqual(hooks.importsAttempted, []);
    }),
  );

  it.effect("fails a server start on a broken import before resolving config", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t2-deferred-server-" });
      const baseDir = NodePath.join(root, "state");

      for (const command of ["serve", "start"]) {
        const exit = yield* runCli([command, "--base-dir", baseDir]).pipe(Effect.exit);
        assert.isTrue(Exit.hasDies(exit));
      }

const [NodeCrypto, NodeServices, NetService, Effect, Layer, FetchHttpClient, { runCliWith }] =
  await Promise.all([
    import("@effect/platform-node/NodeCrypto"),
    import("@effect/platform-node/NodeServices"),
    import("@t2code/shared/Net"),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/http/FetchHttpClient"),
    import("./src/binCli.ts"),
  ]);

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);
for (const args of [
  ["--version"],
  ["--help"],
  ["thread", "--help"],
  ["thread", "start", "--help"],
  ["workflow", "--help"],
  // Last, because project commands load auth up front.
  ["project", "--help"],
]) {
  if (args[0] === "project") deferred.delete(authUrl);
  await Effect.runPromise(runCliWith(args, { version: "0.0.0" }).pipe(Effect.provide(layer)));
}

process.stdout.write("\\nRESULT:" + JSON.stringify({ binCliLoaded, deferredLoaded }) + "\\n");
`;

it.live("CLI deferred imports: runs commands that do not need them without loading them", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const execPath = yield* HostProcess.ExecutablePath;
    const serverDir = path.resolve(import.meta.dirname, "../..");

    const stdout = yield* spawner.string(
      ChildProcess.make(execPath, ["--input-type=module", "-e", PROBE_SCRIPT], {
        cwd: serverDir,
      }),
    );
    const resultLine = stdout.split(/\r?\n/).findLast((line) => line.startsWith("RESULT:"));
    assert.isDefined(resultLine, `Expected probe result in stdout:\n${stdout}`);
    const result = JSON.parse(resultLine.slice("RESULT:".length)) as {
      readonly binCliLoaded: boolean;
      readonly deferredLoaded: ReadonlyArray<string>;
    };

    assert.isTrue(result.binCliLoaded);
    assert.deepStrictEqual(result.deferredLoaded, []);
  }).pipe(Effect.provide(NodeServices.layer)),
);
