import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

// A fresh Node process sees every resolution, unlike the test runner's shared module graph.
const probe = `
import { registerHooks } from "node:module";
const watched = ["@anthropic-ai/claude-agent-sdk", "effect-codex-app-server/client", "effect-codex-app-server/schema"];
const loaded = new Set();
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (watched.includes(specifier)) loaded.add(specifier);
    return nextResolve(specifier, context);
  },
});
const load = (path) => import(new URL(path, process.argv[1]).href);
await load("../orchestration-v2/Adapters/ClaudeAdapterV2.ts");
await load("../orchestration-v2/Adapters/CodexAdapterV2.ts");
await load("./ClaudeProvider.ts");
await load("./ClaudeCodeModelRoutes.ts");
await load("./CodexProvider.ts");
const beforeProtocol = [...loaded];
await load("./CodexProtocol.ts");
console.log(JSON.stringify({ beforeProtocol, afterProtocol: [...loaded] }));
`;

it.live("provider modules leave the Claude SDK and Codex protocol until a provider runs", () =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const output = yield* spawner.string(
      ChildProcess.make(process.execPath, [
        "--input-type=module",
        "-e",
        probe,
        new URL("./", import.meta.url).href,
      ]),
    );
    const { beforeProtocol, afterProtocol } = JSON.parse(output.trim().split("\n").at(-1)!);
    assert.deepEqual(beforeProtocol, []);
    assert.includeMembers(afterProtocol, [
      "effect-codex-app-server/client",
      "effect-codex-app-server/schema",
    ]);
  }).pipe(Effect.provide(NodeServices.layer)),
);
