import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import { profileAntigravityRuntimeState } from "../../fork/antigravityCliRuntime/antigravityCliRuntime.ts";
import {
  readAntigravityPromptHistoryEpoch,
  watchAntigravityPromptOutcome,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

// Error-step payloads trimmed from Antigravity 1.4.5 against a local Gemini endpoint.
const errorPayload = (error: string) =>
  Buffer.concat([
    Buffer.from([0x0a, 0x24]),
    Buffer.from(
      `Agent execution terminated due to error.\u0012agent executor error: ${error}: ${error}\n(1) attached stack trace\n  -- stack trace:`,
    ),
  ]);
// An unparsable reset timestamp must not hide the reset delay, nor a retry delay outrank it.
const QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s] map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:soon] reason:QUOTA_EXHAUSTED]]",
);
const RATE_LIMIT_ERROR = errorPayload(
  "Error 429, Message: Resource has been exhausted (e.g. check quota)., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com reason:RATE_LIMIT_EXCEEDED] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:42s]]",
);
const RETIRED_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota exhausted for test model., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:googleapis.com metadata:map[quotaResetDelay:3600s quotaResetTimeStamp:2026-11-09T01:05:00Z] reason:QUOTA_EXHAUSTED]]",
);
const INVALID_ARGUMENT_ERROR = errorPayload(
  "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
);
// The harness renders a gateway failure with its HTTP status line in place of a gRPC status.
const BAD_GATEWAY_ERROR = Buffer.concat([
  errorPayload(
    "Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
  ),
  Buffer.from("\nThe model is currently unreachable."),
]);
const VERIFICATION_URL =
  "https://accounts.google.com/v3/signin/continue?plt=fixture&flowName=GlifWebSignIn";
const CLASSIC_VERIFICATION_URL =
  "https://accounts.google.com/signin/continue?sarp=1&scc=1&plt=fixture&flowName=GlifWebSignIn";
const verificationError = (url: string | undefined, compact = false) => {
  const response = {
    error: {
      code: 403,
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", links: [] },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: url },
          reason: "VALIDATION_REQUIRED",
        },
      ],
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `Verification Required\u0012PERMISSION_DENIED (code 403): Verify your account to continue.\u001aHTTP 403 Forbidden\n\n${body}\n`,
  );
};
// Vertex Claude rejects a resumed history whose saved thinking block lost its signature.
const MISSING_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"},"request_id":"req_vrtx_test"}, Status: INVALID_ARGUMENT, Details: []',
);
const INVALID_SIGNATURE_ERROR = errorPayload(
  'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.3.content.0: Invalid `signature` in `thinking` block"}}, Status: INVALID_ARGUMENT, Details: []',
);
const NOT_FOUND_ERROR = errorPayload(
  "Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
);
// Antigravity 1.5 with a Google account writes "STATUS (code NNN): message", then the HTTP body.
const STATUS_NOT_FOUND_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x37]),
  Buffer.from(
    'NOT_FOUND (code 404): Requested entity was not found.\u001a\u0080\u0001HTTP 404 Not Found\n\n{"error":{"code":404,"message":"Requested entity was not found.","status":"NOT_FOUND"}}',
  ),
]);
// Antigravity 1.5 states the quota reset only as a Go duration in its message.
const STATUS_QUOTA_ERROR = Buffer.concat([
  Buffer.from([0x12, 0x6e]),
  Buffer.from(
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
  ),
]);
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A>(outcome: A | "completed") =>
  outcome === "completed" ? assert.fail("expected no completed outcome") : outcome;

