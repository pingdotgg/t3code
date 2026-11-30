import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import { profileAntigravityRuntimeState } from "./antigravityCliRuntime.ts";

const USER_INPUT = 14;
const ERROR_MESSAGE = 17;

// A Go transport timeout, followed directly by the step's next protobuf field.
const transportErrorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x12, error.length]),
    Buffer.from(error),
    Buffer.from("2'00000000-0000-4000-8000-000000000001-28"),
  ]);
const STREAM_IDLE_TIMEOUT_ERROR = transportErrorPayload(
  "API error (attempt 1): request failed: stream idle timeout (10m0s): context deadline exceeded",
);
const DEADLINE_EXCEEDED_ERROR = transportErrorPayload(
  "API error (attempt 1): request failed: context deadline exceeded",
);
const QUOTED_TIMEOUT_ERROR = transportErrorPayload(
  "INVALID_ARGUMENT (code 400): bad payload mentioning stream idle timeout (10m0s)",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;

describe("antigravityTransportTimeoutFailure", () => {
  it.effect("reports a transport timeout as a retryable provider error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const turn = (error: Uint8Array, options?: { readonly retired?: boolean }) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(
            profileAntigravityRuntimeState(profileDirectory),
            sessionId,
          );
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
            );
            const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
            insert.run(nextIndex++, USER_INPUT, Buffer.from("Run the fixture."));
            insert.run(nextIndex++, ERROR_MESSAGE, error);
          } finally {
            database.close();
          }
          const outcome = yield* check({ stopReason: "end_turn" }, options);
          return outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;
        });

      // Whether the turn ended or the watchdog retired it.
      for (const options of [undefined, { retired: true }]) {
        assert.deepEqual(
          yield* turn(STREAM_IDLE_TIMEOUT_ERROR, options),
          reusable({
            class: "provider_error",
            message: "Antigravity timed out after 10m0s waiting for a response from the model.",
            code: "STREAM_IDLE_TIMEOUT",
            retryable: true,
          }),
        );
      }
      assert.deepEqual(
        yield* turn(DEADLINE_EXCEEDED_ERROR),
        reusable({
          class: "provider_error",
          message: "Antigravity timed out waiting for a response from the model.",
          code: "DEADLINE_EXCEEDED",
          retryable: true,
        }),
      );
      // A structured API error keeps its own status even when its message quotes a timeout.
      assert.deepInclude((yield* turn(QUOTED_TIMEOUT_ERROR))?.failure, {
        code: "INVALID_ARGUMENT",
        retryable: false,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
