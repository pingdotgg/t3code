import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SecureRandom from "effect/crypto/SecureRandom";

import {
  CLAUDE_REAL_PROCESS_PROBE_ENV,
  claudeRealProcessProbeEnabled,
  makeClaudeRealProcessHarness,
} from "../orchestration-v2/Adapters/realProcess/claudeRealProcessHarness.ts";
import { serveFakeMessagesApi } from "../orchestration-v2/Adapters/realProcess/fakeMessagesApi.ts";

it.live.runIf(claudeRealProcessProbeEnabled(process.env))(
  `SessionStart compact context reaches the first model request after /compact (${CLAUDE_REAL_PROCESS_PROBE_ENV}=1)`,
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const nonce = yield* random.uuidV4();
      const promptOne = `PROBE-TURN-ONE-${nonce}`;
      const promptTwo = `PROBE-TURN-TWO-${nonce}`;
      const promptThree = `PROBE-TURN-THREE-${nonce}`;
      const summary = `PROBE-SUMMARY-${nonce}`;
      const facts = `PROBE-FACTS-${nonce}`;
      const markerName = ".rucode-session-start-compact-probe";
      const hookOutput = JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: `<external_rucode_thread_facts>${facts}</external_rucode_thread_facts>`,
        },
      });
      const command = `printf '%s\\n' ran >> '${markerName}' && printf '%s\\n' '${hookOutput}'`;

      const fakeApi = yield* serveFakeMessagesApi();
      const harness = yield* makeClaudeRealProcessHarness({
        fakeApi,
        userSettings: {
          hooks: {
            SessionStart: [{ matcher: "compact", hooks: [{ type: "command", command }] }],
          },
        },
      });

      // A 401 can fail a turn before it ends, so retain that failure until the fake's results are reported.
      const compaction = yield* Effect.gen(function* () {
        yield* harness.startTurn({ text: promptOne });
        yield* harness.startTurn({ text: promptTwo });
        yield* fakeApi.setReplyText(summary);
        yield* harness.compact;
      }).pipe(Effect.exit);
      yield* fakeApi.setReplyText("Probe reply.");

      const seq = yield* fakeApi.lastSeq;
      const turn = Exit.isSuccess(compaction)
        ? yield* harness.startTurn({ text: promptThree }).pipe(Effect.exit)
        : compaction;

      const modelRequests = yield* fakeApi.modelRequestsAfter(0);
      const [firstAfterCompaction] = yield* fakeApi.modelRequestsAfter(seq);
      const requests = yield* fakeApi.requests;
      const marker = yield* fileSystem.readFileString(path.join(harness.cwd, markerName)).pipe(
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(""),
        ),
      );

      const report = {
        cliVersion: harness.cliVersion,
        binaryPath: harness.binaryPath,
        hookRan: marker.trim().length > 0,
        factsBeforeCompaction: modelRequests.some(
          (request) => request.seq <= seq && request.body.includes(facts),
        ),
        factsAfterCompaction: firstAfterCompaction?.body.includes(facts) ?? false,
        compactionObserved:
          firstAfterCompaction !== undefined &&
          firstAfterCompaction.body.includes(summary) &&
          !firstAfterCompaction.body.includes(promptOne),
        rejectedCredentials: requests.filter((request) => request.status === 401).length,
      };
      yield* Console.log(`claude-sessionstart-compact-probe: ${JSON.stringify(report)}`);

      assert.strictEqual(report.rejectedCredentials, 0, "a request carried a foreign credential");
      if (Exit.isFailure(turn)) return yield* Effect.failCause(turn.cause);
      assert.isTrue(
        report.compactionObserved,
        "the first request after /compact lacked compacted history",
      );
      assert.isTrue(report.hookRan, "the SessionStart compact hook never wrote its marker");
      assert.isFalse(
        report.factsBeforeCompaction,
        "hook context appeared before the compaction cutoff",
      );
      assert.isTrue(
        report.factsAfterCompaction,
        "the first request after /compact lacked hook context",
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  300_000,
);