describe("watchAntigravityPromptOutcome", () => {
  it.effect("fails only turns whose own steps end in an upstream error", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      let nextIndex = 0;
      const appendSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(
            profileAntigravityRuntimeState(profileDirectory),
            sessionId,
          );
          appendSteps(steps);
          return failureOf(yield* check(result, options));
        });
      const input = Buffer.from("Run the fixture.");
      const reply = Buffer.from("FIXTURE_OK");

      // The first prompt creates the session log.
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T01:00:00.000Z",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z" },
      );
      // The earlier error step is outside this turn.
      assert.isUndefined(
        yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, QUOTED_NOTICE],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 42, outputTokens: 3, totalTokens: 54 },
          },
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, RATE_LIMIT_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "Resource has been exhausted (e.g. check quota).",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "1970-01-01T00:00:42.000Z",
        }),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Request contains an invalid argument.",
          code: "INVALID_ARGUMENT",
          retryable: false,
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        ]))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
          retryable: true,
        },
      );
      // A prompt the watchdog retired keeps an absolute reset time but drops a relative one.
      assert.deepEqual(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RATE_LIMIT_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        undefined,
      );
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, RETIRED_QUOTA_ERROR],
          ],
          undefined,
          { retired: true },
        ))?.failure.resetAt,
        "2026-11-09T01:05:00.000Z",
      );
      // A 404 after the turn already reached the model is a transient edge error, not a bad model.
      for (const error of [NOT_FOUND_ERROR, STATUS_NOT_FOUND_ERROR]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
          {
            ...reusable({
              class: "provider_error",
              message: "Requested entity was not found.",
              code: "NOT_FOUND",
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // A 404 before the model answered is an unknown or unentitled model.
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_NOT_FOUND_ERROR],
        ]))?.failure.retryable,
        false,
      );
      // A prompt-steer reads its own final step, but the model answering earlier in the turn counts.
      const steered = (
        beforeSteer: ReadonlyArray<readonly [number, Uint8Array]>,
        afterSteer: ReadonlyArray<readonly [number, Uint8Array]>,
      ) =>
        Effect.gen(function* () {
          const turnStart = yield* watchAntigravityPromptOutcome(
            profileAntigravityRuntimeState(profileDirectory),
            sessionId,
          );
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileAntigravityRuntimeState(profileDirectory),
            sessionId,
            turnStart,
          );
          appendSteps(afterSteer);
          return failureOf(yield* check({ stopReason: "end_turn" }));
        });
      assert.deepEqual(
        yield* steered(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
          ],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ),
        {
          ...reusable({
            class: "provider_error",
            message: "Requested entity was not found.",
            code: "NOT_FOUND",
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      assert.equal(
        (yield* steered(
          [[USER_INPUT, input]],
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, NOT_FOUND_ERROR],
          ],
        ))?.failure.retryable,
        false,
      );
      const errorBeforeSteer = [
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ] as const;
      assert.isUndefined(
        yield* steered(errorBeforeSteer, [
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      assert.isUndefined(yield* steered(errorBeforeSteer, []));
      // Google account verification errors surface the verified continuation link on both
      // pretty-printed and compact HTTP bodies, while rejecting untrusted or malformed URLs.
      for (const [url, compact, accepted] of [
        [VERIFICATION_URL, false, true],
        [CLASSIC_VERIFICATION_URL, true, true],
        [undefined, false, false],
        [
          "https://accounts.google.com.example.invalid/v3/signin/continue?plt=fixture",
          false,
          false,
        ],
        ["https://accounts.google.com/v3/signin/continue?plt=fixture\u0007", false, false],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, verificationError(url, compact)],
          ]),
          reusable({
            class: "permission_error",
            message: "Verify your Google account, then retry this turn.",
            code: "VALIDATION_REQUIRED",
            retryable: false,
            ...(accepted && url !== undefined ? { verificationUrl: url } : {}),
          }),
        );
      }
      assert.isUndefined(yield* turn([[PLANNER_RESPONSE, verificationError(VERIFICATION_URL)]]));
      // A saved thinking block without a valid signature fails every later prompt.
      for (const error of [MISSING_SIGNATURE_ERROR, INVALID_SIGNATURE_ERROR]) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, "INVALID_THINKING_SIGNATURE");
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // A completed tool keeps its usage, and the turn still fails.
      assert.equal(
        (yield* turn(
          [
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          {
            stopReason: "end_turn",
            usage: { inputTokens: 40, outputTokens: 5, totalTokens: 45 },
          },
        ))?.failure.class,
        "usage_limit",
      );
      assert.isUndefined(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
        ]),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      assert.deepEqual(
        yield* turn([], { stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads only this session's own unlinked log, and keeps a typed refusal", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const peer = "0d9c2b4e-1111-4222-8333-944455556666";
      const append = (sessionId: string, type: number, payload: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, step_payload) VALUES (?, ?)")
            .run(type, payload);
        } finally {
          database.close();
        }
      };

      // own.db links to a peer session; the peer's new error step is not this turn's.
      append(peer, USER_INPUT, Buffer.from("peer"));
      yield* fs.symlink(
        path.join(conversations, `${peer}.db`),
        path.join(conversations, `${own}.db`),
      );
      const linked = yield* watchAntigravityPromptOutcome(
        profileAntigravityRuntimeState(profileDirectory),
        own,
      );
      append(peer, ERROR_MESSAGE, QUOTA_ERROR);
      assert.isUndefined(yield* linked({ stopReason: "end_turn" }));
      assert.equal(
        failureOf(yield* linked({ stopReason: "refusal" }))?.failure.class,
        "usage_limit",
      );

      // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn.
      yield* fs.remove(path.join(conversations, `${own}.db`));
      yield* fs.writeFileString(path.join(conversations, `${own}.db`), "not a database");
      const corrupt = yield* watchAntigravityPromptOutcome(
        profileAntigravityRuntimeState(profileDirectory),
        own,
      );
      assert.isUndefined(yield* corrupt({ stopReason: "end_turn" }));
      assert.deepEqual(
        yield* corrupt({ stopReason: "refusal" }),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

const CHECKPOINT = 23;
const DONE = 3;
const RUNNING = 2;
const CLEARED = 5;

describe("readAntigravityPromptHistoryEpoch", () => {
  it.effect(
    "maps missing paths, empty logs, cli runtimeState, symlinks, schema errors, and NULL payloads",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const missingRoot = path.join(tmp, "does-not-exist");
        const sessionId = "session-1";

        // Missing root, appFolder, conversations, and db file all map to missing.
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            profileAntigravityRuntimeState(missingRoot),
            sessionId,
          ),
          { kind: "missing" },
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(profileAntigravityRuntimeState(tmp), sessionId),
          { kind: "missing" },
        );
        const cliState = { root: tmp, appFolder: "antigravity-cli" } as const;
        const cliConversations = path.join(tmp, "antigravity-cli", "conversations");
        yield* fs.makeDirectory(cliConversations, { recursive: true });
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, sessionId), {
          kind: "missing",
        });

        // Invalid session id is unreadable.
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "../escape"), {
          kind: "unreadable",
        });

        // Empty steps table returns empty.
        const dbPath = path.join(cliConversations, `${sessionId}.db`);
        const createDb = (sql: string) => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          try {
            db.exec("PRAGMA journal_mode = WAL");
            db.exec(sql);
          } finally {
            db.close();
          }
        };
        createDb(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, sessionId), {
          kind: "empty",
        });

        // Symlinked db returns unreadable.
        const peerPath = path.join(cliConversations, "peer.db");
        yield* fs.symlink(dbPath, peerPath);
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "peer"), {
          kind: "unreadable",
        });

        // Missing status, step_payload, or steps table returns unreadable even without a verify mode.
        const badSchemaPath = path.join(cliConversations, "bad-schema.db");
        const badDb = new NodeSqlite.DatabaseSync(badSchemaPath);
        try {
          badDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
        } finally {
          badDb.close();
        }
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "bad-schema"), {
          kind: "unreadable",
        });

        const missingPayloadPath = path.join(cliConversations, "missing-payload.db");
        const missingPayloadDb = new NodeSqlite.DatabaseSync(missingPayloadPath);
        try {
          missingPayloadDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)",
          );
        } finally {
          missingPayloadDb.close();
        }
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "missing-payload"), {
          kind: "unreadable",
        });

        // NULL step_payload is skipped without mode, and fails closed as unreadable in verify modes.
        const nullDb = new NodeSqlite.DatabaseSync(dbPath);
        try {
          nullDb
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(0, USER_INPUT, DONE, null);
          nullDb
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(1, PLANNER_RESPONSE, DONE, Buffer.from("reply"));
        } finally {
          nullDb.close();
        }
        const noMode = yield* readAntigravityPromptHistoryEpoch(cliState, sessionId);
        assert.equal(noMode.kind, "present");
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(cliState, sessionId, {
            kind: "verifyCursor",
            stepCursor: 0,
            historyDigest: "anything",
          }),
          { kind: "unreadable" },
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(cliState, sessionId, {
            kind: "verifyPrompt",
            beforeTipIdx: -1,
            requiredTexts: ["hello"],
          }),
          { kind: "unreadable" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "verifies 0-indexed prompts, KMP matching, leading wake replies, compactions (23 or status 5, never type 5), and prefix digests",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const state = profileAntigravityRuntimeState(profileDirectory);
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const sessionId = "session-kmp";
        const dbPath = path.join(conversations, `${sessionId}.db`);

        const withDb = <A>(fn: (db: NodeSqlite.DatabaseSync) => A): A => {
          const db = new NodeSqlite.DatabaseSync(dbPath);
          try {
            db.exec("PRAGMA journal_mode = WAL");
            db.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
            );
            return fn(db);
          } finally {
            db.close();
          }
        };
        const insertStep = (idx: number, type: number, status: number, payload: Buffer | string) =>
          withDb((db) => {
            db.prepare(
              "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
            ).run(idx, type, status, typeof payload === "string" ? Buffer.from(payload) : payload);
          });

        // 0-indexed Turn 1 with protobuf-wrapped KMP pattern and a non-compaction step_type = 5.
        const turn1Payload = Buffer.concat([
          Buffer.from([0x0a, 0xff]),
          Buffer.from("block-a: aaaaaaab"),
          Buffer.from([0x12, 0x04]),
          Buffer.from("block-b: instructions"),
        ]);
        insertStep(0, USER_INPUT, DONE, turn1Payload);
        insertStep(1, 5, DONE, "step_type 5 is not a compaction");
        insertStep(2, PLANNER_RESPONSE, DONE, "answer 1");

        const snap1 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: -1,
          requiredTexts: ["aaaaaab", "block-b: instructions"],
        });
        assert.equal(snap1.kind, "present");
        if (snap1.kind !== "present") return;
        assert.equal(snap1.compacted, false);
        assert.equal(snap1.tipIdx, 2);
        assert.isDefined(snap1.verifiedPrompt);
        assert.equal(snap1.verifiedPrompt?.stepCursor, 0);

        // Missing required text fails verifyPrompt.
        const badText = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: -1,
          requiredTexts: ["aaaaaab", "missing-block"],
        });
        assert.equal(badText.kind, "present");
        if (badText.kind === "present") assert.isUndefined(badText.verifiedPrompt);

        // verifyCursor passes even after an extra clean continuation PLANNER_RESPONSE (15 DONE).
        insertStep(3, PLANNER_RESPONSE, DONE, "clean continuation wake");
        const cursorOk = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: snap1.verifiedPrompt!.stepCursor,
          historyDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(cursorOk.kind, "present");
        if (cursorOk.kind !== "present") return;
        assert.equal(cursorOk.epoch, snap1.epoch);
        assert.equal(cursorOk.cursorStillValid, true);

        // Turn 2 with a leading wake 15 (DONE) between beforeTipIdx (3) and ui (5), followed by 15 (DONE).
        insertStep(4, PLANNER_RESPONSE, DONE, "leading wake before dispatch");
        insertStep(5, USER_INPUT, DONE, "turn 2 text");
        insertStep(6, PLANNER_RESPONSE, DONE, "answer 2");
        const snap2 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 3,
          requiredTexts: ["turn 2 text"],
          expectedPrefixDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(snap2.kind, "present");
        if (snap2.kind !== "present") return;
        assert.equal(snap2.epoch, snap1.epoch);
        assert.isDefined(snap2.verifiedPrompt);
        assert.equal(snap2.verifiedPrompt?.stepCursor, 5);
        assert.equal(snap2.verifiedPrompt?.prefixMatches, true);

        // Mutating an earlier USER_INPUT flips prefixMatches to false and invalidates verifyCursor.
        withDb((db) => {
          db.prepare("UPDATE steps SET step_payload = ? WHERE idx = 0").run(
            Buffer.from("rewound turn 1"),
          );
        });
        const snap2Mutated = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 3,
          requiredTexts: ["turn 2 text"],
          expectedPrefixDigest: snap1.verifiedPrompt!.historyDigest,
        });
        assert.equal(snap2Mutated.kind, "present");
        if (snap2Mutated.kind === "present") {
          assert.equal(snap2Mutated.verifiedPrompt?.prefixMatches, false);
        }
        const cursorAfterMutate = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: snap2.verifiedPrompt!.stepCursor,
          historyDigest: snap2.verifiedPrompt!.historyDigest,
        });
        assert.equal(cursorAfterMutate.kind, "present");
        if (cursorAfterMutate.kind === "present") {
          assert.equal(cursorAfterMutate.cursorStillValid, false);
        }

        // Compaction via step_type = 23 (CHECKPOINT) changes epoch and marks compacted.
        insertStep(7, CHECKPOINT, DONE, "checkpoint");
        const afterCheckpoint = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterCheckpoint.kind, "present");
        if (afterCheckpoint.kind !== "present") return;
        assert.equal(afterCheckpoint.compacted, true);
        assert.notEqual(afterCheckpoint.epoch, snap1.epoch);

        // Compaction via status = 5 (CLEARED) changes epoch again.
        insertStep(8, TOOL, CLEARED, "cleared");
        const afterCleared = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterCleared.kind, "present");
        if (afterCleared.kind !== "present") return;
        assert.notEqual(afterCleared.epoch, afterCheckpoint.epoch);

        // Non-DONE 15 or ERROR_MESSAGE 17 invalidates verifyCursor and verifyPrompt.
        insertStep(9, USER_INPUT, DONE, "turn 3");
        insertStep(10, PLANNER_RESPONSE, RUNNING, "incomplete reply");
        const incompletePrompt = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 8,
          requiredTexts: ["turn 3"],
        });
        assert.equal(incompletePrompt.kind, "present");
        if (incompletePrompt.kind === "present")
          assert.isUndefined(incompletePrompt.verifiedPrompt);

        withDb((db) => {
          db.prepare("UPDATE steps SET status = ? WHERE idx = 10").run(DONE);
        });
        const cleanTurn3 = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyPrompt",
          beforeTipIdx: 8,
          requiredTexts: ["turn 3"],
        });
        assert.equal(cleanTurn3.kind, "present");
        if (cleanTurn3.kind !== "present" || cleanTurn3.verifiedPrompt === undefined) {
          assert.fail("expected cleanTurn3 verifiedPrompt");
          return;
        }
        insertStep(11, ERROR_MESSAGE, DONE, "upstream error");
        const cursorWithError = yield* readAntigravityPromptHistoryEpoch(state, sessionId, {
          kind: "verifyCursor",
          stepCursor: cleanTurn3.verifiedPrompt.stepCursor,
          historyDigest: cleanTurn3.verifiedPrompt.historyDigest,
        });
        assert.equal(cursorWithError.kind, "present");
        if (cursorWithError.kind === "present")
          assert.equal(cursorWithError.cursorStillValid, false);

        // Replacing the file with a new inode changes epoch even with identical rows.
        const epochBeforeReplace = afterCleared.epoch;
        const tmpCopy = path.join(conversations, "copy.db");
        yield* fs.copyFile(dbPath, tmpCopy);
        yield* fs.remove(dbPath);
        yield* fs.rename(tmpCopy, dbPath);
        const afterReplace = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(afterReplace.kind, "present");
        if (afterReplace.kind === "present") {
          assert.notEqual(afterReplace.epoch, epochBeforeReplace);
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores TestClock jumps and lazily respawns after real wall-clock timeout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const state = profileAntigravityRuntimeState(profileDirectory);
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const sessionId = "session-timeout";
      const dbPath = path.join(conversations, `${sessionId}.db`);

      // Non-WAL rollback journal allows BEGIN EXCLUSIVE to block a reader for PRAGMA busy_timeout (100ms).
      const locker = new NodeSqlite.DatabaseSync(dbPath);
      try {
        locker.exec(
          "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
        );
        locker
          .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
          .run(0, USER_INPUT, DONE, Buffer.from("hello"));
        locker
          .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
          .run(1, PLANNER_RESPONSE, DONE, Buffer.from("world"));

        // Advancing TestClock must not trigger the real wall-clock timeout.
        yield* TestClock.adjust("10 seconds");
        const healthy = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
        assert.equal(healthy.kind, "present");

        // Hold an exclusive lock so the worker blocks past a 15ms wall-clock timeout.
        locker.exec("BEGIN EXCLUSIVE");
        const timedOut = yield* readAntigravityPromptHistoryEpoch(state, sessionId, undefined, {
          timeoutMs: 15,
        });
        assert.deepEqual(timedOut, { kind: "unreadable" });
        locker.exec("COMMIT");
      } finally {
        locker.close();
      }

      // After timeout termination, the next read lazily respawns the worker and succeeds.
      const recovered = yield* readAntigravityPromptHistoryEpoch(state, sessionId);
      assert.equal(recovered.kind, "present");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "allows user symlinks at or above CLI conversations while keeping managed and below-container links rejected",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmp = yield* fs.makeTempDirectoryScoped();
        const realConversations = path.join(tmp, "external-conversations");
        yield* fs.makeDirectory(realConversations, { recursive: true });
        const sessionId = "session-symlink-cli";
        const dbPath = path.join(realConversations, `${sessionId}.db`);
        const db = new NodeSqlite.DatabaseSync(dbPath);
        try {
          db.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(0, USER_INPUT, DONE, Buffer.from("hello"));
          db.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          ).run(1, PLANNER_RESPONSE, DONE, Buffer.from("reply"));
        } finally {
          db.close();
        }

        // CLI: symlinked conversations directory is allowed.
        const cliRoot = path.join(tmp, "cli-root");
        yield* fs.makeDirectory(path.join(cliRoot, "antigravity-cli"), { recursive: true });
        yield* fs.symlink(
          realConversations,
          path.join(cliRoot, "antigravity-cli", "conversations"),
        );
        const cliState = { root: cliRoot, appFolder: "antigravity-cli" as const };
        const cliSnapshot = yield* readAntigravityPromptHistoryEpoch(cliState, sessionId);
        assert.equal(cliSnapshot.kind, "present");

        // CLI: watchAntigravityPromptOutcome also follows the symlinked conversations container.
        const check = yield* watchAntigravityPromptOutcome(cliState, sessionId);
        const writer = new NodeSqlite.DatabaseSync(dbPath);
        try {
          writer
            .prepare("INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)")
            .run(
              2,
              ERROR_MESSAGE,
              DONE,
              Buffer.from("Error 429, Message: Rate limited, Status: RESOURCE_EXHAUSTED"),
            );
        } finally {
          writer.close();
        }
        const outcome = yield* check({ stopReason: "end_turn" });
        assert.isDefined(outcome);
        assert.notEqual(outcome, "completed");
        if (outcome !== undefined && outcome !== "completed") {
          assert.equal(outcome.failure.class, "usage_limit");
        }

        // CLI: symlink below conversations/ is still rejected.
        yield* fs.symlink(dbPath, path.join(realConversations, "linked-session.db"));
        assert.deepEqual(yield* readAntigravityPromptHistoryEpoch(cliState, "linked-session"), {
          kind: "unreadable",
        });

        // CLI: non-directory conversations maps to unreadable; missing target maps to missing.
        const cliFileRoot = path.join(tmp, "cli-file-root");
        yield* fs.makeDirectory(path.join(cliFileRoot, "antigravity-cli"), { recursive: true });
        yield* fs.writeFileString(
          path.join(cliFileRoot, "antigravity-cli", "conversations"),
          "not-a-dir",
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            { root: cliFileRoot, appFolder: "antigravity-cli" },
            sessionId,
          ),
          { kind: "unreadable" },
        );

        const cliBrokenRoot = path.join(tmp, "cli-broken-root");
        yield* fs.makeDirectory(path.join(cliBrokenRoot, "antigravity-cli"), { recursive: true });
        yield* fs.symlink(
          path.join(tmp, "does-not-exist"),
          path.join(cliBrokenRoot, "antigravity-cli", "conversations"),
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            { root: cliBrokenRoot, appFolder: "antigravity-cli" },
            sessionId,
          ),
          { kind: "missing" },
        );

        // Managed: symlinked conversations directory stays rejected.
        const managedRoot = path.join(tmp, "managed-root");
        yield* fs.makeDirectory(path.join(managedRoot, "antigravity-acp"), { recursive: true });
        yield* fs.symlink(
          realConversations,
          path.join(managedRoot, "antigravity-acp", "conversations"),
        );
        assert.deepEqual(
          yield* readAntigravityPromptHistoryEpoch(
            profileAntigravityRuntimeState(managedRoot),
            sessionId,
          ),
          { kind: "unreadable" },
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
