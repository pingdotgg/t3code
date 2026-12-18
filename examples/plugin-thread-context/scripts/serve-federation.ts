#!/usr/bin/env node

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { acquireThreadContextArtifacts } from "./artifacts.ts";

const serve = Effect.fn("ThreadContextArtifacts.serve")(function* ({
  port,
}: {
  readonly port: number;
}) {
  const artifact = yield* acquireThreadContextArtifacts(port);
  yield* Console.log(`Thread context Node artifact: ${artifact.entry}`);
  return yield* Effect.never;
}, Effect.scoped);

const command = Command.make(
  "serve-thread-context-federation",
  {
    port: Argument.Int("port").pipe(
      Argument.withSchema(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
      ),
      Argument.withDefault(3103),
    ),
  },
  serve,
).pipe(Command.withDescription("Serve the built thread context Node artifact on loopback."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
