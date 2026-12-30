import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TandemSessionLogEntry } from "@t3tools/contracts/tandemSession";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as TandemSessionLog from "./TandemSessionLog.ts";

it.effect("writes how each bubble left the board, and no words of the model", () =>
  Effect.gen(function* () {
    const { append } = yield* TandemSessionLog.TandemSessionLog;
    const left = (outcome: TandemSessionLogEntry["outcome"]) =>
      append({
        at: "2026-12-30T10:00:00.000Z",
        bubbleId: "b1",
        threadId: ThreadId.make("thread:b1"),
        goal: "Tell Sam I'm late",
        outcome,
      });
    yield* left({ kind: "popped", why: "They said: forget about Sam" });
    yield* left({ kind: "merged", into: "b2" });
    yield* left({ kind: "promoted" });
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const text = yield* fs.readFileString(path.join(stateDir, "tandem-session-log.jsonl"));
    assert.notInclude(text, "Sam");
    const lines = text.trim().split("\n");
    assert.deepStrictEqual(
      lines.map((line) => JSON.parse(line)),
      [{ kind: "popped" }, { kind: "merged", into: "b2" }, { kind: "promoted" }].map((outcome) => ({
        at: "2026-12-30T10:00:00.000Z",
        bubbleId: "b1",
        threadId: "thread:b1",
        outcome,
      })),
    );
  }).pipe(
    Effect.provide(
      TandemSessionLog.layer.pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "tandem-log-" })),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
