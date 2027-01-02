import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH } from "@t3tools/contracts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import { listDshSessions } from "./status.ts";

const AGENT = `
import { createInterface } from "node:readline";
const results = {
  initialize: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } },
  "session/list": { sessions: [], nextCursor: process.env.NEXT_CURSOR },
};
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (id !== undefined) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: results[method] }));
}
`;

const long = ` ${"c".repeat(ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH - 2)} `;

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("listDshSessions", (it) => {
  it.effect.each([
    { name: "a short cursor unaltered", cursor: " next ", expected: [" next ", undefined] },
    { name: "a long cursor unaltered", cursor: long, expected: [null, long] },
    {
      name: "an error for a cursor past the limit",
      cursor: `${long}c`,
      expected: "DeepSeek Harness returned a session page cursor that is too long.",
    },
  ])("returns $name", ({ cursor, expected }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-sessions-" });
      const binaryPath = writeFakeCli({
        directory,
        name: "dsh",
        source: AGENT,
        env: { NEXT_CURSOR: cursor },
      });
      const result = yield* listDshSessions({
        settings: { binaryPath, launchArgs: "" },
        environment: yield* HostProcess.Environment,
        cwd: directory,
      }).pipe(
        Effect.map(({ nextCursor, longNextCursor }) => [nextCursor, longNextCursor]),
        Effect.catchTags({
          AcpRegistryOperationError: ({ message }) => Effect.succeed(message),
        }),
      );
      assert.deepEqual(result, expected);
    }).pipe(Effect.scoped),
  );
});
