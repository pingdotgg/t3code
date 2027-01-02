#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-json-in-effect -- writes one result file.
/**
 * Fills one disposable host with made-up history. `hosts.ts` copies this file into the host's own
 * checkout and runs it there, so the history is written by the
 * server version that will serve it. Arguments: <base dir> <threads> <turns in the long thread>.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";

import { startEnvironment } from "../mobile-behavior/environment.ts";

const [baseDir, threads, turns] = NodeProcess.argv.slice(2);

const seed = Effect.gen(function* () {
  const environment = yield* startEnvironment({ baseDir: baseDir!, deviceHost: "127.0.0.1" });
  const long = yield* environment.longThread("Long thread", Number(turns));
  yield* Effect.forEach(
    Array.from({ length: Number(threads) - 1 }, (_, index) => index + 1),
    (index) =>
      environment
        .launch(`Synthetic thread ${index}`, `Summarize part ${index}. [[eval:stream:80:0]]`)
        .pipe(Effect.flatMap(environment.settled)),
    { concurrency: 4, discard: true },
  );
  return { environmentId: environment.environmentId, thread: long };
});

seed.pipe(
  Effect.scoped,
  // The server has stopped here, so its database is complete.
  Effect.tap((result) =>
    Effect.sync(() =>
      NodeFS.writeFileSync(NodePath.join(baseDir!, "seed.json"), JSON.stringify(result)),
    ),
  ),
  Effect.provide([NodeServices.layer, NodeCrypto.layer]),
  NodeRuntime.runMain,
);
