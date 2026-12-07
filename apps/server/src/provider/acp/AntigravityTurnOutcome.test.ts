import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import { watchAntigravityPromptOutcome } from "./AntigravityTurnOutcome.ts";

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
// Antigravity 1.5 can attach the quota details only as the HTTP JSON body, pretty-printed or compact.
const jsonQuotaError = (metadata: Record<string, string>, compact = false) => {
  const response = {
    error: {
      code: 429,
      details: [
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          domain: "cloudcode-pa.googleapis.com",
          metadata,
          reason: "QUOTA_EXHAUSTED",
        },
        { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "42s" },
      ],
      message: "Quota exhausted for test model.",
      status: "RESOURCE_EXHAUSTED",
    },
  };
  const body = compact ? JSON.stringify(response) : JSON.stringify(response, null, 2);
  return errorPayload(
    `RESOURCE_EXHAUSTED (code 429): Quota exhausted for test model.\u001aHTTP 429 Too Many Requests\n\n${body}\n`,
  );
};
// The model's reply quoting the agent's quota notice is an ordinary planner response.
const QUOTED_NOTICE = Buffer.from(
  "Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 1 hour.",
);
const reusable = (failure: OrchestrationV2ProviderFailure) =>
  ({ failure, threadDisposition: "reusable" }) as const;
const failureOf = <A extends { readonly evidenceId?: number }>(
  outcome: A | "completed" | "inconclusive" | undefined,
) => {
  if (outcome === "completed" || outcome === "inconclusive") {
    return assert.fail(`expected no ${outcome} outcome`);
  }
  if (outcome === undefined) return undefined;
  const { evidenceId: _evidenceId, ...rest } = outcome;
  return rest;
};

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
      const rawTurn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(steps);
          const outcome = yield* check(result, options);
          return outcome === "completed" || outcome === "inconclusive"
            ? assert.fail(`expected no ${outcome} outcome`)
            : outcome;
        });
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean },
      ) => rawTurn(steps, result, options).pipe(Effect.map(failureOf));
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
      for (const compact of [false, true]) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [
              ERROR_MESSAGE,
              jsonQuotaError(
                { quotaResetDelay: "3600s", quotaResetTimeStamp: "2026-11-09T01:05:00Z" },
                compact,
              ),
            ],
          ]),
          reusable({
            class: "usage_limit",
            message: "You have reached your Antigravity quota for this period.",
            code: "RESOURCE_EXHAUSTED",
            retryable: true,
            resetAt: "2026-11-09T01:05:00.000Z",
          }),
        );
        // The quota reset delay outranks the retry delay here too.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ quotaResetDelay: "3600s" }, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T01:00:00.000Z",
        );
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({}, compact)],
          ]))?.failure.resetAt,
          "1970-01-01T00:00:42.000Z",
        );
      }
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
      const firstBadGateway = yield* rawTurn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      assert.deepInclude(firstBadGateway?.failure, {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        retryable: true,
      });
      assert.equal(firstBadGateway?.evidenceId, nextIndex - 1);
      const secondBadGateway = yield* rawTurn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      assert.equal(secondBadGateway?.evidenceId, nextIndex - 1);
      assert.notEqual(secondBadGateway?.evidenceId, firstBadGateway?.evidenceId);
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
          const turnStart = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
          appendSteps(beforeSteer);
          const check = yield* watchAntigravityPromptOutcome(
            profileDirectory,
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
      // reportProgress distinguishes a newer model/tool step from unchanged, user-only, or unreadable logs.
      const progressCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      assert.isUndefined(
        yield* progressCheck({ stopReason: "end_turn" }, { reportProgress: true }),
      );
      appendSteps([[USER_INPUT, input]]);
      assert.isUndefined(
        yield* progressCheck({ stopReason: "end_turn" }, { reportProgress: true }),
      );
      // An unrelated background tool step without a planner response must not satisfy reportProgress.
      appendSteps([[TOOL, reply]]);
      assert.isUndefined(
        yield* progressCheck({ stopReason: "end_turn" }, { reportProgress: true }),
      );
      const dbPath = path.join(conversations, `${sessionId}.db`);
      const originalBytes = yield* fs.readFile(dbPath);
      yield* fs.writeFile(dbPath, Buffer.from("not a sqlite database"));
      assert.equal(
        yield* progressCheck({ stopReason: "end_turn" }, { reportProgress: true }),
        "inconclusive",
      );
      yield* fs.writeFile(dbPath, originalBytes);
      appendSteps([[PLANNER_RESPONSE, reply]]);
      assert.equal(
        yield* progressCheck({ stopReason: "end_turn" }, { reportProgress: true }),
        "completed",
      );
      // An intervening background tool or later reply must not hide an earlier error even on the first read.
      const deferredErrorCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
        [TOOL, reply],
      ]);
      const errorBeforeTool = yield* deferredErrorCheck(
        { stopReason: "end_turn" },
        { reportProgress: true },
      );
      assert.notEqual(errorBeforeTool, "completed");
      assert.deepInclude(failureOf(errorBeforeTool)?.failure, {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        retryable: true,
      });
      appendSteps([[PLANNER_RESPONSE, reply]]);
      assert.deepInclude(
        failureOf(yield* deferredErrorCheck({ stopReason: "end_turn" }))?.failure,
        {
          class: "provider_error",
          message: "Bad Gateway: Failed to connect to backend API",
        },
      );
      // Ignoring an already-known error boundary lets a subsequent planner response confirm progress.
      const knownErrorIndex =
        errorBeforeTool !== undefined &&
        errorBeforeTool !== "completed" &&
        errorBeforeTool !== "inconclusive"
          ? errorBeforeTool.evidenceId
          : undefined;
      assert.isDefined(knownErrorIndex);
      assert.equal(
        yield* deferredErrorCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, ignoreErrorAtOrBefore: knownErrorIndex },
        ),
        "completed",
      );
      // Explicitly ignoring an error at the newest row must not fall back to returning that error.
      const ignoredNewestCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      appendSteps([[ERROR_MESSAGE, BAD_GATEWAY_ERROR]]);
      const ignoredNewestError = yield* ignoredNewestCheck({ stopReason: "end_turn" });
      const ignoredNewestIdx =
        ignoredNewestError !== undefined &&
        ignoredNewestError !== "completed" &&
        ignoredNewestError !== "inconclusive"
          ? ignoredNewestError.evidenceId
          : undefined;
      assert.isDefined(ignoredNewestIdx);
      assert.isUndefined(
        yield* ignoredNewestCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, ignoreErrorAtOrBefore: ignoredNewestIdx },
        ),
      );
      // An unreadable SQLite baseline (e.g. SQLITE_BUSY) must mark baselineUnavailable and report
      // "inconclusive" on non-refusal checks (both for typedOnly and for valid watchers hitting a lock).
      const wakeCheckBeforeLock = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      let lockedUserCheck: typeof wakeCheckBeforeLock;
      const lockConnection = new NodeSqlite.DatabaseSync(dbPath);
      try {
        lockConnection.exec("BEGIN EXCLUSIVE");
        const lockedCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
        lockedUserCheck = lockedCheck;
        assert.isTrue(lockedCheck.baselineUnavailable);
        assert.equal(yield* lockedCheck({ stopReason: "end_turn" }), "inconclusive");
        assert.equal(
          failureOf(yield* lockedCheck({ stopReason: "refusal" }))?.failure.code,
          "QUOTA_EXHAUSTED",
        );
        assert.equal(yield* progressCheck({ stopReason: "end_turn" }), "inconclusive");
      } finally {
        lockConnection.exec("ROLLBACK");
        lockConnection.close();
      }
      // Once SQLite unlocks and records the next user turn's USER_INPUT + error, using the
      // unavailable user check (typedOnly) as stopBeforeUserInputAfter must return "inconclusive"
      // without advancing onStepBound or attributing the user's error to the earlier wake.
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      let unavailableBoundStep: number | undefined = undefined;
      assert.equal(
        yield* wakeCheckBeforeLock(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => lockedUserCheck,
            onStepBound: (idx) => {
              unavailableBoundStep = idx;
            },
          },
        ),
        "inconclusive",
      );
      assert.isUndefined(unavailableBoundStep);
      assert.equal(
        failureOf(yield* wakeCheckBeforeLock({ stopReason: "end_turn" }))?.failure.code,
        "502 Bad Gateway",
      );
      // A non-ENOENT lstat error (e.g. EACCES on the conversations directory) must not be treated
      // as an absent database starting at index -1.
      if (typeof process.getuid === "function" && process.getuid() !== 0) {
        yield* fs.chmod(conversations, 0o000);
        try {
          const unreadableDirCheck = yield* watchAntigravityPromptOutcome(
            profileDirectory,
            sessionId,
          );
          assert.isTrue(unreadableDirCheck.baselineUnavailable);
          assert.equal(yield* unreadableDirCheck({ stopReason: "end_turn" }), "inconclusive");
        } finally {
          yield* fs.chmod(conversations, 0o700);
        }
      }
      const unlockedCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      assert.isUndefined(unlockedCheck.baselineUnavailable);
      // Historical wake planner responses excluded via ignoreTurnEvidenceAtOrBefore / minTurnStartIndex
      // must not make a new user turn's first 404 (or a subsequent steer's 404) look resumable.
      const wakeBoundedCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      appendSteps([
        [PLANNER_RESPONSE, reply],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      const wakeError = yield* wakeBoundedCheck({ stopReason: "end_turn" });
      const wakeErrorIdx =
        wakeError !== undefined && wakeError !== "completed" && wakeError !== "inconclusive"
          ? wakeError.evidenceId
          : undefined;
      assert.isDefined(wakeErrorIdx);
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ]);
      const newTurn404 = yield* wakeBoundedCheck(
        { stopReason: "end_turn" },
        { ignoreErrorAtOrBefore: wakeErrorIdx, ignoreTurnEvidenceAtOrBefore: wakeErrorIdx },
      );
      assert.isDefined(newTurn404);
      assert.notEqual(newTurn404, "completed");
      assert.notEqual(newTurn404, "inconclusive");
      if (newTurn404 !== undefined && newTurn404 !== "completed" && newTurn404 !== "inconclusive") {
        assert.equal(newTurn404.failure.code, "NOT_FOUND");
        assert.isUndefined(newTurn404.resumeWith);
      }
      const steeredWithoutTurnProgress = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        sessionId,
        { baseCheck: wakeBoundedCheck, minTurnStartIndex: wakeErrorIdx },
      );
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ]);
      const steerBeforeAnswer404 = yield* steeredWithoutTurnProgress({ stopReason: "end_turn" });
      assert.isDefined(steerBeforeAnswer404);
      assert.notEqual(steerBeforeAnswer404, "completed");
      assert.notEqual(steerBeforeAnswer404, "inconclusive");
      if (
        steerBeforeAnswer404 !== undefined &&
        steerBeforeAnswer404 !== "completed" &&
        steerBeforeAnswer404 !== "inconclusive"
      ) {
        assert.equal(steerBeforeAnswer404.failure.code, "NOT_FOUND");
        assert.isUndefined(steerBeforeAnswer404.resumeWith);
      }
      appendSteps([[PLANNER_RESPONSE, reply]]);
      const steeredAfterTurnProgress = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        sessionId,
        { baseCheck: wakeBoundedCheck, minTurnStartIndex: wakeErrorIdx },
      );
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
      ]);
      const steerAfterAnswer404 = yield* steeredAfterTurnProgress({ stopReason: "end_turn" });
      assert.isDefined(steerAfterAnswer404);
      assert.notEqual(steerAfterAnswer404, "completed");
      assert.notEqual(steerAfterAnswer404, "inconclusive");
      if (
        steerAfterAnswer404 !== undefined &&
        steerAfterAnswer404 !== "completed" &&
        steerAfterAnswer404 !== "inconclusive"
      ) {
        assert.equal(steerAfterAnswer404.failure.code, "NOT_FOUND");
        assert.equal(steerAfterAnswer404.resumeWith, "continue");
      }
      // A later planner response after a 404 must not retroactively mark that 404 as resumable.
      const earlyNotFound = yield* turn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, NOT_FOUND_ERROR],
        [PLANNER_RESPONSE, reply],
      ]);
      assert.equal(earlyNotFound?.failure.code, "NOT_FOUND");
      assert.equal(earlyNotFound?.failure.retryable, false);
      assert.isUndefined(earlyNotFound?.resumeWith);
      // Bounding a delayed wake check before the next user prompt keeps wake and user errors
      // separate and reports the wake's final step bound on success without crossing USER_INPUT.
      const delayedWakeCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      const userTurnCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      const wakeErrorStepIdx = nextIndex;
      appendSteps([[ERROR_MESSAGE, BAD_GATEWAY_ERROR]]);
      const userInputStepIdx = nextIndex;
      const userErrorStepIdx = userInputStepIdx + 1;
      appendSteps([
        [USER_INPUT, input],
        [ERROR_MESSAGE, INVALID_ARGUMENT_ERROR],
      ]);
      let delayedWakeStepBound: number | undefined = undefined;
      const delayedWakeOutcome = yield* delayedWakeCheck(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => userTurnCheck,
          onStepBound: (idx) => {
            delayedWakeStepBound = idx;
          },
        },
      );
      assert.equal(delayedWakeStepBound, wakeErrorStepIdx);
      assert.equal(failureOf(delayedWakeOutcome)?.failure.code, "502 Bad Gateway");
      assert.equal(
        delayedWakeOutcome !== undefined &&
          delayedWakeOutcome !== "completed" &&
          delayedWakeOutcome !== "inconclusive"
          ? delayedWakeOutcome.evidenceId
          : undefined,
        wakeErrorStepIdx,
      );
      const userTurnOutcome = yield* userTurnCheck(
        { stopReason: "end_turn" },
        { ignoreErrorAtOrBefore: wakeErrorStepIdx },
      );
      assert.equal(failureOf(userTurnOutcome)?.failure.code, "INVALID_ARGUMENT");
      assert.equal(
        userTurnOutcome !== undefined &&
          userTurnOutcome !== "completed" &&
          userTurnOutcome !== "inconclusive"
          ? userTurnOutcome.evidenceId
          : undefined,
        userErrorStepIdx,
      );
      const cleanWakeCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      const nextUserCheck = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
      const cleanWakeStepIdx = nextIndex;
      appendSteps([[PLANNER_RESPONSE, reply]]);
      appendSteps([
        [USER_INPUT, input],
        [PLANNER_RESPONSE, reply],
      ]);
      let cleanWakeStepBound: number | undefined = undefined;
      assert.equal(
        yield* cleanWakeCheck(
          { stopReason: "end_turn" },
          {
            reportProgress: true,
            stopBeforeUserInputAfter: () => nextUserCheck,
            onStepBound: (idx) => {
              cleanWakeStepBound = idx;
            },
          },
        ),
        "completed",
      );
      assert.equal(cleanWakeStepBound, cleanWakeStepIdx);
      // A wake planner response at or before ignoreTurnEvidenceAtOrBefore must not satisfy
      // reportProgress or retired completion, while error selection stays independent.
      const progressBoundSessionId = "e6aba774-5472-4277-b6ee-27b2e05570a9";
      const progressBoundDbPath = path.join(conversations, `${progressBoundSessionId}.db`);
      const writeStatusSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(progressBoundDbPath);
        try {
          database.exec("PRAGMA journal_mode = WAL");
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const next = database
            .prepare("SELECT coalesce(max(idx), -1) + 1 AS next FROM steps")
            .get()?.next as number;
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
          steps.forEach(([type, status, payload], offset) => {
            insert.run(next + offset, type, status, payload);
          });
          return next;
        } finally {
          database.close();
        }
      };
      writeStatusSteps([[PLANNER_RESPONSE, 3, reply]]);
      const silentUserCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      const ignoredWakePlannerIdx = writeStatusSteps([[PLANNER_RESPONSE, 3, reply]]);
      assert.isUndefined(
        yield* silentUserCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, ignoreTurnEvidenceAtOrBefore: ignoredWakePlannerIdx },
        ),
      );
      assert.isUndefined(
        yield* silentUserCheck(
          { stopReason: "end_turn" },
          { retired: true, ignoreTurnEvidenceAtOrBefore: ignoredWakePlannerIdx },
        ),
      );
      const userNotFoundAfterWakeIdx = writeStatusSteps([[ERROR_MESSAGE, 3, NOT_FOUND_ERROR]]);
      const userNotFoundAfterWake = yield* silentUserCheck(
        { stopReason: "end_turn" },
        { ignoreTurnEvidenceAtOrBefore: ignoredWakePlannerIdx },
      );
      assert.equal(failureOf(userNotFoundAfterWake)?.failure.code, "NOT_FOUND");
      assert.equal(failureOf(userNotFoundAfterWake)?.failure.retryable, false);
      assert.isUndefined(failureOf(userNotFoundAfterWake)?.resumeWith);
      writeStatusSteps([[PLANNER_RESPONSE, 3, reply]]);
      assert.equal(
        yield* silentUserCheck(
          { stopReason: "end_turn" },
          {
            reportProgress: true,
            ignoreErrorAtOrBefore: userNotFoundAfterWakeIdx,
            ignoreTurnEvidenceAtOrBefore: userNotFoundAfterWakeIdx,
          },
        ),
        "completed",
      );
      assert.equal(
        yield* silentUserCheck(
          { stopReason: "end_turn" },
          {
            retired: true,
            ignoreErrorAtOrBefore: userNotFoundAfterWakeIdx,
            ignoreTurnEvidenceAtOrBefore: userNotFoundAfterWakeIdx,
          },
        ),
        "completed",
      );
      // Reading the upper bound and step rows in one SQLite snapshot prevents a concurrent
      // provider write of USER_INPUT + error between queries from leaking into the wake check.
      const snapshotWakeCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      const snapshotUserCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      const snapshotWakeErrorIdx = writeStatusSteps([[ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR]]);
      const originalPrepare = NodeSqlite.DatabaseSync.prototype.prepare;
      let injectedBetweenReads = false;
      NodeSqlite.DatabaseSync.prototype.prepare = function (sql: string) {
        const statement = originalPrepare.call(this, sql);
        if (
          !injectedBetweenReads &&
          sql.includes(
            "SELECT idx FROM steps WHERE idx > ? AND step_type = ? ORDER BY idx ASC LIMIT 1 OFFSET ?",
          )
        ) {
          const originalGet = statement.get;
          const wrappedGet: typeof statement.get = (...args: ReadonlyArray<unknown>) => {
            const row = Reflect.apply(originalGet, statement, args) as ReturnType<
              typeof statement.get
            >;
            if (!injectedBetweenReads) {
              injectedBetweenReads = true;
              writeStatusSteps([
                [USER_INPUT, 3, input],
                [ERROR_MESSAGE, 3, INVALID_ARGUMENT_ERROR],
              ]);
            }
            return row;
          };
          statement.get = wrappedGet;
        }
        return statement;
      };
      try {
        let snapshotStepBound: number | undefined = undefined;
        const snapshotOutcome = yield* snapshotWakeCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => snapshotUserCheck,
            onStepBound: (idx) => {
              snapshotStepBound = idx;
            },
          },
        );
        assert.isTrue(injectedBetweenReads);
        assert.equal(snapshotStepBound, snapshotWakeErrorIdx);
        assert.equal(failureOf(snapshotOutcome)?.failure.code, "502 Bad Gateway");
        assert.equal(
          snapshotOutcome !== undefined &&
            snapshotOutcome !== "completed" &&
            snapshotOutcome !== "inconclusive"
            ? snapshotOutcome.evidenceId
            : undefined,
          snapshotWakeErrorIdx,
        );
      } finally {
        NodeSqlite.DatabaseSync.prototype.prepare = originalPrepare;
      }
      // Requiring USER_INPUT before completion prevents a late wake PLANNER_RESPONSE(DONE)
      // from falsely completing an unanswered steer or pre-attach-wake turn.
      const steerOwnershipCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      writeStatusSteps([[PLANNER_RESPONSE, 3, reply]]);
      assert.isUndefined(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true },
        ),
      );
      assert.isUndefined(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, requireUserInputBeforeComplete: true },
        ),
      );
      writeStatusSteps([[USER_INPUT, 3, input]]);
      assert.isUndefined(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true },
        ),
      );
      assert.isUndefined(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, requireUserInputBeforeComplete: true },
        ),
      );
      writeStatusSteps([[PLANNER_RESPONSE, 3, reply]]);
      assert.equal(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true },
        ),
        "completed",
      );
      assert.equal(
        yield* steerOwnershipCheck(
          { stopReason: "end_turn" },
          { reportProgress: true, requireUserInputBeforeComplete: true },
        ),
        "completed",
      );
      // Bounding replacement-prompt errors to the replacement's own USER_INPUT ignores a late
      // predecessor error while preserving the wider turn history for transient 404 detection.
      const replacementTurnStart = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const replacementPromptCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        { baseCheck: replacementTurnStart, priorPromptCount: 1 },
      );
      writeStatusSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* replacementPromptCheck(
          { stopReason: "end_turn" },
          { boundErrorToOwnUserInput: true },
        ),
      );
      assert.equal(
        yield* replacementPromptCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      writeStatusSteps([[ERROR_MESSAGE, 3, NOT_FOUND_ERROR]]);
      const replacementAfterOwnInput404 = yield* replacementPromptCheck(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true },
      );
      assert.equal(failureOf(replacementAfterOwnInput404)?.failure.code, "NOT_FOUND");
      assert.equal(failureOf(replacementAfterOwnInput404)?.resumeWith, "continue");
      // When a predecessor prompt's USER_INPUT has not been committed to SQLite before the
      // replacement baseline, the first USER_INPUT + PLANNER_RESPONSE(DONE) belongs to the
      // predecessor and must not complete the unanswered replacement prompt.
      const uncommittedTurnStart = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      const steerBeforePredecessorCommit = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        { baseCheck: uncommittedTurnStart, priorPromptCount: 1 },
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isFalse(yield* steerBeforePredecessorCommit.hasUserInputSinceBaseline!());
      assert.isUndefined(
        yield* steerBeforePredecessorCommit(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
      );
      writeStatusSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* steerBeforePredecessorCommit.hasUserInputSinceBaseline!());
      assert.equal(
        yield* steerBeforePredecessorCommit(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      // Separating promptCountBaseline from the historical turnStart prevents a previous turn's
      // USER_INPUT from satisfying an uncommitted steer on a continuation run.
      const historicalTurnStart = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const continuationSteerA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        historicalTurnStart,
      );
      const continuationSteerB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        historicalTurnStart,
        { priorPromptCount: 1, promptCountBaseline: continuationSteerA },
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isFalse(yield* continuationSteerB.hasUserInputSinceBaseline!());
      assert.isUndefined(
        yield* continuationSteerB(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* continuationSteerB.hasUserInputSinceBaseline!());
      assert.equal(
        yield* continuationSteerB(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      // An unavailable/unmatched promptCountBaseline must not shift the replacement offset past
      // the replacement prompt's own first USER_INPUT.
      const recoveredFromUnavailable = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        undefined,
        { priorPromptCount: 1, promptCountBaseline: () => Effect.succeed("inconclusive") },
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* recoveredFromUnavailable.hasUserInputSinceBaseline!());
      assert.equal(
        yield* recoveredFromUnavailable(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      // When an earlier prompt was sent without a usable baseline (unanchoredPriorPromptCount),
      // its delayed USER_INPUT + PLANNER_RESPONSE must not complete an unanswered steer, while a
      // second USER_INPUT proves ownership and drops the offset back to zero for later steers.
      const unanchoredSteerB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        undefined,
        { unanchoredPriorPromptCount: 1 },
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isFalse(yield* unanchoredSteerB.hasUserInputSinceBaseline!());
      assert.isUndefined(
        yield* unanchoredSteerB(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* unanchoredSteerB.hasUserInputSinceBaseline!());
      assert.equal(
        yield* unanchoredSteerB(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      const afterBothUnanchoredCommitted = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
        unanchoredSteerB,
        {
          priorPromptCount: 1,
          promptCountBaseline: unanchoredSteerB,
          unanchoredPriorPromptCount: 1,
        },
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* afterBothUnanchoredCommitted.hasUserInputSinceBaseline!());
      assert.equal(
        yield* afterBothUnanchoredCommitted(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      // Reusing a prior prompt's watcher as a failure-only steer fallback shifts its ownership
      // offset by userInputOffsetDelta so the prior prompt's delayed error is ignored once the
      // steer's own USER_INPUT commits, while errors after the steer's USER_INPUT are still caught.
      const reusedPriorWatcher = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, input],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isDefined(yield* reusedPriorWatcher.ownUserInputIndex!(1));
      assert.isUndefined(
        yield* reusedPriorWatcher(
          { stopReason: "end_turn" },
          { boundErrorToOwnUserInput: true, userInputOffsetDelta: 1 },
        ),
      );
      writeStatusSteps([[ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR]]);
      assert.equal(
        failureOf(
          yield* reusedPriorWatcher(
            { stopReason: "end_turn" },
            { boundErrorToOwnUserInput: true, userInputOffsetDelta: 1 },
          ),
        )?.failure.code,
        "502 Bad Gateway",
      );
      // A readable SQLite database that does not yet have a `steps` table must start at empty
      // baseline -1 (not baselineUnavailable) so first-prompt upstream errors are still detected.
      const emptySchemaSessionId = "c94e7215-10f9-4f7c-8d62-4e78a5c30122";
      const emptySchemaDbPath = path.join(conversations, `${emptySchemaSessionId}.db`);
      {
        const emptyDb = new NodeSqlite.DatabaseSync(emptySchemaDbPath);
        try {
          emptyDb.exec("CREATE TABLE other (id INTEGER PRIMARY KEY)");
        } finally {
          emptyDb.close();
        }
      }
      const emptySchemaCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        emptySchemaSessionId,
      );
      assert.isUndefined(emptySchemaCheck.baselineUnavailable);
      {
        const populatedDb = new NodeSqlite.DatabaseSync(emptySchemaDbPath);
        try {
          populatedDb.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          populatedDb
            .prepare("INSERT INTO steps VALUES (?, ?, ?, ?)")
            .run(0, ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR);
        } finally {
          populatedDb.close();
        }
      }
      assert.equal(
        failureOf(yield* emptySchemaCheck({ stopReason: "end_turn" }))?.failure.code,
        "502 Bad Gateway",
      );
      // Even when the session DB is absent, an unresolved stopBeforeUserInputAfter upper bound
      // must return inconclusive while a valid absent-DB same-session upper bound returns undefined.
      const absentSessionId = "b84c5910-6320-41ef-a822-2b34f5c79e10";
      const absentWakeCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        absentSessionId,
      );
      const absentUserCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        absentSessionId,
      );
      assert.equal(
        yield* absentWakeCheck(
          { stopReason: "end_turn" },
          { stopBeforeUserInputAfter: () => () => Effect.undefined },
        ),
        "inconclusive",
      );
      assert.isUndefined(
        yield* absentWakeCheck(
          { stopReason: "end_turn" },
          { stopBeforeUserInputAfter: () => absentUserCheck },
        ),
      );
      // The agent maps the SDK's QUOTA_EXHAUSTED stop reason to `refusal`.
      const refusal = yield* rawTurn([], { stopReason: "refusal" });
      assert.isUndefined(refusal?.evidenceId);
      assert.deepEqual(
        failureOf(refusal),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
      // A typed refusal must never inherit an unrelated error step's code or evidenceId
      // (both before a replacement prompt's own USER_INPUT and in general), while an owned
      // quota step still preserves its quota code, resetAt, and evidenceId.
      const refusalWithUnrelated502 = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        progressBoundSessionId,
      );
      writeStatusSteps([[ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR]]);
      const unownedRefusalOutcome = yield* refusalWithUnrelated502(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      assert.isUndefined(
        typeof unownedRefusalOutcome === "object" ? unownedRefusalOutcome.evidenceId : undefined,
      );
      assert.deepEqual(
        failureOf(unownedRefusalOutcome),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
        }),
      );
      const generalUnrelatedRefusal = yield* refusalWithUnrelated502({ stopReason: "refusal" });
      assert.isUndefined(
        typeof generalUnrelatedRefusal === "object"
          ? generalUnrelatedRefusal.evidenceId
          : undefined,
      );
      assert.equal(failureOf(generalUnrelatedRefusal)?.failure.code, "QUOTA_EXHAUSTED");
      writeStatusSteps([
        [USER_INPUT, 3, input],
        [ERROR_MESSAGE, 3, STATUS_QUOTA_ERROR],
      ]);
      const ownedQuotaRefusal = yield* refusalWithUnrelated502(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      assert.isDefined(
        typeof ownedQuotaRefusal === "object" ? ownedQuotaRefusal.evidenceId : undefined,
      );
      assert.equal(failureOf(ownedQuotaRefusal)?.failure.code, "RESOURCE_EXHAUSTED");
      assert.isNotNull(failureOf(ownedQuotaRefusal)?.failure.resetAt);

      // Fresh-session locked initial baselines count committed USER_INPUT rows from session start
      // (idx > -1) so a committed Prompt A does not permanently shift Steer B or Steer C by +1.
      const freshSessionId = "d21a8874-1c56-48ef-a0de-119b4c9e2001";
      const freshDbPath = path.join(conversations, `${freshSessionId}.db`);
      const writeFreshSteps = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(freshDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const nextRow = database
            .prepare("SELECT coalesce(max(idx), -1) + 1 AS next FROM steps")
            .get();
          let nextIdx = typeof nextRow?.next === "number" ? nextRow.next : 0;
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
          for (const [type, status, payload] of steps) {
            insert.run(nextIdx++, type, status, payload);
          }
        } finally {
          database.close();
        }
      };
      writeFreshSteps([]);
      const freshUncommittedSteer = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        freshSessionId,
        undefined,
        { priorPromptCount: 1, countFromSessionStart: true },
      );
      writeFreshSteps([
        [USER_INPUT, 3, Buffer.from("Prompt A")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isFalse(yield* freshUncommittedSteer.hasUserInputSinceBaseline!());
      const freshCommittedSteerB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        freshSessionId,
        undefined,
        { priorPromptCount: 1, countFromSessionStart: true },
      );
      writeFreshSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Steer B")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* freshCommittedSteerB.hasUserInputSinceBaseline!());
      assert.equal(
        yield* freshCommittedSteerB(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );
      const freshCommittedSteerC = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        freshSessionId,
        undefined,
        { priorPromptCount: 2, countFromSessionStart: true },
      );
      writeFreshSteps([
        [USER_INPUT, 3, Buffer.from("Steer C")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isTrue(yield* freshCommittedSteerC.hasUserInputSinceBaseline!());
      assert.equal(
        yield* freshCommittedSteerC(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
      );

      // Resumed sessions without a count anchor reconcile unanchored prior prompts by tail USER_INPUT text.
      const resumedBeforeCommit = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        freshSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["Resumed Prompt A unique"],
        },
      );
      assert.equal(resumedBeforeCommit.remainingUnanchoredPriorPromptCount, 1);
      writeFreshSteps([[USER_INPUT, 3, Buffer.from("Resumed Prompt A unique")]]);
      const resumedAfterCommit = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        freshSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["Resumed Prompt A unique"],
        },
      );
      assert.equal(resumedAfterCommit.remainingUnanchoredPriorPromptCount, 0);
      writeFreshSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Resumed Steer B")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // Exact text match drops error-ownership offset to 0 so a clean steer ignores a prior 502,
      // while completion ownership stays conservative without a trusted pre-dispatch log anchor.
      assert.isDefined(yield* resumedAfterCommit.ownUserInputIndex!());
      assert.isUndefined(
        yield* resumedAfterCommit({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
      );
      assert.isFalse(yield* resumedAfterCommit.hasUserInputSinceBaseline!());
      assert.isUndefined(
        yield* resumedAfterCommit(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
      );
      // Substring overlap with a historical prompt ("Please continue with the other changes." vs
      // "continue") must never treat the unanchored prompt as committed, while an oversized >128 KiB
      // committed prompt must still match without prefix/tail truncation.
      const resumedEdgeSessionId = "d21a8874-1c56-48ef-a0de-119b4c9e2002";
      const resumedEdgeDbPath = path.join(conversations, `${resumedEdgeSessionId}.db`);
      const writeResumedEdgeSteps = (
        steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(resumedEdgeDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const nextRow = database
            .prepare("SELECT coalesce(max(idx), -1) + 1 AS next FROM steps")
            .get();
          let nextIdx = typeof nextRow?.next === "number" ? nextRow.next : 0;
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?)");
          for (const [type, status, payload] of steps) {
            insert.run(nextIdx++, type, status, payload);
          }
        } finally {
          database.close();
        }
      };
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Please continue with the other changes.")],
      ]);
      const substringCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(substringCheck.remainingUnanchoredPriorPromptCount, 1);
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(yield* substringCheck.ownUserInputIndex!());
      assert.isFalse(yield* substringCheck.hasUserInputSinceBaseline!());
      const hugePromptText = `prefix-${"a".repeat(160_000)}-suffix`;
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from(hugePromptText)]]);
      const hugeCommittedCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: [hugePromptText],
        },
      );
      assert.equal(hugeCommittedCheck.remainingUnanchoredPriorPromptCount, 0);
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Clean steer after huge prompt")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isDefined(yield* hugeCommittedCheck.ownUserInputIndex!());
      assert.isUndefined(
        yield* hugeCommittedCheck({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
      );
      assert.isFalse(yield* hugeCommittedCheck.hasUserInputSinceBaseline!());

      // Ordinary prompts with boundErrorToOwnUserInput ignore late prior-turn 502/429 steps once
      // their own USER_INPUT commits (and never inherit prior 429 metadata on refusal), while
      // genuine pre-USER_INPUT end_turn errors still fail.
      const ordinaryBoundCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      writeResumedEdgeSteps([[ERROR_MESSAGE, 3, STATUS_QUOTA_ERROR]]);
      const preInputRefusal = yield* ordinaryBoundCheck(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      assert.equal(failureOf(preInputRefusal)?.failure.code, "QUOTA_EXHAUSTED");
      assert.isUndefined(failureOf(preInputRefusal)?.failure.resetAt);
      assert.equal(
        failureOf(
          yield* ordinaryBoundCheck({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
        )?.failure.code,
        "RESOURCE_EXHAUSTED",
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Turn 2 own input")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* ordinaryBoundCheck({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
      );
      const postInputRefusal = yield* ordinaryBoundCheck(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      assert.equal(failureOf(postInputRefusal)?.failure.code, "QUOTA_EXHAUSTED");
      assert.isUndefined(failureOf(postInputRefusal)?.failure.resetAt);

      // Structured USER_INPUT matching: wrapped ACP first prompts, 40-byte ASCII protobuf fields,
      // small text fields inside >1 MiB protobuf payloads, and distinct >1 MiB prompts sharing edges.
      const encodeProtoLengthDelimited = (fieldNumber: number, payload: Uint8Array): Buffer => {
        const headerBytes: Array<number> = [];
        const writeVarint = (value: number) => {
          let remaining = value;
          while (remaining >= 0x80) {
            headerBytes.push((remaining & 0x7f) | 0x80);
            remaining = Math.floor(remaining / 128);
          }
          headerBytes.push(remaining);
        };
        writeVarint(fieldNumber * 8 + 2);
        writeVarint(payload.byteLength);
        return Buffer.concat([Buffer.from(headerBytes), payload]);
      };
      const wrappedFirstPrompt =
        "<t3_code_instructions>\nDefault mode.\n</t3_code_instructions>\n\n<user_request>\nShip the fix\n</user_request>";
      writeResumedEdgeSteps([
        [USER_INPUT, 3, encodeProtoLengthDelimited(1, Buffer.from(wrappedFirstPrompt))],
      ]);
      const wrappedCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["Ship the fix"],
        },
      );
      assert.equal(wrappedCheck.remainingUnanchoredPriorPromptCount, 0);

      const ascii40Prompt = "0123456789abcdefghijklmnopqrstuvwxyzABCD";
      assert.equal(ascii40Prompt.length, 40);
      writeResumedEdgeSteps([
        [USER_INPUT, 3, encodeProtoLengthDelimited(1, Buffer.from(ascii40Prompt))],
      ]);
      const ascii40Check = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: [ascii40Prompt],
        },
      );
      assert.equal(ascii40Check.remainingUnanchoredPriorPromptCount, 0);

      const binaryAttachment = Buffer.alloc(1_200_000, 0xff);
      writeResumedEdgeSteps([
        [
          USER_INPUT,
          3,
          Buffer.concat([
            encodeProtoLengthDelimited(1, Buffer.from("continue")),
            encodeProtoLengthDelimited(2, binaryAttachment),
          ]),
        ],
      ]);
      const hugeProtoSmallFieldCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(hugeProtoSmallFieldCheck.remainingUnanchoredPriorPromptCount, 0);

      const sharedEdgeHead = "H".repeat(4_096);
      const sharedEdgeTail = "T".repeat(4_096);
      const hugeDifferentA = `${sharedEdgeHead}${"A".repeat(1_200_000)}${sharedEdgeTail}`;
      const hugeDifferentB = `${sharedEdgeHead}${"B".repeat(1_200_000)}${sharedEdgeTail}`;
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from(hugeDifferentA)]]);
      const hugeEdgeMismatchCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: [hugeDifferentB],
        },
      );
      assert.equal(hugeEdgeMismatchCheck.remainingUnanchoredPriorPromptCount, 1);

      // stopBeforeUserInputAfter honors the upper watcher's ownUserInputOffset so a delayed Turn 1
      // USER_INPUT does not hide a wake 502 that landed before Turn 2's own USER_INPUT.
      const offsetWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const offsetTurn2Base = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          priorPromptCount: 1,
          promptCountBaseline: offsetWakeBase,
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Delayed Turn 1")],
        [PLANNER_RESPONSE, 3, reply],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Turn 2")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const boundedWakeOutcome = yield* offsetWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => offsetTurn2Base,
          requireUserInputUpperBound: true,
        },
      );
      assert.equal(failureOf(boundedWakeOutcome)?.failure.code, "502 Bad Gateway");

      // boundTurnStartToOwnUserInput ignores Turn 1's delayed PLANNER_RESPONSE before Turn 2's
      // USER_INPUT (so Turn 2's first 404 is not retryable), while preserving retry across a steer
      // once Turn 2 itself has produced a PLANNER_RESPONSE.
      const progressTurn1Base = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const progressTurn2Base = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          priorPromptCount: 1,
          promptCountBaseline: progressTurn1Base,
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Turn 1 delayed")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("Turn 2 input")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const turn2First404 = yield* progressTurn2Base(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
      );
      assert.equal(failureOf(turn2First404)?.failure.code, "NOT_FOUND");
      assert.isUndefined(failureOf(turn2First404)?.resumeWith);
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const progressSteerBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        progressTurn2Base,
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Turn 2 steer")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const steerMidTurn404 = yield* progressSteerBase(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
      );
      assert.equal(failureOf(steerMidTurn404)?.failure.code, "NOT_FOUND");
      assert.equal(failureOf(steerMidTurn404)?.resumeWith, "continue");

      // Busy SQLite steer fallback (userInputOffsetDelta > 0) keeps turn-start ownership at the
      // original turn's USER_INPUT so a pre-steer PLANNER_RESPONSE still makes a steer 404 retryable.
      const fallbackTurn2Base = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Fallback Turn 2 input")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("Fallback Steer B input")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const fallbackSteer404 = yield* fallbackTurn2Base(
        { stopReason: "end_turn" },
        {
          boundErrorToOwnUserInput: true,
          boundTurnStartToOwnUserInput: true,
          userInputOffsetDelta: 1,
        },
      );
      assert.equal(failureOf(fallbackSteer404)?.failure.code, "NOT_FOUND");
      assert.equal(failureOf(fallbackSteer404)?.resumeWith, "continue");

      // External-context prompts must compare the full extracted request, never an unrelated suffix.
      writeResumedEdgeSteps([
        [
          USER_INPUT,
          3,
          Buffer.from("<external_file>meta</external_file>\n\nDifferent request\n\ncontinue"),
        ],
      ]);
      const suffixMismatchCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(suffixMismatchCheck.remainingUnanchoredPriorPromptCount, 1);

      writeResumedEdgeSteps([
        [
          USER_INPUT,
          3,
          Buffer.from(
            "<external_file>meta</external_file>\n\ncontinue<runtime_info>harness</runtime_info>",
          ),
        ],
      ]);
      const exactExternalCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(exactExternalCheck.remainingUnanchoredPriorPromptCount, 0);

      // Ambiguous historical text match preserves completionUserInputOffset on the upper bound so
      // delayed A -> wake 502 -> B does not slip between the wake upper bound and B's ownUserInputIndex.
      const ambiguousWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const ambiguousTurnBBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Prompt B")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const turnBOwnOutcome = yield* ambiguousTurnBBase(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true },
      );
      assert.isUndefined(turnBOwnOutcome);
      const ambiguousBoundedWake = yield* ambiguousWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => ambiguousTurnBBase,
          requireUserInputUpperBound: true,
        },
      );
      assert.equal(failureOf(ambiguousBoundedWake)?.failure.code, "502 Bad Gateway");

      // Steer turn-start ownership resolves the turn's ambiguous start baseline independently
      // even when the steer's own offsets equal zero (both pre-steer and delayed-commit cases).
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const ambiguousTurn2PreSteerBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(ambiguousTurn2PreSteerBase.remainingUnanchoredPriorPromptCount, 0);
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("Turn 2 pre-steer")],
      ]);
      const steerAfterPreSteerCommit = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        ambiguousTurn2PreSteerBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: ambiguousTurn2PreSteerBase,
          extraCompletionPromptCount: 1,
        },
      );
      ambiguousTurn2PreSteerBase.noteSubsequentPrompt?.();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Steer C pre-steer")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const preSteerOutcome = yield* steerAfterPreSteerCommit(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
      );
      assert.equal(failureOf(preSteerOutcome)?.failure.code, "NOT_FOUND");
      assert.isUndefined(
        failureOf(preSteerOutcome)?.resumeWith,
        "prior prompt A's planner response before Turn 2 must not trigger a Steer C 404 retry",
      );

      // Delayed commit: A + A_PLANNER commit before Steer C, Turn 2 + Steer C + 404 commit after.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const ambiguousTurn2DelayedBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(ambiguousTurn2DelayedBase.remainingUnanchoredPriorPromptCount, 0);
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const steerAfterDelayedCommit = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        ambiguousTurn2DelayedBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: ambiguousTurn2DelayedBase,
          extraCompletionPromptCount: 1,
        },
      );
      ambiguousTurn2DelayedBase.noteSubsequentPrompt?.();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Turn 2 delayed")],
        [USER_INPUT, 3, Buffer.from("Steer C delayed")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const delayedSteerOutcome = yield* steerAfterDelayedCommit(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
      );
      assert.equal(failureOf(delayedSteerOutcome)?.failure.code, "NOT_FOUND");
      assert.isUndefined(
        failureOf(delayedSteerOutcome)?.resumeWith,
        "delayed commit of A + Turn 2 + Steer C proves Turn 2 is offset 1, ignoring A's reply",
      );

      // Historical match: when A was genuinely historical and Turn 2 is steered by Steer C,
      // Turn 2's upper bound must stay on Turn 2 (offset 0) instead of drifting onto Steer C,
      // and Steer C must still see Turn 2's planner response so its 404 is retryable.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const wakeBeforeHistoricalTurn2 = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const historicalTurn2Base = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(historicalTurn2Base.remainingUnanchoredPriorPromptCount, 0);
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Historical Turn 2")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const steerAfterHistoricalTurn2 = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        historicalTurn2Base,
        {
          priorPromptCount: 1,
          promptCountBaseline: historicalTurn2Base,
          extraCompletionPromptCount: 1,
        },
      );
      historicalTurn2Base.noteSubsequentPrompt?.();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("Steer after historical Turn 2")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const boundedWakeBeforeHistorical = yield* wakeBeforeHistoricalTurn2(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => historicalTurn2Base,
          requireUserInputUpperBound: true,
          reportProgress: true,
        },
      );
      assert.isUndefined(
        boundedWakeBeforeHistorical,
        "historical Turn 2 upper bound must stop before Turn 2 rather than drifting into Steer C",
      );
      const historicalSteerOutcome = yield* steerAfterHistoricalTurn2(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
      );
      assert.equal(failureOf(historicalSteerOutcome)?.failure.code, "NOT_FOUND");
      assert.equal(
        failureOf(historicalSteerOutcome)?.resumeWith,
        "continue",
        "Turn 2's own planner response must keep Steer C's 404 retryable",
      );

      // Runtime instructions tail (<pull_request_linking>, feedback line, <workspace_folders>)
      // matches both plain user text and full rendered prompt candidates; unrelated tails do not.
      const fullRenderedPromptWithRuntimeTail = [
        "<t3_code_instructions>rules</t3_code_instructions>\n\n<user_request>\ncontinue\n</user_request>",
        "<runtime_info>harness</runtime_info>\n\n<pull_request_linking>\nLink PRs\n</pull_request_linking>\nUse `t3_feedback` only when the user asks you to send T3 feedback.\n\n<workspace_folders>\n- repo (folder): /repo\n</workspace_folders>",
      ].join("");
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from(fullRenderedPromptWithRuntimeTail)]]);
      const runtimeTailPlainMatch = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(runtimeTailPlainMatch.remainingUnanchoredPriorPromptCount, 0);
      const runtimeTailCandidateMatch = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: [["continue", fullRenderedPromptWithRuntimeTail]],
        },
      );
      assert.equal(runtimeTailCandidateMatch.remainingUnanchoredPriorPromptCount, 0);

      writeResumedEdgeSteps([
        [
          USER_INPUT,
          3,
          Buffer.from(
            "<t3_code_instructions>rules</t3_code_instructions>\n\n<user_request>\ncontinue\n</user_request><runtime_info>harness</runtime_info>\n\nUnrelated trailing text",
          ),
        ],
      ]);
      const runtimeTailMismatch = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(runtimeTailMismatch.remainingUnanchoredPriorPromptCount, 1);

      // A bounded lookup counts subsequent-prompt proof rows outside the exclusive upper bound so
      // delayed A -> A 502 -> clean B -> intervening C does not attribute A's 502 to B.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const boundedDelayedBBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(boundedDelayedBBase.remainingUnanchoredPriorPromptCount, 0);
      const boundedTurnCBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          priorPromptCount: 1,
          promptCountBaseline: boundedDelayedBBase,
          extraCompletionPromptCount: 1,
        },
      );
      boundedDelayedBBase.noteSubsequentPrompt?.();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Clean B")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("Intervening Turn C")],
      ]);
      const boundedFirstLookup = yield* boundedDelayedBBase(
        { stopReason: "end_turn" },
        {
          boundErrorToOwnUserInput: true,
          requireUserInputBeforeComplete: true,
          stopBeforeUserInputAfter: () => boundedTurnCBase,
          requireUserInputUpperBound: true,
          reportProgress: true,
        },
      );
      assert.equal(
        boundedFirstLookup,
        "completed",
        "bounded lookup must count intervening Turn C outside the upper bound as proof of delayed A",
      );

      // Ordinary printable Markdown (raw or inside a protobuf string field) must not be
      // recursively decoded as protobuf fields (`* ` == 0x2a 0x20 == field 5, length 32).
      const markdownTwoItemList =
        "* please only change the test code\n* unrelated second item padding 1234567890";
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from(markdownTwoItemList)]]);
      const rawMarkdownMismatch = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["please only change the test code"],
        },
      );
      assert.equal(rawMarkdownMismatch.remainingUnanchoredPriorPromptCount, 1);

      writeResumedEdgeSteps([
        [USER_INPUT, 3, encodeProtoLengthDelimited(1, Buffer.from(markdownTwoItemList))],
      ]);
      const wrappedMarkdownMismatch = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["please only change the test code"],
        },
      );
      assert.equal(wrappedMarkdownMismatch.remainingUnanchoredPriorPromptCount, 1);

      // Sequence alignment caches/budgets large protobuf USER_INPUT rows so multi-MiB prompts do
      // not block the event loop while still resolving a distinct final steer past a preceding 502.
      const largeAlignBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const largeProtoBlob = Buffer.alloc(2_000_000, 0x41);
      const largeProtoRows: Array<readonly [number, number, Uint8Array]> = [];
      const largeChainEntries = [
        {
          needle: "Rejected steer before large rows",
          settled: true,
          maybeRejected: true,
          confirmedAbsent: false,
        },
      ];
      for (let i = 0; i < 7; i += 1) {
        const promptText = `Large steer ${i}`;
        largeChainEntries.push({
          needle: promptText,
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        });
        largeProtoRows.push([
          USER_INPUT,
          3,
          Buffer.concat([
            encodeProtoLengthDelimited(1, Buffer.from(promptText)),
            encodeProtoLengthDelimited(2, largeProtoBlob),
          ]),
        ]);
      }
      largeChainEntries.push({
        needle: "Final distinct steer after large rows",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      });
      const largeChain = {
        anchorStartIndex: undefined,
        baseIndex: 0,
        entries: largeChainEntries,
      };
      const finalLargeSteerCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        largeAlignBase,
        {
          priorPromptCount: largeChainEntries.length - 1,
          promptCountBaseline: largeAlignBase,
          promptSequence: {
            chain: largeChain,
            targetIndex: largeChainEntries.length - 1,
          },
        },
      );
      writeResumedEdgeSteps([
        ...largeProtoRows,
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("Final distinct steer after large rows")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const largeAlignOutcome = yield* finalLargeSteerCheck(
        { stopReason: "end_turn" },
        { boundErrorToOwnUserInput: true },
      );
      assert.isUndefined(
        largeAlignOutcome,
        "alignment over large protobuf rows must still isolate the final steer from a preceding 502",
      );
      assert.isDefined(
        yield* finalLargeSteerCheck.ownUserInputIndex!(),
        "alignment over over-budget protobuf rows must still resolve the final distinct steer row",
      );

      // Ambiguous settled pairs (two identical rejected prompts that collectively inserted one
      // row) compact through a later uniquely aligned anchor so alignment remains active past
      // 128 steers while preserving frozen bounds for earlier watchers.
      const ambiguousGroupBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const dupRejected1 = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const dupRejected2 = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const anchorSteer3 = {
        needle: "Unique anchor steer 3",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const ambiguousGroupChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [dupRejected1, dupRejected2, anchorSteer3],
      };
      const dupWatcher1 = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        ambiguousGroupBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: ambiguousGroupBase,
          promptSequence: { chain: ambiguousGroupChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("Unique anchor steer 3")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // Push 130 distinct settled steers past the 128-entry cap, checking along the way so the
      // ambiguous pair compacts cleanly through the unique anchor.
      let steer4Check = dupWatcher1;
      let lastGroupCheck = dupWatcher1;
      for (let i = 4; i <= 133; i += 1) {
        const text = `Distinct group steer ${i}`;
        const entry = {
          needle: text,
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        };
        const targetIndex = ambiguousGroupChain.baseIndex + ambiguousGroupChain.entries.length;
        ambiguousGroupChain.entries.push(entry);
        lastGroupCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          resumedEdgeSessionId,
          ambiguousGroupBase,
          {
            priorPromptCount: targetIndex,
            promptCountBaseline: ambiguousGroupBase,
            promptSequence: { chain: ambiguousGroupChain, targetIndex },
          },
        );
        if (i === 4) steer4Check = lastGroupCheck;
        if (i === 133) {
          writeResumedEdgeSteps([
            [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
            [USER_INPUT, 3, Buffer.from(text)],
            [PLANNER_RESPONSE, 3, reply],
          ]);
        } else {
          writeResumedEdgeSteps([
            [USER_INPUT, 3, Buffer.from(text)],
            [PLANNER_RESPONSE, 3, reply],
          ]);
        }
      }
      assert.isBelow(
        ambiguousGroupChain.entries.length,
        128,
        "ambiguous settled prefix must compact through later unique anchors",
      );
      assert.isUndefined(
        yield* dupWatcher1.ownUserInputIndex!(),
        "compacted ambiguous earlier watcher must preserve unresolved ownership",
      );
      let dupWatcher1ExclusionIdx: number | undefined = undefined;
      assert.isUndefined(
        yield* dupWatcher1(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            stopBeforeUserInputAfter: () => steer4Check,
            onErrorExclusionIndex: (stepIndex) => {
              dupWatcher1ExclusionIdx = stepIndex;
            },
          },
        ),
        "compacted ambiguous earlier watcher must preserve its error exclusion boundary past the preceding 502",
      );
      assert.isDefined(
        dupWatcher1ExclusionIdx,
        "compacted ambiguous earlier watcher must still report its frozen errorExclusionIndex",
      );
      assert.isDefined(
        yield* lastGroupCheck.ownUserInputIndex!(),
        "steer #133 after a compacted ambiguous prefix must still resolve its own USER_INPUT",
      );
      assert.isUndefined(
        yield* lastGroupCheck({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
        "steer #133 must ignore the predecessor 502 instead of falling back to positional offsets",
      );

      // Unanchored resume matching caps decoded bytes and leaves over-budget rows conservatively
      // unproven instead of repeatedly decoding multi-MiB rows synchronously.
      const hugeTextField = Buffer.alloc(8_000_000, 0x42);
      const hugeUnanchoredProto = encodeProtoLengthDelimited(1, hugeTextField);
      writeResumedEdgeSteps(
        Array.from({ length: 7 }, () => [USER_INPUT, 3, hugeUnanchoredProto] as const),
      );
      const overBudgetUnanchoredCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 7,
          unanchoredPriorPromptTexts: Array.from({ length: 7 }, () => "continue"),
        },
      );
      assert.equal(
        overBudgetUnanchoredCheck.remainingUnanchoredPriorPromptCount,
        7,
        "over-budget unanchored rows without leading small text fields must remain conservatively unproven",
      );

      // Prefix extraction also bounds total and per-row SQLite BLOB source bytes even when rows
      // carry a small leading text field followed by a multi-MiB attachment.
      const singleOverRowBudgetProto = Buffer.concat([
        encodeProtoLengthDelimited(1, Buffer.from("continue")),
        encodeProtoLengthDelimited(2, Buffer.alloc(2_500_000, 0xff)),
      ]);
      writeResumedEdgeSteps([[USER_INPUT, 3, singleOverRowBudgetProto]]);
      const singleRowBudgetCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(
        singleRowBudgetCheck.remainingUnanchoredPriorPromptCount,
        1,
        "a single protobuf row above the prefix source-row cap must stay conservatively unproven",
      );

      const withinSingleRowProto = Buffer.concat([
        encodeProtoLengthDelimited(1, Buffer.from("continue")),
        encodeProtoLengthDelimited(2, Buffer.alloc(1_200_000, 0xff)),
      ]);
      writeResumedEdgeSteps(
        Array.from({ length: 3 }, () => [USER_INPUT, 3, withinSingleRowProto] as const),
      );
      const withinAggregatePrefixBudgetCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 3,
          unanchoredPriorPromptTexts: Array.from({ length: 3 }, () => "continue"),
        },
      );
      assert.equal(
        withinAggregatePrefixBudgetCheck.remainingUnanchoredPriorPromptCount,
        0,
        "rows within both per-row and aggregate prefix source budgets still match their leading text field",
      );

      writeResumedEdgeSteps(
        Array.from({ length: 4 }, () => [USER_INPUT, 3, withinSingleRowProto] as const),
      );
      const overAggregatePrefixBudgetCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 4,
          unanchoredPriorPromptTexts: Array.from({ length: 4 }, () => "continue"),
        },
      );
      assert.equal(
        overAggregatePrefixBudgetCheck.remainingUnanchoredPriorPromptCount,
        4,
        "rows exceeding the aggregate prefix source-byte budget must stop calling substr and remain unproven",
      );

      // Compacting a confirmed-absent upper bound alongside its inserted successor D must keep
      // the wake boundary pinned at D across repeated lookups instead of jumping forward to E.
      const serviceUnavailableError = Buffer.from(
        "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
      );
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const absentCompactBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const absentCompactChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "compact-b", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "compact-c", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "compact-d", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "compact-e", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const compactBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        absentCompactBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: absentCompactBase,
          promptSequence: { chain: absentCompactChain, targetIndex: 0 },
        },
      );
      const compactCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        absentCompactBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: absentCompactBase,
          promptSequence: { chain: absentCompactChain, targetIndex: 1 },
        },
      );
      const compactDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        absentCompactBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: absentCompactBase,
          promptSequence: { chain: absentCompactChain, targetIndex: 2 },
        },
      );
      const compactECheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        absentCompactBase,
        {
          priorPromptCount: 3,
          promptCountBaseline: absentCompactBase,
          promptSequence: { chain: absentCompactChain, targetIndex: 3 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("compact-b")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("compact-d")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("compact-e")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const absentCompactFallback = () => [compactCCheck, compactDCheck, compactECheck];
      assert.isUndefined(
        yield* compactBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: absentCompactFallback,
            boundErrorToOwnUserInput: true,
          },
        ),
        "first bounded lookup through absent C must stop at D and ignore D's 503",
      );
      assert.equal(
        absentCompactChain.baseIndex,
        3,
        "lookup #1 must compact B, absent C, and D so only E remains in chain.entries",
      );
      assert.isUndefined(
        yield* compactBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: absentCompactFallback,
            boundErrorToOwnUserInput: true,
          },
        ),
        "second bounded lookup after compaction must stay pinned at D and never read D's 503",
      );
      assert.isDefined(
        yield* compactBCheck.ownUserInputIndex!(0, {
          stopBeforeUserInputAfter: absentCompactFallback,
          requireUserInputUpperBound: true,
        }),
        "strict upper-bound lookup after compaction must still resolve B's own input strictly before D",
      );

      // A non-strict wake check with an ambiguous duplicate upper bound must clamp at the
      // earliest candidate row rather than reading unbounded into the active turn's 502.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const ambiguousDupWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const ambiguousDupWakeChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: false, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const ambiguousWakePrevCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        ambiguousDupWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: ambiguousDupWakeBase,
          promptSequence: { chain: ambiguousDupWakeChain, targetIndex: 0 },
        },
      );
      const ambiguousWakeActiveCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        ambiguousDupWakeBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: ambiguousDupWakeBase,
          promptSequence: { chain: ambiguousDupWakeChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
      ]);
      assert.isUndefined(
        yield* ambiguousWakePrevCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => ambiguousWakeActiveCheck,
          },
        ),
        "non-strict wake check must clamp before an ambiguous duplicate upper bound instead of consuming the active turn's 502",
      );
      // A genuine wake error strictly before the ambiguous duplicate row is still caught on a
      // non-strict check, while a strict check stays conservative and returns undefined.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const preAmbiguousWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const preAmbiguousWakeChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: false, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const preAmbiguousWakePrevCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        preAmbiguousWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: preAmbiguousWakeBase,
          promptSequence: { chain: preAmbiguousWakeChain, targetIndex: 0 },
        },
      );
      const preAmbiguousWakeActiveCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        preAmbiguousWakeBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: preAmbiguousWakeBase,
          promptSequence: { chain: preAmbiguousWakeChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      const preAmbiguousWakeOutcome = yield* preAmbiguousWakePrevCheck(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => preAmbiguousWakeActiveCheck,
        },
      );
      assert.isTrue(
        preAmbiguousWakeOutcome !== undefined &&
          preAmbiguousWakeOutcome !== "completed" &&
          preAmbiguousWakeOutcome !== "inconclusive" &&
          preAmbiguousWakeOutcome.failure.code === "502 Bad Gateway",
        "non-strict wake check must still catch a wake error strictly before the ambiguous duplicate row while excluding the 503 after it",
      );
      assert.isUndefined(
        yield* preAmbiguousWakePrevCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => preAmbiguousWakeActiveCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict upper-bound check must still treat an ambiguous duplicate upper bound as unresolved",
      );

      // A confirmed-absent sole strict upper bound in a short uncompacted chain (baseIndex === 0)
      // must still resolve its inserted successor positionally from the chain anchor.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const preCompactAbsentBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const preCompactAbsentChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "precompact-b", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "precompact-c", settled: true, maybeRejected: false, confirmedAbsent: true },
          { needle: "precompact-d", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const preCompactBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        preCompactAbsentBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: preCompactAbsentBase,
          promptSequence: { chain: preCompactAbsentChain, targetIndex: 0 },
        },
      );
      const preCompactCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        preCompactAbsentBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: preCompactAbsentBase,
          promptSequence: { chain: preCompactAbsentChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("precompact-b")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* preCompactBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => preCompactCCheck,
            requireUserInputUpperBound: true,
            reportProgress: true,
          },
        ),
        "strict check with sole confirmed-absent C must wait while successor D has not inserted yet",
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("precompact-d")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      assert.equal(
        preCompactAbsentChain.baseIndex,
        0,
        "short sequence must remain uncompacted (baseIndex === 0)",
      );
      assert.equal(
        yield* preCompactBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => preCompactCCheck,
            requireUserInputUpperBound: true,
            reportProgress: true,
          },
        ),
        "completed",
        "sole confirmed-absent upper bound before compaction must resolve successor D and exclude D's 503",
      );

      // An unsettled upper bound B must clamp a non-strict wake check before a later inserted
      // prompt C instead of reading unbounded into C's error and advancing wake state past C.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const unsettledBoundBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const unsettledBoundChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "wake-a", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "unsettled-b", settled: false, maybeRejected: false, confirmedAbsent: false },
          { needle: "inserted-c", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const unsettledWakeACheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        unsettledBoundBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: unsettledBoundBase,
          promptSequence: { chain: unsettledBoundChain, targetIndex: 0 },
        },
      );
      const unsettledUpperBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        unsettledBoundBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: unsettledBoundBase,
          promptSequence: { chain: unsettledBoundChain, targetIndex: 1 },
        },
      );
      const unsettledUpperCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        unsettledBoundBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: unsettledBoundBase,
          promptSequence: { chain: unsettledBoundChain, targetIndex: 2 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("wake-a")],
        [PLANNER_RESPONSE, 3, reply],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("inserted-c")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      const insertedCInputIdx = yield* unsettledUpperCCheck.ownUserInputIndex!();
      assert.isDefined(insertedCInputIdx);
      let unsettledObservedStepBound: number | undefined = undefined;
      const unsettledWakeOutcome = yield* unsettledWakeACheck(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => unsettledUpperBCheck,
          onStepBound: (stepIndex) => {
            unsettledObservedStepBound = stepIndex;
          },
        },
      );
      assert.isTrue(
        unsettledWakeOutcome !== undefined &&
          unsettledWakeOutcome !== "completed" &&
          unsettledWakeOutcome !== "inconclusive" &&
          unsettledWakeOutcome.failure.code === "502 Bad Gateway",
        "non-strict wake check with unsettled upper bound B must clamp at C's input and return A's 502 instead of C's 503",
      );
      if (
        unsettledWakeOutcome !== undefined &&
        unsettledWakeOutcome !== "completed" &&
        unsettledWakeOutcome !== "inconclusive"
      ) {
        assert.equal(
          unsettledObservedStepBound,
          unsettledWakeOutcome.evidenceId,
          "clamped non-strict wake check must not advance its step bound into or past C",
        );
      }
      assert.isBelow(
        unsettledObservedStepBound ?? Number.POSITIVE_INFINITY,
        insertedCInputIdx!,
        "observed wake step bound must stay strictly before C's USER_INPUT",
      );
      assert.isUndefined(
        yield* unsettledWakeACheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => unsettledUpperBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict upper-bound check must stay conservative while B is still unsettled",
      );

      // Compaction must preserve the earliest possible upper-bound candidate separately from an
      // ambiguous entry's own errorExclusionIndex so repeated wake reads never widen past a 503.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const widenCompactBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const widenCompactChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "widen-start", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "widen-x", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "widen-y", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "widen-x", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "widen-y", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "widen-anchor", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "widen-tail", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const widenStartCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        widenCompactBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: widenCompactBase,
          promptSequence: { chain: widenCompactChain, targetIndex: 0 },
        },
      );
      const widenY1Check = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        widenCompactBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: widenCompactBase,
          promptSequence: { chain: widenCompactChain, targetIndex: 2 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("widen-start")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("widen-x")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("widen-y")],
        [USER_INPUT, 3, Buffer.from("widen-anchor")],
        [USER_INPUT, 3, Buffer.from("widen-tail")],
      ]);
      assert.equal(
        yield* widenStartCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => widenY1Check,
            reportProgress: true,
          },
        ),
        "completed",
        "first non-strict read must clamp at widen-x before the 503",
      );
      assert.equal(
        widenCompactChain.baseIndex,
        6,
        "first read must compact start..anchor so y1 freezes its bounds",
      );
      assert.equal(
        yield* widenStartCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => widenY1Check,
            reportProgress: true,
          },
        ),
        "completed",
        "second read after compaction must keep clamping at widen-x instead of widening to widen-y and returning the 503",
      );
      const y1OwnExclusionIdx = yield* widenY1Check.errorExclusionIndex!();
      assert.isDefined(
        y1OwnExclusionIdx,
        "compacted y1 must still preserve its own errorExclusionIndex separately from upperBoundCandidateIndex",
      );

      // Reanchored upper bounds with extraCompletionPromptCount > 0 must align with the shifted
      // leading wildcard once subsequent-input proof exists, and refuse shifting without proof.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const reanchorWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const reanchorChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "reanchor-b", settled: false, maybeRejected: false, confirmedAbsent: false },
          { needle: "reanchor-c", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const reanchorBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        reanchorWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: reanchorWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: reanchorChain, targetIndex: 0 },
        },
      );
      reanchorBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("reanchor-b")],
        [USER_INPUT, 3, Buffer.from("reanchor-c")],
      ]);
      assert.isDefined(
        yield* reanchorBCheck.ownUserInputIndex!(),
        "reanchored B must resolve its own USER_INPUT with subsequent proof",
      );
      const reanchorStrictWake = yield* reanchorWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => reanchorBCheck,
          requireUserInputUpperBound: true,
        },
      );
      assert.isTrue(
        reanchorStrictWake !== undefined &&
          reanchorStrictWake !== "completed" &&
          reanchorStrictWake !== "inconclusive" &&
          reanchorStrictWake.failure.code === "502 Bad Gateway",
        "strict wake check bounded by reanchored B must catch delayed A's 502 instead of failing alignment",
      );
      const reanchorNonStrictWake = yield* reanchorWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => reanchorBCheck,
        },
      );
      assert.isTrue(
        reanchorNonStrictWake !== undefined &&
          reanchorNonStrictWake !== "completed" &&
          reanchorNonStrictWake !== "inconclusive" &&
          reanchorNonStrictWake.failure.code === "502 Bad Gateway",
        "non-strict wake check bounded by reanchored B must also catch delayed A's 502",
      );
      reanchorChain.entries[0]!.maybeRejected = true;
      reanchorChain.entries[0]!.settled = true;
      const reanchorPostRejectWake = yield* reanchorWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => reanchorBCheck,
          requireUserInputUpperBound: true,
        },
      );
      assert.isTrue(
        reanchorPostRejectWake !== undefined &&
          reanchorPostRejectWake !== "completed" &&
          reanchorPostRejectWake !== "inconclusive" &&
          reanchorPostRejectWake.failure.code === "502 Bad Gateway",
        "reanchored B must keep catching delayed A's 502 even after B settles as maybeRejected",
      );

      // Without subsequent-input proof, a reanchored duplicate upper bound must NOT accept the
      // shifted boundary and leak B's 503 into the prior wake.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const unprovedReanchorBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const unprovedReanchorChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: false, maybeRejected: false, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const unprovedReanchorBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        unprovedReanchorBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: unprovedReanchorBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: unprovedReanchorChain, targetIndex: 0 },
        },
      );
      unprovedReanchorBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("continue")],
      ]);
      assert.isUndefined(
        yield* unprovedReanchorBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => unprovedReanchorBCheck,
          },
        ),
        "reanchored upper bound without subsequent-input proof must stay at the unshifted boundary and ignore B's 503",
      );

      // A rejected prompt must not widen a prior wake's upper bound by accepting a shifted skip
      // when the unshifted alignment already explains the rows.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const noWidenRejectWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const noWidenRejectChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "shift-b", settled: false, maybeRejected: false, confirmedAbsent: false },
          { needle: "shift-c", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const noWidenRejectBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        noWidenRejectWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: noWidenRejectWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: noWidenRejectChain, targetIndex: 0 },
        },
      );
      noWidenRejectBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("shift-b")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("shift-c")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* noWidenRejectWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => noWidenRejectBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict prior wake must exclude B's 502 before B settles as maybeRejected",
      );
      noWidenRejectChain.entries[0]!.maybeRejected = true;
      noWidenRejectChain.entries[0]!.settled = true;
      assert.isUndefined(
        yield* noWidenRejectWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => noWidenRejectBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict prior wake must not widen past B's 502 after B settles as maybeRejected",
      );
      assert.isUndefined(
        yield* noWidenRejectWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => noWidenRejectBCheck,
          },
        ),
        "non-strict prior wake must not widen past B's 502 after B settles as maybeRejected",
      );
      assert.equal(
        failureOf(
          yield* noWidenRejectBCheck(
            { stopReason: "end_turn" },
            { boundErrorToOwnUserInput: true },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "B must still own its own 502 after settling as maybeRejected",
      );

      // Ambiguous duplicate prompts under extraCompletionPromptCount > 0 must preserve the shifted
      // alignment's errorExclusionIndex so an earlier delayed prompt's 502 is excluded while
      // completion ownership remains conservative.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const shiftedDupBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const shiftedDupChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const shiftedDupCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        shiftedDupBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: shiftedDupBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: shiftedDupChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("historical-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* shiftedDupCCheck.ownUserInputIndex!(),
        "ambiguous duplicate C must keep ownUserInputIndex undefined",
      );
      assert.isDefined(
        yield* shiftedDupCCheck.errorExclusionIndex!(),
        "ambiguous duplicate C must preserve shifted errorExclusionIndex",
      );
      assert.isUndefined(
        yield* shiftedDupCCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "ambiguous duplicate C must exclude delayed A's 502 without falsely completing",
      );

      // When shifted alignment fails under extraCompletionPromptCount > 0, keep a valid base
      // alignment instead of reverting to positional offsets that assume a rejected prompt inserted.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const baseFallbackBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const baseFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "distinct-b", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "distinct-c", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "distinct-d", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const baseFallbackDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        baseFallbackBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: baseFallbackBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: baseFallbackChain, targetIndex: 2 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("distinct-c")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("distinct-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isDefined(
        yield* baseFallbackDCheck.ownUserInputIndex!(),
        "D must resolve its own row from base alignment when shifted alignment fails",
      );
      assert.equal(
        yield* baseFallbackDCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "completed",
        "D must ignore C's 502 instead of falling back to positional offsets",
      );

      // Partial delays across multiple matched prompts (extraCompletionPromptCount > 1, only a
      // subset delayed) must align at intermediate wildcard counts for both own checks and bounds.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const partialDelayWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const partialDelayChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "fix tests", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "update docs", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const partialDelayBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        partialDelayWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: partialDelayWakeBase,
          extraCompletionPromptCount: 2,
          promptSequence: { chain: partialDelayChain, targetIndex: 0 },
        },
      );
      partialDelayBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("fix tests")],
        [USER_INPUT, 3, Buffer.from("update docs")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      for (const maybeRejectedC of [false, true]) {
        partialDelayChain.entries[1]!.maybeRejected = maybeRejectedC;
        assert.isDefined(
          yield* partialDelayBCheck.ownUserInputIndex!(),
          `partial delay B must resolve its own row (C.maybeRejected=${String(maybeRejectedC)})`,
        );
        assert.isUndefined(
          yield* partialDelayBCheck({ stopReason: "end_turn" }, { boundErrorToOwnUserInput: true }),
          `partial delay B must ignore the delayed prompt's 502 (C.maybeRejected=${String(maybeRejectedC)})`,
        );
        assert.equal(
          failureOf(
            yield* partialDelayWakeBase(
              { stopReason: "end_turn" },
              {
                stopBeforeUserInputAfter: () => partialDelayBCheck,
                requireUserInputUpperBound: true,
              },
            ),
          )?.failure.code,
          "502 Bad Gateway",
          `strict wake bounded by partial delay B must catch the 502 (C.maybeRejected=${String(maybeRejectedC)})`,
        );
        assert.equal(
          failureOf(
            yield* partialDelayWakeBase(
              { stopReason: "end_turn" },
              {
                stopBeforeUserInputAfter: () => partialDelayBCheck,
              },
            ),
          )?.failure.code,
          "502 Bad Gateway",
          `non-strict wake bounded by partial delay B must catch the 502 (C.maybeRejected=${String(maybeRejectedC)})`,
        );
      }

      // P1: A later uninserted steer must not invalidate ownership already pinned by
      // freezeResolvedBeforeDispatch on an ambiguous duplicate chain.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const pinnedSteerWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const pinnedSteerChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const pinnedSteerBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        pinnedSteerWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: pinnedSteerWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: pinnedSteerChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const pinnedBIdxBeforeSteerC = yield* pinnedSteerBCheck.ownUserInputIndex!();
      assert.isDefined(pinnedBIdxBeforeSteerC, "B must resolve its own row before C dispatches");
      yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        pinnedSteerBCheck,
        {
          priorPromptCount: 1,
          promptCountBaseline: pinnedSteerBCheck,
          extraCompletionPromptCount: 1,
          freezeBaselines: [pinnedSteerBCheck],
          promptSequence: { chain: pinnedSteerChain, targetIndex: 1 },
        },
      );
      pinnedSteerChain.entries.push({
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      });
      pinnedSteerBCheck.noteSubsequentPrompt!();
      assert.equal(
        yield* pinnedSteerBCheck.ownUserInputIndex!(),
        pinnedBIdxBeforeSteerC,
        "later uninserted steer C must not move pinned B backward onto delayed A",
      );
      assert.equal(
        yield* pinnedSteerBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "completed",
        "pinned B must keep ignoring delayed A's 502 after C dispatches without inserting",
      );
      assert.equal(
        failureOf(
          yield* pinnedSteerWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => pinnedSteerBCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake bounded by pinned B must keep catching delayed A's 502",
      );
      assert.equal(
        failureOf(
          yield* pinnedSteerWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => pinnedSteerBCheck,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "non-strict wake bounded by pinned B must keep catching delayed A's 502",
      );

      // P1: Intermediate shifted alignments must not promote ambiguous duplicates to exact
      // ownership while a higher viable shift still leaves the prompt uncommitted.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const intermediateDupBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const intermediateDupChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const intermediateDupCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        intermediateDupBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: intermediateDupBase,
          extraCompletionPromptCount: 2,
          promptSequence: { chain: intermediateDupChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-a1")],
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, RETIRED_QUOTA_ERROR],
      ]);
      assert.isUndefined(
        yield* intermediateDupCCheck.ownUserInputIndex!(),
        "ambiguous duplicate C under E=2 must not claim exact ownership while w=2 is still viable",
      );
      assert.isDefined(
        yield* intermediateDupCCheck.errorExclusionIndex!(),
        "ambiguous duplicate C under E=2 must still preserve its exclusion boundary",
      );
      const intermediateDupRawRefusal = yield* intermediateDupCCheck(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      const intermediateDupRefusal = failureOf(intermediateDupRawRefusal);
      assert.isDefined(intermediateDupRefusal, "typed refusal must still fail generically");
      assert.equal(
        intermediateDupRefusal!.failure.code,
        "QUOTA_EXHAUSTED",
        "unowned refusal must fall back to QUOTA_EXHAUSTED rather than inheriting B's RESOURCE_EXHAUSTED code",
      );
      assert.isUndefined(
        intermediateDupRefusal!.failure.resetAt,
        "unowned refusal must not inherit B's quota reset timestamp",
      );
      assert.isUndefined(
        intermediateDupRawRefusal !== undefined &&
          intermediateDupRawRefusal !== "completed" &&
          intermediateDupRawRefusal !== "inconclusive"
          ? intermediateDupRawRefusal.evidenceId
          : undefined,
        "unowned refusal must not attach B's 429 evidenceId",
      );
      assert.isUndefined(
        yield* intermediateDupBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => intermediateDupCCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict wake bounded by ambiguous duplicate C under E=2 must remain conservative",
      );

      // P1: When a frozen rejected upper bound resolves as unresolved, a later fallback bound C
      // must still clamp the non-strict wake read so C's error is never consumed.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenFallbackWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenFallbackBChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        frozenAtReanchor: true,
        entries: [
          {
            needle: "frozen-rejected-b",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
        ],
      };
      const frozenFallbackBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenFallbackWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: frozenFallbackWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenFallbackBChain, targetIndex: 0 },
        },
      );
      frozenFallbackBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-a-frozen")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
      ]);
      const frozenFallbackCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "fresh-turn-c", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const frozenFallbackCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      frozenFallbackCCheck.attachPromptSequence!({
        chain: frozenFallbackCChain,
        targetEntry: frozenFallbackCChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("fresh-turn-c")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      const freshCIdx = yield* frozenFallbackCCheck.ownUserInputIndex!();
      assert.isDefined(freshCIdx, "fresh fallback C must resolve its own row");
      let frozenFallbackStepBound: number | undefined = undefined;
      const frozenFallbackOutcome = yield* frozenFallbackWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => [frozenFallbackBCheck, frozenFallbackCCheck],
          onStepBound: (idx) => {
            frozenFallbackStepBound = idx;
          },
        },
      );
      assert.equal(
        failureOf(frozenFallbackOutcome)?.failure.code,
        "502 Bad Gateway",
        "non-strict wake with [unresolved frozen B, proven C] must clamp at C and return delayed A's 502 instead of C's 503",
      );
      assert.isBelow(
        frozenFallbackStepBound ?? Number.POSITIVE_INFINITY,
        freshCIdx!,
        "non-strict wake step bound must stay strictly before fallback C's USER_INPUT",
      );

      // P2: A zero-row frozen w=0 alignment returning unresolved must not defeat a proven
      // shifted absent-successor bound (w=1) for strict wake checks.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const zeroPrefixWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const zeroPrefixChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        frozenAtReanchor: true,
        entries: [
          { needle: "zero-b", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "zero-c", settled: true, maybeRejected: true, confirmedAbsent: false },
        ],
      };
      const zeroPrefixBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        zeroPrefixWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: zeroPrefixWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: zeroPrefixChain, targetIndex: 0 },
        },
      );
      zeroPrefixBCheck.noteSubsequentPrompt!();
      zeroPrefixBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-a-zero")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("zero-c")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("zero-d")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      assert.equal(
        failureOf(
          yield* zeroPrefixWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => zeroPrefixBCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake must accept proven shifted absent-successor C over zero-row unresolved w=0",
      );
      assert.equal(
        failureOf(
          yield* zeroPrefixWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => zeroPrefixBCheck,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "non-strict wake must also catch delayed A's 502 and exclude D's 503",
      );

      // P2: A successor proven skipped across all viable alignments must not consume a proof row,
      // while a successor still present under w=0 must never grant false shift proof.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const skippedSuccessorWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const skippedSuccessorChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "skip-proof-b", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "skip-proof-c", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "skip-proof-d", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const skippedSuccessorBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        skippedSuccessorWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: skippedSuccessorWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: skippedSuccessorChain, targetIndex: 0 },
        },
      );
      skippedSuccessorBCheck.noteSubsequentPrompt!();
      skippedSuccessorBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-a-skip")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("skip-proof-b")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("skip-proof-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* skippedSuccessorBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "completed",
        "B must gain completion proof once distinct D proves rejected C was skipped",
      );
      assert.equal(
        failureOf(
          yield* skippedSuccessorWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => skippedSuccessorBCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake bounded by B must catch delayed A's 502 once distinct D proves C was skipped",
      );

      // Anti-exploitation twin: when w=0 still matches [same, same, d], w=1 must not claim C is
      // skipped and falsely shift B past its own 502.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const presentSuccessorWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const presentSuccessorChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "same-prompt", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "same-prompt", settled: true, maybeRejected: true, confirmedAbsent: false },
          {
            needle: "distinct-tail-d",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      const presentSuccessorBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        presentSuccessorWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: presentSuccessorWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: presentSuccessorChain, targetIndex: 0 },
        },
      );
      presentSuccessorBCheck.noteSubsequentPrompt!();
      presentSuccessorBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("same-prompt")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("same-prompt")],
        [USER_INPUT, 3, Buffer.from("distinct-tail-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* presentSuccessorWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => presentSuccessorBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict wake must not treat C as skipped when w=0 still places C on the second same-prompt row",
      );
      assert.equal(
        failureOf(
          yield* presentSuccessorBCheck(
            { stopReason: "end_turn" },
            { boundErrorToOwnUserInput: true },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "B must retain its own 502 when w=0 still explains C as present",
      );

      // P2: Clean chains with extraCompletionPromptCount > 0 must compact proven prefixes and
      // keep resolving cleanly past the 128-entry alignment cap.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const longDelayedAnchorBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const longDelayedChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [] as Array<{
          readonly needle: string;
          settled: boolean;
          maybeRejected: boolean;
          confirmedAbsent: boolean;
        }>,
      };
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("delayed-long-a")]]);
      let finalLongDelayedCheck:
        | Effect.Success<ReturnType<typeof watchAntigravityPromptOutcome>>
        | undefined;
      for (let i = 0; i < 130; i += 1) {
        const needle = `long-delayed-steer-${i}`;
        const targetIndex = longDelayedChain.baseIndex + longDelayedChain.entries.length;
        const steerCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          resumedEdgeSessionId,
          longDelayedAnchorBase,
          {
            priorPromptCount: i,
            promptCountBaseline: longDelayedAnchorBase,
            extraCompletionPromptCount: 1,
            ...(longDelayedChain.entries.length > 0 || longDelayedChain.baseIndex > 0
              ? { promptSequence: { chain: longDelayedChain, targetIndex } }
              : {}),
          },
        );
        const entry = {
          needle,
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        };
        longDelayedChain.entries.push(entry);
        steerCheck.attachPromptSequence!({
          chain: longDelayedChain,
          targetEntry: entry,
          targetIndex,
          extraCompletionPromptCount: 1,
        });
        if (i === 129) {
          writeResumedEdgeSteps([[ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR]]);
        }
        writeResumedEdgeSteps([
          [USER_INPUT, 3, Buffer.from(needle)],
          [PLANNER_RESPONSE, 3, reply],
        ]);
        finalLongDelayedCheck = steerCheck;
      }
      assert.isAbove(
        longDelayedChain.baseIndex,
        0,
        "clean chain with E=1 must compact proven prefix before hitting the 128-entry cap",
      );
      assert.isBelow(
        longDelayedChain.entries.length,
        128,
        "compacted clean chain must stay bounded below MAX_PROMPT_SEQUENCE_ALIGNMENT_ENTRIES",
      );
      assert.isDefined(
        yield* finalLongDelayedCheck!.ownUserInputIndex!(),
        "130th clean steer under E=1 must still resolve its own USER_INPUT index",
      );
      assert.equal(
        yield* finalLongDelayedCheck!(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "completed",
        "130th clean steer under E=1 must ignore the preceding 502 and complete cleanly",
      );

      // Identical clean steers under E=1 with historical A (w=0, unprovable by count) must also
      // keep resolving cleanly past 128 entries via exact positional fallback.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const longIdenticalAnchorBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const longIdenticalChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [] as Array<{
          readonly needle: string;
          settled: boolean;
          maybeRejected: boolean;
          confirmedAbsent: boolean;
        }>,
      };
      let finalLongIdenticalCheck:
        | Effect.Success<ReturnType<typeof watchAntigravityPromptOutcome>>
        | undefined;
      for (let i = 0; i < 130; i += 1) {
        const targetIndex = longIdenticalChain.baseIndex + longIdenticalChain.entries.length;
        const steerCheck = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          resumedEdgeSessionId,
          longIdenticalAnchorBase,
          {
            priorPromptCount: i,
            promptCountBaseline: longIdenticalAnchorBase,
            extraCompletionPromptCount: 1,
            ...(longIdenticalChain.entries.length > 0 || longIdenticalChain.baseIndex > 0
              ? { promptSequence: { chain: longIdenticalChain, targetIndex } }
              : {}),
          },
        );
        const entry = {
          needle: "continue",
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        };
        longIdenticalChain.entries.push(entry);
        steerCheck.attachPromptSequence!({
          chain: longIdenticalChain,
          targetEntry: entry,
          targetIndex,
          extraCompletionPromptCount: 1,
        });
        if (i === 129) {
          writeResumedEdgeSteps([[ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR]]);
        }
        writeResumedEdgeSteps([
          [USER_INPUT, 3, Buffer.from("continue")],
          [PLANNER_RESPONSE, 3, reply],
        ]);
        finalLongIdenticalCheck = steerCheck;
      }
      assert.isDefined(
        yield* finalLongIdenticalCheck!.ownUserInputIndex!(),
        "130th identical clean steer under E=1 must still resolve via clean positional fallback",
      );
      assert.isUndefined(
        yield* finalLongIdenticalCheck!(
          { stopReason: "end_turn" },
          { boundErrorToOwnUserInput: true },
        ),
        "130th identical clean steer under E=1 must still exclude the preceding 502",
      );

      // P1: A shifted absence (w=2) must not override an intervening viable boundary (w=1) when
      // w=0 is unresolved on a frozen E=2 chain.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const interveningBoundWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const interveningBoundChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        frozenAtReanchor: true,
        entries: [
          { needle: "e2-intervene-b", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "e2-intervene-c", settled: true, maybeRejected: true, confirmedAbsent: false },
        ],
      };
      const interveningBoundBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        interveningBoundWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: interveningBoundWakeBase,
          extraCompletionPromptCount: 2,
          promptSequence: { chain: interveningBoundChain, targetIndex: 0 },
        },
      );
      interveningBoundBCheck.noteSubsequentPrompt!();
      interveningBoundBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-e2-intervene-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("e2-intervene-b")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("e2-intervene-c")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("e2-intervene-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        failureOf(
          yield* interveningBoundWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => interveningBoundBCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake must stop at intervening w=1 boundary B and return A's 502 instead of B's 503",
      );
      assert.equal(
        failureOf(
          yield* interveningBoundWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => interveningBoundBCheck,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "non-strict wake must also stop at intervening w=1 boundary B and return A's 502",
      );

      // P1: A fallback steer reusing B's pinned baseline via offsetDelta=1 must respect B's
      // pinned row as a strict lower bound and never claim B's row or inherit B's late 429.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const pinnedFallbackWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const pinnedFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const pinnedFallbackBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        pinnedFallbackWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: pinnedFallbackWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: pinnedFallbackChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("continue")],
      ]);
      const pinnedFallbackBIdx = yield* pinnedFallbackBCheck.ownUserInputIndex!();
      assert.isDefined(pinnedFallbackBIdx, "B must pin its own row before fallback steer C joins");
      const pinnedFallbackEntryC = {
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      pinnedFallbackChain.entries.push(pinnedFallbackEntryC);
      pinnedFallbackBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[ERROR_MESSAGE, 3, RETIRED_QUOTA_ERROR]]);
      assert.isUndefined(
        yield* pinnedFallbackBCheck.ownUserInputIndex!(1, {
          targetSequenceEntry: pinnedFallbackEntryC,
        }),
        "uninserted fallback steer C must not claim predecessor B's pinned row",
      );
      const pinnedFallbackRawRefusal = yield* pinnedFallbackBCheck(
        { stopReason: "refusal" },
        {
          boundErrorToOwnUserInput: true,
          userInputOffsetDelta: 1,
          targetSequenceEntry: pinnedFallbackEntryC,
        },
      );
      const pinnedFallbackRefusal = failureOf(pinnedFallbackRawRefusal);
      assert.isDefined(pinnedFallbackRefusal, "fallback steer refusal must still fail generically");
      assert.equal(
        pinnedFallbackRefusal!.failure.code,
        "QUOTA_EXHAUSTED",
        "uninserted fallback steer refusal must not inherit B's RESOURCE_EXHAUSTED code",
      );
      assert.isUndefined(
        pinnedFallbackRefusal!.failure.resetAt,
        "uninserted fallback steer refusal must not inherit B's quota reset timestamp",
      );
      assert.isUndefined(
        pinnedFallbackRawRefusal !== undefined &&
          pinnedFallbackRawRefusal !== "completed" &&
          pinnedFallbackRawRefusal !== "inconclusive"
          ? pinnedFallbackRawRefusal.evidenceId
          : undefined,
        "uninserted fallback steer refusal must not attach B's late 429 evidenceId",
      );
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      const pinnedFallbackCIdx = yield* pinnedFallbackBCheck.ownUserInputIndex!(1, {
        targetSequenceEntry: pinnedFallbackEntryC,
      });
      assert.isDefined(
        pinnedFallbackCIdx,
        "fallback steer C must resolve once its own row commits",
      );
      assert.isAbove(
        pinnedFallbackCIdx!,
        pinnedFallbackBIdx!,
        "fallback steer C's row must be strictly greater than B's pinned row",
      );

      // P2: Compaction on a 16-entry chain must not mutate chain.entries before hasAbsentProof
      // computes skipped successors, so first and repeat strict wake reads return identical results.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const compactProofWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const compactProofChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "cmp16-b", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "cmp16-c", settled: true, maybeRejected: false, confirmedAbsent: false },
          { needle: "cmp16-d", settled: true, maybeRejected: true, confirmedAbsent: false },
          ...Array.from({ length: 13 }, (_, idx) => ({
            needle: `cmp16-e-${idx}`,
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          })),
        ],
      };
      const compactProofBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactProofWakeBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: compactProofWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: compactProofChain, targetIndex: 0 },
        },
      );
      for (let i = 0; i < 15; i += 1) {
        compactProofBCheck.noteSubsequentPrompt!();
      }
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-cmp16-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("cmp16-c")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        ...Array.from(
          { length: 12 },
          (_, idx) => [USER_INPUT, 3, Buffer.from(`cmp16-e-${idx}`)] as [number, number, Buffer],
        ),
      ]);
      assert.isUndefined(
        yield* compactProofWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => compactProofBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "first strict wake read with only 12/13 trailing rows must stay conservative",
      );
      assert.equal(
        compactProofChain.baseIndex,
        0,
        "incomplete proof must not compact the chain prematurely",
      );
      assert.isUndefined(
        yield* compactProofWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => compactProofBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "repeat strict wake read with only 12/13 trailing rows must stay identical (undefined)",
      );
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("cmp16-e-12")]]);
      const compactProofFirstRead = yield* compactProofWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => compactProofBCheck,
          requireUserInputUpperBound: true,
        },
      );
      assert.equal(
        failureOf(compactProofFirstRead)?.failure.code,
        "502 Bad Gateway",
        "first strict wake read once 13/13 trailing rows arrive must prove D skipped before compacting and return A's 502 immediately",
      );
      assert.isAbove(
        compactProofChain.baseIndex,
        0,
        "proven 16-entry strict wake read must still compact the proven prefix",
      );
      const compactProofRepeatRead = yield* compactProofWakeBase(
        { stopReason: "end_turn" },
        {
          stopBeforeUserInputAfter: () => compactProofBCheck,
          requireUserInputUpperBound: true,
        },
      );
      assert.equal(
        failureOf(compactProofRepeatRead)?.failure.code,
        "502 Bad Gateway",
        "repeat strict wake read after compaction must return the same 502 Bad Gateway",
      );

      // P1: Bounding an uninserted fallback steer C before next ordinary prompt D must preserve
      // predecessor B's pinned row as C's errorExclusionIndex instead of reopening A's 502.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const pinnedBoundedFallbackBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const pinnedBoundedFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const pinnedBoundedFallbackBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        pinnedBoundedFallbackBase,
        {
          priorPromptCount: 0,
          promptCountBaseline: pinnedBoundedFallbackBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: pinnedBoundedFallbackChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
      ]);
      const pinnedBoundedBIdx = yield* pinnedBoundedFallbackBCheck.ownUserInputIndex!();
      assert.isDefined(pinnedBoundedBIdx, "B must pin its own row before C and D");
      const pinnedBoundedEntryC = {
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      pinnedBoundedFallbackChain.entries.push(pinnedBoundedEntryC);
      pinnedBoundedFallbackBCheck.noteSubsequentPrompt!();
      const pinnedBoundedDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const pinnedBoundedDChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      pinnedBoundedDCheck.attachPromptSequence!({
        chain: pinnedBoundedDChain,
        targetEntry: pinnedBoundedDChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      pinnedBoundedFallbackBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      assert.equal(
        yield* pinnedBoundedFallbackBCheck.errorExclusionIndex!(1, {
          targetSequenceEntry: pinnedBoundedEntryC,
          stopBeforeUserInputAfter: () => pinnedBoundedDCheck,
        }),
        pinnedBoundedBIdx,
        "bounded fallback steer C must preserve predecessor B's pinned row as errorExclusionIndex after D removes row 5",
      );
      assert.isUndefined(
        yield* pinnedBoundedFallbackBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: pinnedBoundedEntryC,
            stopBeforeUserInputAfter: () => pinnedBoundedDCheck,
          },
        ),
        "bounding uninserted fallback steer C before D must not report delayed A's 502",
      );

      // P1: A frozen chain with a skipped duplicate must not claim reanchored turn C's duplicate
      // input, preserving B's earlier boundary for both prior wakes and bounded checks on B.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenDupWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenDupChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        frozenAtReanchor: true,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const frozenDupBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenDupWakeBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: frozenDupWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenDupChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-frozen-dup")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
      ]);
      const frozenDupCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenDupCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      frozenDupCCheck.attachPromptSequence!({
        chain: frozenDupCChain,
        targetEntry: frozenDupCChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      frozenDupBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      const frozenDupBIdx = yield* frozenDupBCheck.ownUserInputIndex!();
      const frozenDupCIdx = yield* frozenDupCCheck.ownUserInputIndex!();
      assert.isDefined(frozenDupBIdx, "frozen B must resolve its own earlier row");
      assert.isDefined(frozenDupCIdx, "reanchored C must resolve its own row");
      assert.isBelow(
        frozenDupBIdx!,
        frozenDupCIdx!,
        "frozen B must not claim reanchored C's duplicate row",
      );
      assert.equal(
        failureOf(
          yield* frozenDupWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => frozenDupBCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake bounded by frozen B must stop at B's earlier row and return X's 502 instead of B's 503",
      );
      assert.equal(
        failureOf(
          yield* frozenDupWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => frozenDupBCheck,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "non-strict wake bounded by frozen B must also stop at B's earlier row and return X's 502 instead of B's 503",
      );

      // Successful-B twin: bounding successful frozen B before reanchored C must exclude X's 502
      // and report B completed.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenDupOkBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenDupOkChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        frozenAtReanchor: true,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const frozenDupOkBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenDupOkBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: frozenDupOkBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenDupOkChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-frozen-dup-ok")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const frozenDupOkCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenDupOkCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      frozenDupOkCCheck.attachPromptSequence!({
        chain: frozenDupOkCChain,
        targetEntry: frozenDupOkCChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      frozenDupOkBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      assert.equal(
        yield* frozenDupOkBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
            stopBeforeUserInputAfter: () => frozenDupOkCCheck,
          },
        ),
        "completed",
        "bounding successful frozen B before reanchored C must exclude X's 502 and complete cleanly",
      );

      // P1: Fallback steers must preserve predecessor B's compacted resolvedRowIndex as their
      // errorExclusionIndex when B.resolvedBeforeLaterPrompt was never populated.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const compactFallbackBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const compactFallbackEntryA = {
        needle: "compact-fallback-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactFallbackEntryB = {
        needle: "compact-fallback-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactFallbackEntryC = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const compactFallbackEntryD = {
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [compactFallbackEntryA, compactFallbackEntryB, compactFallbackEntryC],
      };
      const compactFallbackBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactFallbackBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: compactFallbackBase,
          promptSequence: { chain: compactFallbackChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("compact-fallback-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("compact-fallback-b")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // Capturing D compacts A and B (setting B.resolvedRowIndex while B.resolvedBeforeLaterPrompt stays unset).
      const compactFallbackDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactFallbackBase,
        {
          priorPromptCount: 3,
          promptCountBaseline: compactFallbackBase,
          promptSequence: { chain: compactFallbackChain, targetIndex: 3 },
        },
      );
      assert.equal(compactFallbackChain.baseIndex, 2, "capturing D must compact settled A and B");
      compactFallbackChain.entries.push(compactFallbackEntryD);
      compactFallbackDCheck.attachPromptSequence!({
        chain: compactFallbackChain,
        targetEntry: compactFallbackEntryD,
        targetIndex: 3,
      });
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      const compactFallbackBIdx = yield* compactFallbackBCheck.ownUserInputIndex!();
      assert.isDefined(compactFallbackBIdx, "compacted B must resolve its own compacted row");
      assert.equal(
        yield* compactFallbackBCheck.errorExclusionIndex!(1, {
          targetSequenceEntry: compactFallbackEntryC,
          stopBeforeUserInputAfter: () => compactFallbackDCheck,
        }),
        compactFallbackBIdx,
        "fallback steer C must preserve predecessor B's compacted row as errorExclusionIndex after D removes row 5",
      );
      assert.isUndefined(
        yield* compactFallbackBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: compactFallbackEntryC,
            stopBeforeUserInputAfter: () => compactFallbackDCheck,
          },
        ),
        "bounded uninserted fallback steer C must not report delayed A's 502 after B is compacted",
      );
      compactFallbackEntryC.confirmedAbsent = true;
      assert.equal(
        yield* compactFallbackBCheck.errorExclusionIndex!(1, {
          targetSequenceEntry: compactFallbackEntryC,
          stopBeforeUserInputAfter: () => compactFallbackDCheck,
          requireUserInputUpperBound: true,
        }),
        compactFallbackBIdx,
        "confirmedAbsent fallback steer C must still preserve predecessor B's compacted error boundary",
      );
      assert.isUndefined(
        yield* compactFallbackBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: compactFallbackEntryC,
            stopBeforeUserInputAfter: () => compactFallbackDCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict bounded check on confirmedAbsent fallback steer C must not report delayed A's 502",
      );

      // P1: Reanchoring and freezing a settled chain with E=1 and duplicate text must not let B
      // slide backward onto A's earlier duplicate row and report A's 503.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenSlideBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenSlideChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const frozenSlideBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenSlideBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: frozenSlideBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenSlideChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-frozen-slide")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // Reanchor C without pre-reading B or passing freezeBaselines: frozenAtStepIndex alone must pin B.
      const frozenSlideCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenSlideCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
        ],
      };
      frozenSlideCCheck.attachPromptSequence!({
        chain: frozenSlideCChain,
        targetEntry: frozenSlideCChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: frozenSlideChain,
      });
      frozenSlideBCheck.noteSubsequentPrompt!();
      const frozenSlideBIdxBeforeC = yield* frozenSlideBCheck.ownUserInputIndex!();
      assert.isDefined(frozenSlideBIdxBeforeC, "frozen B must keep its own row before C inserts");
      assert.equal(
        yield* frozenSlideBCheck(
          { stopReason: "end_turn" },
          { retired: true, boundErrorToOwnUserInput: true, requireUserInputBeforeComplete: true },
        ),
        "completed",
        "reanchoring C before C inserts must not move B onto A's row or report A's 503",
      );
      // C rejects without inserting, and D inserts duplicate "continue": B must still keep its row.
      frozenSlideBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      assert.equal(
        yield* frozenSlideBCheck.ownUserInputIndex!(),
        frozenSlideBIdxBeforeC,
        "subsequent duplicate D must not move frozen B off its pre-reanchor row",
      );
      assert.equal(
        yield* frozenSlideBCheck(
          { stopReason: "end_turn" },
          {
            reportProgress: true,
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
          },
        ),
        "completed",
        "progress check on frozen B must still complete cleanly after D inserts a duplicate prompt",
      );
      assert.isUndefined(
        yield* frozenSlideBCheck(
          { stopReason: "end_turn" },
          { boundErrorToOwnUserInput: true, requireUserInputBeforeComplete: true },
        ),
        "check on frozen B after D inserts a duplicate prompt must not report A's 503",
      );

      // Same scenario verified via freezeBaselines alone (even without freezePriorChain).
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenPinBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenPinChain: {
        anchorStartIndex: number | undefined;
        baseIndex: number;
        frozenAtReanchor?: boolean;
        entries: Array<{
          readonly needle: string;
          settled: boolean;
          maybeRejected: boolean;
          confirmedAbsent: boolean;
        }>;
      } = {
        anchorStartIndex: undefined,
        baseIndex: 0,
        entries: [
          { needle: "continue", settled: true, maybeRejected: true, confirmedAbsent: false },
          { needle: "continue", settled: true, maybeRejected: false, confirmedAbsent: false },
        ],
      };
      const frozenPinBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenPinBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: frozenPinBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenPinChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-frozen-pin")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, serviceUnavailableError],
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      yield* watchAntigravityPromptOutcome(profileDirectory, resumedEdgeSessionId, undefined, {
        freezeBaselines: [frozenPinBCheck],
      });
      frozenPinChain.frozenAtReanchor = true;
      frozenPinBCheck.noteSubsequentPrompt!();
      assert.equal(
        yield* frozenPinBCheck(
          { stopReason: "end_turn" },
          { retired: true, boundErrorToOwnUserInput: true, requireUserInputBeforeComplete: true },
        ),
        "completed",
        "freezeBaselines must pre-pin settled maybeRejected chains before later dispatch freezes them",
      );

      // P2: Baseline capture must not compact a 16+ entry sequence with E>0 when 2+ trailing
      // entries (E11 and E12) are missing.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const twoMissingBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const twoMissingEntries = [
        { needle: "two-missing-b", settled: true, maybeRejected: true, confirmedAbsent: false },
        { needle: "two-missing-c", settled: true, maybeRejected: false, confirmedAbsent: false },
        { needle: "two-missing-d", settled: true, maybeRejected: true, confirmedAbsent: false },
        ...Array.from({ length: 13 }, (_, idx) => ({
          needle: `two-missing-e-${idx}`,
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        })),
      ];
      const twoMissingChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: twoMissingEntries,
      };
      const twoMissingE12Check = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        twoMissingBase,
        {
          priorPromptCount: 15,
          promptCountBaseline: twoMissingBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: twoMissingChain, targetIndex: 15 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-two-missing")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("two-missing-b")],
        [USER_INPUT, 3, Buffer.from("two-missing-c")],
        ...Array.from(
          { length: 11 },
          (_, idx) => [USER_INPUT, 3, Buffer.from(`two-missing-e-${idx}`)] as const,
        ),
      ]);
      assert.isUndefined(
        yield* twoMissingBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => twoMissingE12Check,
            requireUserInputUpperBound: true,
          },
        ),
        "strict bounded read against missing E12 must return undefined before capturing the next watcher",
      );
      yield* watchAntigravityPromptOutcome(profileDirectory, resumedEdgeSessionId, twoMissingBase, {
        priorPromptCount: 16,
        promptCountBaseline: twoMissingBase,
        extraCompletionPromptCount: 1,
        promptSequence: { chain: twoMissingChain, targetIndex: 16 },
      });
      assert.equal(
        twoMissingChain.baseIndex,
        0,
        "capturing a next watcher when E11 and E12 are both missing must not compact the chain",
      );
      assert.isUndefined(
        yield* twoMissingBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => twoMissingE12Check,
            requireUserInputUpperBound: true,
          },
        ),
        "repeat strict bounded read against missing E12 with unchanged SQLite must stay undefined",
      );

      // P2: Short (<16) sequences with E=1 must still resolve the consumed delayed prompt so a
      // reanchored successor does not inherit a phantom completion offset.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const shortReanchorBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const shortReanchorChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "short-reanchor-a-rejected",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
          {
            needle: "short-reanchor-b-ok",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-short-reanchor")],
        [USER_INPUT, 3, Buffer.from("short-reanchor-b-ok")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const shortReanchorCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        shortReanchorBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: shortReanchorBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: shortReanchorChain, targetIndex: 2 },
        },
      );
      assert.equal(shortReanchorCCheck.outstandingPriorPromptCount, 0);
      assert.equal(
        shortReanchorCCheck.outstandingCompletionPromptCount,
        0,
        "short sequence with E=1 proven consumed must not retain a phantom completion offset",
      );
      const shortReanchorCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "short-reanchor-c",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      shortReanchorCCheck.attachPromptSequence!({
        chain: shortReanchorCChain,
        targetEntry: shortReanchorCChain.entries[0]!,
        targetIndex: 0,
        extraCompletionPromptCount: Math.max(
          0,
          (shortReanchorCCheck.outstandingCompletionPromptCount ?? 0) -
            (shortReanchorCCheck.outstandingPriorPromptCount ?? 0),
        ),
        anchorAtSelfBaseline: true,
        freezePriorChain: shortReanchorChain,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("short-reanchor-c")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* shortReanchorCCheck({ stopReason: "end_turn" }, { retired: true }),
        "completed",
        "reanchored C after a short resolved E=1 chain must complete on its own reply",
      );

      // P1: Frozen-chain proof reduction must restrict successor proof to rows at or before
      // frozenAtStepIndex so a post-reanchor prompt E cannot move B forward onto duplicate C.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenForwardBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenForwardChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "frozen-forward-dup",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
          {
            needle: "frozen-forward-dup",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
          {
            needle: "frozen-forward-distinct-d",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      const frozenForwardBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenForwardBase,
        {
          promptCountBaseline: frozenForwardBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenForwardChain, targetIndex: 0 },
        },
      );
      frozenForwardBCheck.noteSubsequentPrompt!();
      frozenForwardBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("frozen-forward-dup")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("frozen-forward-dup")],
        [USER_INPUT, 3, Buffer.from("frozen-forward-distinct-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const frozenForwardBIdxBeforeE = yield* frozenForwardBCheck.ownUserInputIndex!();
      assert.isDefined(frozenForwardBIdxBeforeE, "B must resolve its own earlier row before E");
      assert.equal(
        failureOf(
          yield* frozenForwardBCheck(
            { stopReason: "end_turn" },
            { retired: true, boundErrorToOwnUserInput: true, requireUserInputBeforeComplete: true },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "B must report its own 502 before E is dispatched",
      );
      assert.isUndefined(
        yield* frozenForwardBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => frozenForwardBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "prior wake bounded by B must stop at B's earlier row and not inherit B's 502",
      );
      const frozenForwardECheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenForwardEChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "frozen-forward-e",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      frozenForwardECheck.attachPromptSequence!({
        chain: frozenForwardEChain,
        targetEntry: frozenForwardEChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: frozenForwardChain,
      });
      frozenForwardBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("frozen-forward-e")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* frozenForwardBCheck.ownUserInputIndex!(),
        frozenForwardBIdxBeforeE,
        "post-reanchor E must not supply proof to move frozen B forward onto duplicate C",
      );
      assert.equal(
        failureOf(
          yield* frozenForwardBCheck(
            { stopReason: "end_turn" },
            { retired: true, boundErrorToOwnUserInput: true, requireUserInputBeforeComplete: true },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "frozen B must still report its own 502 after E inserts",
      );
      assert.isUndefined(
        yield* frozenForwardBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => frozenForwardBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "prior wake bounded by frozen B must not inherit B's 502 after E inserts",
      );

      // P1: A post-reanchor trailing row must not falsely mark a tail-unmatched maybeRejected
      // entry as proven absent and move frozen B forward.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const trailingAbsentBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const trailingAbsentChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "trailing-absent-dup",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
          {
            needle: "trailing-absent-other-c",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
        ],
      };
      const trailingAbsentBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        trailingAbsentBase,
        {
          promptCountBaseline: trailingAbsentBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: trailingAbsentChain, targetIndex: 0 },
        },
      );
      trailingAbsentBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("trailing-absent-dup")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("trailing-absent-dup")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const trailingAbsentBIdxBeforeE = yield* trailingAbsentBCheck.ownUserInputIndex!();
      const trailingAbsentECheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const trailingAbsentEChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "trailing-absent-e",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      trailingAbsentECheck.attachPromptSequence!({
        chain: trailingAbsentEChain,
        targetEntry: trailingAbsentEChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: trailingAbsentChain,
      });
      trailingAbsentBCheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("trailing-absent-e")]]);
      assert.equal(
        yield* trailingAbsentBCheck.ownUserInputIndex!(),
        trailingAbsentBIdxBeforeE,
        "trailing post-reanchor row E must not mark tail-unmatched C proven absent or move frozen B forward",
      );

      // P1: Fallback steers must preserve predecessor B's error boundary even when the chain is
      // clean and uncompacted, and on the first aligned lookup that compacts A and B.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const cleanFallbackBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const cleanFallbackEntryA = {
        needle: "clean-fallback-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFallbackEntryB = {
        needle: "clean-fallback-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFallbackEntryC = {
        needle: "clean-fallback-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [cleanFallbackEntryA, cleanFallbackEntryB, cleanFallbackEntryC],
      };
      const cleanFallbackBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        cleanFallbackBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: cleanFallbackBase,
          promptSequence: { chain: cleanFallbackChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("clean-fallback-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("clean-fallback-b")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const cleanFallbackBIdx = yield* cleanFallbackBCheck.ownUserInputIndex!();
      assert.isDefined(cleanFallbackBIdx);
      assert.isUndefined(
        yield* cleanFallbackBCheck.ownUserInputIndex!(1, {
          targetSequenceEntry: cleanFallbackEntryC,
        }),
        "missing fallback steer C must keep ownUserInputIndex unresolved",
      );
      assert.equal(
        yield* cleanFallbackBCheck.errorExclusionIndex!(1, {
          targetSequenceEntry: cleanFallbackEntryC,
        }),
        cleanFallbackBIdx,
        "clean uncompacted chain must preserve predecessor B's row as fallback steer C's errorExclusionIndex",
      );
      assert.isUndefined(
        yield* cleanFallbackBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: cleanFallbackEntryC,
          },
        ),
        "missing fallback steer C on a clean uncompacted chain must not inherit A's 502",
      );

      // First-read compaction twin: A is maybeRejected (so DP alignment compacts A and B on the
      // very first lookup for C); that first lookup must already exclude A's 502.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const firstCompactFallbackBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const firstCompactEntryA = {
        needle: "first-compact-fallback-a",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const firstCompactEntryB = {
        needle: "first-compact-fallback-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const firstCompactEntryC = {
        needle: "first-compact-fallback-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const firstCompactChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [firstCompactEntryA, firstCompactEntryB, firstCompactEntryC],
      };
      const firstCompactBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        firstCompactFallbackBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: firstCompactFallbackBase,
          promptSequence: { chain: firstCompactChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("first-compact-fallback-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("first-compact-fallback-b")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* firstCompactBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: firstCompactEntryC,
          },
        ),
        "first fallback steer C lookup that compacts A and B must already exclude A's 502",
      );
      assert.equal(firstCompactChain.baseIndex, 2);
      assert.isUndefined(
        yield* firstCompactBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: firstCompactEntryC,
          },
        ),
        "repeat fallback steer C lookup must match the first lookup",
      );

      // P2: A proven absent upper bound with a matched pre-reanchor successor B must stay absent
      // (not degrade to ambiguous) after reanchoring and freezing the chain for C.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const frozenAbsentWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenAbsentChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "frozen-absent-a-rejected",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
          {
            needle: "frozen-absent-b-ok",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      const frozenAbsentACheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        frozenAbsentWakeBase,
        {
          promptCountBaseline: frozenAbsentWakeBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: frozenAbsentChain, targetIndex: 0 },
        },
      );
      frozenAbsentACheck.noteSubsequentPrompt!();
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-x-frozen-absent")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("frozen-absent-b-ok")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        failureOf(
          yield* frozenAbsentWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => frozenAbsentACheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake bounded by absent A must advance to B and report X's 502 before C reanchors",
      );
      const frozenAbsentCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const frozenAbsentCChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "frozen-absent-c",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      frozenAbsentCCheck.attachPromptSequence!({
        chain: frozenAbsentCChain,
        targetEntry: frozenAbsentCChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: frozenAbsentChain,
      });
      frozenAbsentACheck.noteSubsequentPrompt!();
      assert.equal(
        failureOf(
          yield* frozenAbsentWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => frozenAbsentACheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "strict wake bounded by absent A must stay proven absent (not ambiguous) after C freezes the chain",
      );

      // Partial compaction keeps the compacted anchor floor on reread when B and C remain uncompacted.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const partialCompactBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const partialCompactEntryX = {
        needle: "partial-compact-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialCompactEntryA = {
        needle: "partial-compact-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialCompactEntryB = {
        needle: "partial-compact-b",
        settled: false,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const partialCompactEntryC = {
        needle: "partial-compact-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialCompactChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          partialCompactEntryX,
          partialCompactEntryA,
          partialCompactEntryB,
          partialCompactEntryC,
        ],
      };
      const partialCompactBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        partialCompactBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: partialCompactBase,
          promptSequence: { chain: partialCompactChain, targetIndex: 2 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("partial-compact-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("partial-compact-a")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* partialCompactBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: partialCompactEntryC,
          },
        ),
        "first fallback steer C lookup must exclude X's 502 while partially compacting X and A",
      );
      assert.equal(partialCompactChain.baseIndex, 2);
      assert.isDefined(partialCompactChain.anchorStartIndex);
      assert.equal(
        yield* partialCompactBCheck.errorExclusionIndex!(1, {
          targetSequenceEntry: partialCompactEntryC,
        }),
        partialCompactChain.anchorStartIndex,
        "reread after partial compaction must preserve A's compacted anchor as C's errorExclusionIndex",
      );
      assert.isUndefined(
        yield* partialCompactBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: partialCompactEntryC,
          },
        ),
        "reread after partial compaction must not leak X's 502 when B and C have no rows yet",
      );

      // Fallback upper-bound overflow sentinel blocks jumping past an evicted uncertain fallback.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const overflowWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const overflowPrimaryChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "overflow-primary-absent",
            settled: false,
            maybeRejected: false,
            confirmedAbsent: true,
          },
        ],
      };
      const overflowPrimaryCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      overflowPrimaryCheck.attachPromptSequence!({
        chain: overflowPrimaryChain,
        targetEntry: overflowPrimaryChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      const overflowFallback1Check = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const overflowFallback1Chain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "overflow-fallback-1",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
        ],
      };
      overflowFallback1Check.attachPromptSequence!({
        chain: overflowFallback1Chain,
        targetEntry: overflowFallback1Chain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: overflowPrimaryChain,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("overflow-fallback-1")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
      ]);
      const overflowFallback2Check = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const overflowFallback2Chain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "overflow-fallback-2",
            settled: true,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      overflowFallback2Check.attachPromptSequence!({
        chain: overflowFallback2Chain,
        targetEntry: overflowFallback2Chain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: overflowFallback1Chain,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("overflow-fallback-2")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const overflowSentinel = { upperBoundOverflow: true as const };
      assert.isUndefined(
        yield* overflowWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => [
              overflowPrimaryCheck,
              overflowSentinel,
              overflowFallback2Check,
            ],
            requireUserInputUpperBound: true,
          },
        ),
        "strict check must stop at the overflow sentinel instead of jumping to fallback #2 and leaking fallback #1's 502",
      );
      assert.isUndefined(
        yield* overflowWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => [
              overflowPrimaryCheck,
              overflowSentinel,
              overflowFallback2Check,
            ],
            requireUserInputUpperBound: false,
          },
        ),
        "non-strict check must also stop at the overflow sentinel instead of leaking fallback #1's 502",
      );
      assert.isUndefined(
        yield* overflowWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => [
              overflowFallback1Check,
              overflowSentinel,
              overflowFallback2Check,
            ],
            requireUserInputUpperBound: true,
          },
        ),
        "a found primary before the overflow sentinel must still bound cleanly at the primary",
      );

      // Duplicate maybeRejected predecessors: neither A nor B is individually unskippable, yet
      // every valid alignment consumes the shared A/B row before uninserted C.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const dupPredBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const dupPredEntryX = {
        needle: "dup-pred-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const dupPredEntryA = {
        needle: "dup-pred-shared",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const dupPredEntryB = {
        needle: "dup-pred-shared",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const dupPredEntryC = {
        needle: "dup-pred-target-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const dupPredChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [dupPredEntryX, dupPredEntryA, dupPredEntryB, dupPredEntryC],
      };
      const dupPredBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        dupPredBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: dupPredBase,
          promptSequence: { chain: dupPredChain, targetIndex: 2 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("dup-pred-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
      ]);
      const dupPredBeforeSharedIdx =
        (yield* dupPredBCheck.errorExclusionIndex!(1, { targetSequenceEntry: dupPredEntryC })) ??
        -1;
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("dup-pred-shared")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const dupPredExclusion1 = yield* dupPredBCheck.errorExclusionIndex!(1, {
        targetSequenceEntry: dupPredEntryC,
      });
      assert.isDefined(dupPredExclusion1);
      assert.isAbove(
        dupPredExclusion1!,
        dupPredBeforeSharedIdx,
        "shared row owned by either duplicate predecessor A or B must advance C's exclusion floor past X's 502",
      );
      assert.isUndefined(
        yield* dupPredBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: dupPredEntryC,
          },
        ),
        "first read for C must not attribute X's 502 when duplicate predecessors A/B consume the shared row",
      );
      assert.isUndefined(
        yield* dupPredBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: dupPredEntryC,
          },
        ),
        "repeat read for C must still exclude X's 502",
      );

      // Compacting away absent fallback target C through later entry D must preserve A's predecessor floor.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const compactTargetBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const compactTargetEntryX = {
        needle: "compact-target-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactTargetEntryA = {
        needle: "compact-target-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactTargetEntryB = {
        needle: "compact-target-b",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const compactTargetEntryC = {
        needle: "compact-target-c",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const compactTargetEntryD = {
        needle: "compact-target-d",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactTargetEntryF = {
        needle: "compact-target-f",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactTargetChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          compactTargetEntryX,
          compactTargetEntryA,
          compactTargetEntryB,
          compactTargetEntryC,
          compactTargetEntryD,
          compactTargetEntryF,
        ],
      };
      const compactTargetBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactTargetBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: compactTargetBase,
          promptSequence: { chain: compactTargetChain, targetIndex: 2 },
        },
      );
      const compactTargetDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactTargetBase,
        {
          priorPromptCount: 4,
          promptCountBaseline: compactTargetBase,
          promptSequence: { chain: compactTargetChain, targetIndex: 4 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("compact-target-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("compact-target-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("compact-target-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* compactTargetBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: compactTargetEntryC,
            stopBeforeUserInputAfter: () => compactTargetDCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "first bounded read for compacted-absent C must keep A's predecessor boundary and exclude X's 502",
      );
      assert.isTrue(compactTargetEntryC.confirmedAbsent);
      assert.isUndefined(
        yield* compactTargetBCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            userInputOffsetDelta: 1,
            targetSequenceEntry: compactTargetEntryC,
            stopBeforeUserInputAfter: () => compactTargetDCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "second bounded read for compacted-absent C must still exclude X's 502",
      );

      // A confirmed-absent fallback with a found successor must classify as definite (not uncertain)
      // so fallback-cap retention preserves it instead of evicting it into overflow.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const foundSuccWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const foundSuccEntryR = {
        needle: "found-succ-r",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const foundSuccEntryS = {
        needle: "found-succ-s",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const foundSuccEntryT = {
        needle: "found-succ-t",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const foundSuccChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [foundSuccEntryR, foundSuccEntryS, foundSuccEntryT],
      };
      const foundSuccRCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        foundSuccWakeBase,
        {
          promptCountBaseline: foundSuccWakeBase,
          promptSequence: { chain: foundSuccChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("found-succ-s")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        failureOf(
          yield* foundSuccWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => foundSuccRCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
      );
      assert.isTrue(foundSuccEntryR.confirmedAbsent);
      assert.equal(
        foundSuccRCheck.upperBoundStatus,
        "definite",
        "confirmed-absent R with exact found successor S must report upperBoundStatus definite",
      );

      // Partial compaction (baseIndex > 0) must still allow freezeResolvedBeforeDispatch to pin
      // an inserted settled maybeRejected target R to definite before reanchoring.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const partialFreezeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const partialFreezeEntryA = {
        needle: "partial-freeze-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialFreezeEntryR = {
        needle: "partial-freeze-r",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const partialFreezeChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [partialFreezeEntryA, partialFreezeEntryR],
      };
      const partialFreezeRCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        partialFreezeBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: partialFreezeBase,
          promptSequence: { chain: partialFreezeChain, targetIndex: 1 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("partial-freeze-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("partial-freeze-r")],
        [
          ERROR_MESSAGE,
          3,
          Buffer.from(
            "Agent execution terminated due to error.\u0012agent executor error: Error 503, Message: Service unavailable, Status: 503 Service Unavailable",
          ),
        ],
      ]);
      assert.equal(
        failureOf(
          yield* partialFreezeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => partialFreezeRCheck,
              requireUserInputUpperBound: true,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
      );
      assert.equal(partialFreezeChain.baseIndex, 1);
      assert.equal(partialFreezeRCheck.upperBoundStatus, "uncertain");
      // Next turn's baseline capture freezes R before reanchoring.
      yield* watchAntigravityPromptOutcome(profileDirectory, resumedEdgeSessionId, undefined, {
        freezeBaselines: [partialFreezeRCheck],
      });
      assert.equal(
        partialFreezeRCheck.upperBoundStatus,
        "definite",
        "freezeResolvedBeforeDispatch must pin an inserted maybeRejected target even when chain.baseIndex > 0",
      );

      // Repeated prompts: when earlier maybeRejected entries (A, B) can exhaust all observed rows,
      // later required entries (C, D) with the same text must stay tail-unmatched (never complete
      // early, never freeze onto B's row, and never drop outstanding-prior counts to zero).
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const repeatBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const repeatEntryA = {
        needle: "repeat-continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const repeatEntryB = {
        needle: "repeat-shorter",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const repeatEntryC = {
        needle: "repeat-continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const repeatEntryD = {
        needle: "repeat-shorter",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const repeatChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [repeatEntryA, repeatEntryB, repeatEntryC, repeatEntryD],
      };
      const repeatDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        repeatBase,
        {
          priorPromptCount: 3,
          promptCountBaseline: repeatBase,
          promptSequence: { chain: repeatChain, targetIndex: 3 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("repeat-continue")],
        [USER_INPUT, 3, Buffer.from("repeat-shorter")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* repeatDCheck.ownUserInputIndex!(),
        "D must remain unresolved while A and B can exhaust the two observed rows",
      );
      assert.isUndefined(
        yield* repeatDCheck(
          { stopReason: "end_turn" },
          { requireUserInputBeforeComplete: true, reportProgress: true },
        ),
        "D must not complete from B's earlier reply while C and D may still be delayed",
      );
      // Freezing D and counting outstanding priors for a later prompt E must preserve the ambiguity.
      const repeatEntryE = {
        needle: "repeat-next-e",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      repeatChain.entries.push(repeatEntryE);
      const repeatECheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        repeatBase,
        {
          priorPromptCount: 4,
          promptCountBaseline: repeatBase,
          promptSequence: { chain: repeatChain, targetIndex: 4 },
          freezeBaselines: [repeatDCheck],
        },
      );
      assert.isAbove(
        repeatECheck.outstandingPriorPromptCount ?? 0,
        0,
        "outstanding prior prompt count for E must not drop to zero while C and D may still be delayed",
      );
      // Once C's row (+ C's 502) and D's actual row (+ D's reply) arrive, D resolves to its own
      // later row and completes cleanly without inheriting C's 502.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("repeat-continue")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("repeat-shorter")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const repeatDActualIdx = yield* repeatDCheck.ownUserInputIndex!();
      assert.isDefined(repeatDActualIdx);
      assert.equal(
        yield* repeatDCheck(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "completed",
        "D must resolve to its actual later row (not prematurely pinned to B's row) and ignore C's 502",
      );

      // First fallback read that compacts through target B's successor D must still use A (not D)
      // as B's predecessor floor, matching subsequent reads.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const firstReadSuccBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const firstReadSuccEntryA = {
        needle: "first-read-succ-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const firstReadSuccEntryB = {
        needle: "first-read-succ-b",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const firstReadSuccEntryD = {
        needle: "first-read-succ-d",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const firstReadSuccEntryF = {
        needle: "first-read-succ-f",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const firstReadSuccChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          firstReadSuccEntryA,
          firstReadSuccEntryB,
          firstReadSuccEntryD,
          firstReadSuccEntryF,
        ],
      };
      const firstReadSuccACheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        firstReadSuccBase,
        {
          promptCountBaseline: firstReadSuccBase,
          promptSequence: { chain: firstReadSuccChain, targetIndex: 0 },
        },
      );
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("first-read-succ-a")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("first-read-succ-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const firstReadResult = yield* firstReadSuccACheck(
        { stopReason: "end_turn" },
        {
          boundErrorToOwnUserInput: true,
          userInputOffsetDelta: 1,
          targetSequenceEntry: firstReadSuccEntryB,
        },
      );
      assert.equal(firstReadSuccChain.baseIndex, 3);
      assert.equal(
        failureOf(firstReadResult)?.failure.code,
        "502 Bad Gateway",
        "first fallback read compacting through successor D must exclude through predecessor A, not D",
      );
      const secondReadResult = yield* firstReadSuccACheck(
        { stopReason: "end_turn" },
        {
          boundErrorToOwnUserInput: true,
          userInputOffsetDelta: 1,
          targetSequenceEntry: firstReadSuccEntryB,
        },
      );
      assert.equal(
        failureOf(secondReadResult)?.failure.code,
        "502 Bad Gateway",
        "second fallback read must match the first read",
      );

      // Ambiguous duplicate prompt under extraCompletionPromptCount > 0 must not inherit a delayed
      // prior prompt's 429 quota details on refusal or resolve as a definite strict upper bound.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const ambigQuotaWakeBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const ambigQuotaBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(ambigQuotaBCheck.remainingUnanchoredPriorPromptCount, 0);
      const ambigQuotaEntryB = {
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const ambigQuotaChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [ambigQuotaEntryB],
      };
      ambigQuotaBCheck.attachPromptSequence!({
        chain: ambigQuotaChain,
        targetEntry: ambigQuotaEntryB,
        targetIndex: 0,
        extraCompletionPromptCount: 1,
        anchorAtSelfBaseline: true,
      });
      const ambigQuotaPositionalCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [ERROR_MESSAGE, 3, RETIRED_QUOTA_ERROR],
      ]);
      assert.isFalse(yield* ambigQuotaBCheck.hasUserInputSinceBaseline!());
      assert.isUndefined(
        yield* ambigQuotaBCheck.ownUserInputIndex!(),
        "ambiguous zero-shift match must not claim ownUserInputIndex while w=1 leaves B unmatched",
      );
      const ambigQuotaRawRefusal = yield* ambigQuotaBCheck(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      const ambigQuotaRefusal = failureOf(ambigQuotaRawRefusal);
      assert.equal(ambigQuotaRefusal?.failure.code, "QUOTA_EXHAUSTED");
      assert.isUndefined(ambigQuotaRefusal?.failure.resetAt);
      assert.isUndefined(
        typeof ambigQuotaRawRefusal === "object" ? ambigQuotaRawRefusal.evidenceId : undefined,
      );
      const ambigQuotaPositionalRawRefusal = yield* ambigQuotaPositionalCheck(
        { stopReason: "refusal" },
        { boundErrorToOwnUserInput: true },
      );
      const ambigQuotaPositionalRefusal = failureOf(ambigQuotaPositionalRawRefusal);
      assert.equal(ambigQuotaPositionalRefusal?.failure.code, "QUOTA_EXHAUSTED");
      assert.isUndefined(ambigQuotaPositionalRefusal?.failure.resetAt);
      assert.isUndefined(
        typeof ambigQuotaPositionalRawRefusal === "object"
          ? ambigQuotaPositionalRawRefusal.evidenceId
          : undefined,
      );
      assert.isUndefined(
        yield* ambigQuotaWakeBase(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => ambigQuotaBCheck,
            requireUserInputUpperBound: true,
          },
        ),
        "strict upper bound must stay ambiguous while w=1 leaves B unresolved",
      );
      assert.equal(
        failureOf(
          yield* ambigQuotaWakeBase(
            { stopReason: "end_turn" },
            {
              stopBeforeUserInputAfter: () => ambigQuotaBCheck,
            },
          ),
        )?.failure.code,
        "502 Bad Gateway",
        "non-strict upper bound must still clamp at the earliest candidate row and catch the prior 502",
      );

      // A delayed previous prompt's planner response before an ambiguous duplicate turn-start B
      // must not mark a later steer D's 404 retryable when B's proven boundary is after A's reply.
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const delayed404TurnStartB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        undefined,
        {
          unanchoredPriorPromptCount: 1,
          unanchoredPriorPromptTexts: ["continue"],
        },
      );
      assert.equal(delayed404TurnStartB.remainingUnanchoredPriorPromptCount, 0);
      const delayed404EntryB = {
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const delayed404EntryC = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const delayed404EntryD = {
        needle: "finish",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const delayed404Chain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [delayed404EntryB, delayed404EntryC, delayed404EntryD],
      };
      delayed404TurnStartB.attachPromptSequence!({
        chain: delayed404Chain,
        targetEntry: delayed404EntryB,
        targetIndex: 0,
        extraCompletionPromptCount: 1,
        anchorAtSelfBaseline: true,
      });
      delayed404TurnStartB.noteSubsequentPrompt?.();
      delayed404TurnStartB.noteSubsequentPrompt?.();
      const delayed404SteerD = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        delayed404TurnStartB,
        {
          priorPromptCount: 2,
          promptCountBaseline: delayed404TurnStartB,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: delayed404Chain, targetIndex: 2 },
        },
      );
      delayed404SteerD.attachPromptSequence!({
        chain: delayed404Chain,
        targetEntry: delayed404EntryD,
        targetIndex: 2,
        extraCompletionPromptCount: 1,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("finish")],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
      ]);
      const delayed404Outcome = failureOf(
        yield* delayed404SteerD(
          { stopReason: "end_turn" },
          { boundErrorToOwnUserInput: true, boundTurnStartToOwnUserInput: true },
        ),
      );
      assert.equal(delayed404Outcome?.failure.code, "NOT_FOUND");
      assert.isFalse(
        delayed404Outcome?.failure.retryable,
        "delayed A's planner response before B's proven boundary must not make D's 404 retryable",
      );
      assert.isUndefined(
        delayed404Outcome?.resumeWith,
        "delayed A's planner response before B's proven boundary must not trigger a 404 resume",
      );

      // A delayed input followed by a rejected distinct prompt must preserve outstanding prior
      // tracking so the next distinct prompt keeps the sequence chain and completes cleanly.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const delayedRejectBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const delayedRejectChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "delayed-reject-b",
            settled: true,
            maybeRejected: true,
            confirmedAbsent: false,
          },
        ],
      };
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("delayed-reject-a")]]);
      const delayedRejectCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        delayedRejectBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: delayedRejectBase,
          extraCompletionPromptCount: 1,
          promptSequence: { chain: delayedRejectChain, targetIndex: 1 },
        },
      );
      assert.isAbove(
        delayedRejectCCheck.outstandingPriorPromptCount ?? 0,
        0,
        "unique shifted match that consumes only the delayed wildcard must keep B outstanding",
      );
      const delayedRejectEntryC = {
        needle: "delayed-reject-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      delayedRejectChain.entries.push(delayedRejectEntryC);
      delayedRejectCCheck.attachPromptSequence!({
        chain: delayedRejectChain,
        targetEntry: delayedRejectEntryC,
        targetIndex: 1,
        extraCompletionPromptCount: 1,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("delayed-reject-c")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* delayedRejectCCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "retaining the sequence chain after a delayed input + rejected B must let C complete",
      );

      // Overflowing the 128-entry alignment budget with ambiguous duplicates must recover once a
      // later distinct prompt establishes a unique anchor, while keeping older watchers conservative.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const overflowBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const overflowEntry0 = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const overflowDupEntries = Array.from({ length: 127 }, (_, index) => ({
        needle: "continue",
        settled: true,
        maybeRejected: index === 0,
        confirmedAbsent: false,
      }));
      const overflowEntryFinish = {
        needle: "overflow-finish",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [overflowEntry0, ...overflowDupEntries, overflowEntryFinish],
      };
      const overflowOlderCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        overflowBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: overflowBase,
          promptSequence: { chain: overflowChain, targetIndex: 1 },
        },
      );
      overflowOlderCheck.attachPromptSequence!({
        chain: overflowChain,
        targetEntry: overflowDupEntries[0]!,
        targetIndex: 1,
      });
      const overflowFinishCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        overflowBase,
        {
          priorPromptCount: 128,
          promptCountBaseline: overflowBase,
          promptSequence: { chain: overflowChain, targetIndex: 128 },
        },
      );
      overflowFinishCheck.attachPromptSequence!({
        chain: overflowChain,
        targetEntry: overflowEntryFinish,
        targetIndex: 128,
      });
      writeResumedEdgeSteps([
        ...Array.from({ length: 127 }, () => [USER_INPUT, 3, Buffer.from("continue")] as const),
        [USER_INPUT, 3, Buffer.from("overflow-finish")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isDefined(
        yield* overflowFinishCheck.ownUserInputIndex!(),
        "distinct prompt past the 128-entry duplicate cap must recover via unique-anchor compaction",
      );
      assert.isAtMost(overflowChain.entries.length, 128);
      assert.equal(
        yield* overflowFinishCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "distinct prompt past the 128-entry duplicate cap must complete cleanly",
      );
      assert.isUndefined(
        yield* overflowOlderCheck.ownUserInputIndex!(),
        "older ambiguous duplicate watcher must stay conservative after overflow compaction",
      );
      assert.isFalse(yield* overflowOlderCheck.hasUserInputSinceBaseline!());
      overflowEntryFinish.settled = true;
      const overflowNextCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        overflowBase,
        {
          priorPromptCount: 129,
          promptCountBaseline: overflowBase,
          promptSequence: { chain: overflowChain, targetIndex: 129 },
        },
      );
      assert.equal(
        overflowNextCheck.outstandingPriorPromptCount,
        0,
        "subsequent prompt after overflow anchor recovery must reanchor cleanly with 0 outstanding priors",
      );
      const overflowNextChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          {
            needle: "overflow-after-finish",
            settled: false,
            maybeRejected: false,
            confirmedAbsent: false,
          },
        ],
      };
      overflowNextCheck.attachPromptSequence!({
        chain: overflowNextChain,
        targetEntry: overflowNextChain.entries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
        freezePriorChain: overflowChain,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("overflow-after-finish")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* overflowNextCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "further distinct prompts after overflow recovery must also complete cleanly",
      );

      // One historical >512 KiB over-budget duplicate row must not permanently block overflow
      // unique-anchor recovery for later distinct prompts.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const largeOverflowBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const largeOverflowEntry0 = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const largeOverflowDupEntries = Array.from({ length: 127 }, (_, index) => ({
        needle: "continue",
        settled: true,
        maybeRejected: index === 0,
        confirmedAbsent: false,
      }));
      const largeOverflowEntryFinish = {
        needle: "overflow-large-finish",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const largeOverflowChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [largeOverflowEntry0, ...largeOverflowDupEntries, largeOverflowEntryFinish],
      };
      const largeOverflowOlderCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        largeOverflowBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: largeOverflowBase,
          promptSequence: { chain: largeOverflowChain, targetIndex: 1 },
        },
      );
      largeOverflowOlderCheck.attachPromptSequence!({
        chain: largeOverflowChain,
        targetEntry: largeOverflowDupEntries[0]!,
        targetIndex: 1,
      });
      const largeOverflowFinishCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        largeOverflowBase,
        {
          priorPromptCount: 128,
          promptCountBaseline: largeOverflowBase,
          promptSequence: { chain: largeOverflowChain, targetIndex: 128 },
        },
      );
      largeOverflowFinishCheck.attachPromptSequence!({
        chain: largeOverflowChain,
        targetEntry: largeOverflowEntryFinish,
        targetIndex: 128,
      });
      const oversizedDuplicatePayload = Buffer.concat([
        Buffer.from("continue"),
        Buffer.alloc(600 * 1024, 0x41),
      ]);
      writeResumedEdgeSteps([
        ...Array.from(
          { length: 127 },
          (_, idx) =>
            [
              USER_INPUT,
              3,
              idx === 10 ? oversizedDuplicatePayload : Buffer.from("continue"),
            ] as const,
        ),
        [USER_INPUT, 3, Buffer.from("overflow-large-finish")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isDefined(
        yield* largeOverflowFinishCheck.ownUserInputIndex!(),
        "an oversized >512 KiB historical duplicate row must not block overflow unique-anchor recovery",
      );
      assert.isAtMost(largeOverflowChain.entries.length, 128);
      assert.equal(
        yield* largeOverflowFinishCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "distinct prompt after an oversized historical duplicate row must complete cleanly",
      );
      assert.isUndefined(
        yield* largeOverflowOlderCheck.ownUserInputIndex!(),
        "older ambiguous watcher must stay conservative after oversized-row overflow compaction",
      );
      assert.isFalse(yield* largeOverflowOlderCheck.hasUserInputSinceBaseline!());

      // Compaction triggered by reading a later watcher E first must preserve each earlier
      // watcher's baseline capture floor so B does not match A's pre-capture row or inherit A's 502.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const orderIndepBaseA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const orderIndepEntryA = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const orderIndepEntryB = {
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const orderIndepEntryC = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const orderIndepEntryD = {
        needle: "order-indep-finish",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const orderIndepEntryE = {
        needle: "order-indep-final",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const orderIndepChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          orderIndepEntryA,
          orderIndepEntryB,
          orderIndepEntryC,
          orderIndepEntryD,
          orderIndepEntryE,
        ],
      };
      orderIndepBaseA.attachPromptSequence!({
        chain: orderIndepChain,
        targetEntry: orderIndepEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("continue")]]);
      const orderIndepBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        orderIndepBaseA,
        {
          priorPromptCount: 1,
          promptCountBaseline: orderIndepBaseA,
          promptSequence: { chain: orderIndepChain, targetIndex: 1 },
        },
      );
      orderIndepBCheck.attachPromptSequence!({
        chain: orderIndepChain,
        targetEntry: orderIndepEntryB,
        targetIndex: 1,
      });
      const orderIndepCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        orderIndepBaseA,
        {
          priorPromptCount: 2,
          promptCountBaseline: orderIndepBaseA,
          promptSequence: { chain: orderIndepChain, targetIndex: 2 },
        },
      );
      orderIndepCCheck.attachPromptSequence!({
        chain: orderIndepChain,
        targetEntry: orderIndepEntryC,
        targetIndex: 2,
      });
      const orderIndepDCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        orderIndepBaseA,
        {
          priorPromptCount: 3,
          promptCountBaseline: orderIndepBaseA,
          promptSequence: { chain: orderIndepChain, targetIndex: 3 },
        },
      );
      orderIndepDCheck.attachPromptSequence!({
        chain: orderIndepChain,
        targetEntry: orderIndepEntryD,
        targetIndex: 3,
      });
      const orderIndepECheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        orderIndepBaseA,
        {
          priorPromptCount: 4,
          promptCountBaseline: orderIndepBaseA,
          promptSequence: { chain: orderIndepChain, targetIndex: 4 },
        },
      );
      orderIndepECheck.attachPromptSequence!({
        chain: orderIndepChain,
        targetEntry: orderIndepEntryE,
        targetIndex: 4,
      });
      writeResumedEdgeSteps([
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("order-indep-finish")],
        [USER_INPUT, 3, Buffer.from("order-indep-final")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // Read E first (triggering compaction through D), then verify B still ignores A's row and 502.
      const orderIndepEIdx = yield* orderIndepECheck.ownUserInputIndex!();
      assert.isDefined(orderIndepEIdx);
      assert.isAbove(orderIndepChain.baseIndex, 0);
      const orderIndepBIdx = yield* orderIndepBCheck.ownUserInputIndex!();
      assert.isDefined(orderIndepBIdx);
      const orderIndepAIdx = yield* orderIndepBaseA.ownUserInputIndex!();
      assert.isDefined(orderIndepAIdx);
      assert.isAbove(
        orderIndepBIdx!,
        orderIndepAIdx!,
        "compaction triggered by reading E first must not assign A's pre-capture row to B",
      );
      assert.equal(
        yield* orderIndepBCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "B must ignore A's 502 and complete even when E compacted the chain first",
      );

      // Compacting an ambiguous entry B whose resolvedBounds completionIndex is filtered out by
      // upper bound C must not fall back to boundsIndex for provenOwnIndex and make a 404 retryable.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const compactBoundsBase = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const compactBoundsEntryA = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const compactBoundsEntryB = {
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactBoundsEntryC = {
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactBoundsEntryD = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const compactBoundsEntryE = {
        needle: "compact-bounds-finish",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactBoundsEntryF = {
        needle: "compact-bounds-final",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const compactBoundsChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          compactBoundsEntryA,
          compactBoundsEntryB,
          compactBoundsEntryC,
          compactBoundsEntryD,
          compactBoundsEntryE,
          compactBoundsEntryF,
        ],
      };
      compactBoundsBase.attachPromptSequence!({
        chain: compactBoundsChain,
        targetEntry: compactBoundsEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      const compactBoundsBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactBoundsBase,
        {
          priorPromptCount: 1,
          promptCountBaseline: compactBoundsBase,
          promptSequence: { chain: compactBoundsChain, targetIndex: 1 },
        },
      );
      compactBoundsBCheck.attachPromptSequence!({
        chain: compactBoundsChain,
        targetEntry: compactBoundsEntryB,
        targetIndex: 1,
      });
      const compactBoundsCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        compactBoundsBase,
        {
          priorPromptCount: 2,
          promptCountBaseline: compactBoundsBase,
          promptSequence: { chain: compactBoundsChain, targetIndex: 2 },
        },
      );
      compactBoundsCCheck.attachPromptSequence!({
        chain: compactBoundsChain,
        targetEntry: compactBoundsEntryC,
        targetIndex: 2,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
        [ERROR_MESSAGE, 3, NOT_FOUND_ERROR],
        [USER_INPUT, 3, Buffer.from("continue")],
        [USER_INPUT, 3, Buffer.from("continue")],
      ]);
      const preCompact404 = failureOf(
        yield* compactBoundsBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => compactBoundsCCheck,
            requireUserInputUpperBound: true,
            boundTurnStartToOwnUserInput: true,
          },
        ),
      );
      assert.equal(preCompact404?.failure.code, "NOT_FOUND");
      assert.isFalse(preCompact404?.failure.retryable);
      assert.isUndefined(preCompact404?.resumeWith);
      writeResumedEdgeSteps([[USER_INPUT, 3, Buffer.from("compact-bounds-finish")]]);
      const postCompact404 = failureOf(
        yield* compactBoundsBCheck(
          { stopReason: "end_turn" },
          {
            stopBeforeUserInputAfter: () => compactBoundsCCheck,
            requireUserInputUpperBound: true,
            boundTurnStartToOwnUserInput: true,
          },
        ),
      );
      assert.isAbove(
        compactBoundsChain.baseIndex,
        0,
        "appending E's unique finish row must compact A..E",
      );
      assert.equal(postCompact404?.failure.code, "NOT_FOUND");
      assert.isFalse(
        postCompact404?.failure.retryable,
        "compacting B's bounds must not promote filtered-out completionIndex to boundsIndex and mark the 404 retryable",
      );
      assert.isUndefined(
        postCompact404?.resumeWith,
        "compacting B's bounds must not trigger a 404 resume from an earlier ambiguous planner response",
      );

      // A stale concurrent watcher preparing with an outdated targetIndex (without targetEntry)
      // must neither mutate another admitted entry's capture floor nor compact on a truncated slice.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const staleRaceBaseA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const staleRaceEntryA = {
        needle: "stale-race-prompt-a",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const staleRaceChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [staleRaceEntryA],
      };
      staleRaceBaseA.attachPromptSequence!({
        chain: staleRaceChain,
        targetEntry: staleRaceEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      const staleRaceEntryB = {
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const staleRaceBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleRaceBaseA,
        {
          priorPromptCount: 1,
          promptCountBaseline: staleRaceBaseA,
          promptSequence: { chain: staleRaceChain, targetIndex: 1 },
        },
      );
      staleRaceChain.entries.push(staleRaceEntryB);
      staleRaceBCheck.attachPromptSequence!({
        chain: staleRaceChain,
        targetEntry: staleRaceEntryB,
        targetIndex: 1,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // C's stale watcher still captures with targetIndex=1 after B was admitted and committed.
      const staleRaceStaleWatcher = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleRaceBaseA,
        {
          priorPromptCount: 1,
          promptCountBaseline: staleRaceBaseA,
          promptSequence: { chain: staleRaceChain, targetIndex: 1, preAdmission: true },
        },
      );
      assert.isFalse(yield* staleRaceStaleWatcher.hasUserInputSinceBaseline!());
      assert.isUndefined(yield* staleRaceStaleWatcher.ownUserInputIndex!());
      assert.equal(
        staleRaceChain.baseIndex,
        0,
        "stale concurrent watcher with truncated targetIndex must not compact the chain",
      );
      // C retries with the updated targetIndex=2.
      const staleRaceEntryC = {
        needle: "continue",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const staleRaceCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleRaceBaseA,
        {
          priorPromptCount: 2,
          promptCountBaseline: staleRaceBaseA,
          promptSequence: { chain: staleRaceChain, targetIndex: 2 },
        },
      );
      staleRaceChain.entries.push(staleRaceEntryC);
      staleRaceCCheck.attachPromptSequence!({
        chain: staleRaceChain,
        targetEntry: staleRaceEntryC,
        targetIndex: 2,
      });
      staleRaceEntryA.settled = true;
      staleRaceEntryA.maybeRejected = true;
      staleRaceEntryB.settled = true;
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("continue")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const staleRaceBIdx = yield* staleRaceBCheck.ownUserInputIndex!();
      const staleRaceCIdx = yield* staleRaceCCheck.ownUserInputIndex!();
      assert.isDefined(staleRaceBIdx, "B must keep its own earlier row after C's stale capture");
      assert.isDefined(staleRaceCIdx, "C must resolve its own row instead of losing it to B");
      assert.isAbove(
        staleRaceCIdx!,
        staleRaceBIdx!,
        "B must own row 1 and C must own row 3 when A refused without inserting",
      );
      assert.equal(
        yield* staleRaceCCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "C must complete cleanly after B's capture floor stays uncorrupted by C's stale capture",
      );

      // A stale concurrent watcher with a shorter tail entry ("ok" vs prior "continue") must not
      // drop the shorter tail needle during compaction and falsely assign B's mixed-field row to A.
      writeResumedEdgeSteps([[PLANNER_RESPONSE, 3, reply]]);
      const staleProtoBaseA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
      );
      const staleProtoEntryA = {
        needle: "continue",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const staleProtoChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [staleProtoEntryA],
      };
      staleProtoBaseA.attachPromptSequence!({
        chain: staleProtoChain,
        targetEntry: staleProtoEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      const staleProtoEntryB = {
        needle: "ok",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const staleProtoBCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleProtoBaseA,
        {
          priorPromptCount: 1,
          promptCountBaseline: staleProtoBaseA,
          promptSequence: { chain: staleProtoChain, targetIndex: 1 },
        },
      );
      staleProtoChain.entries.push(staleProtoEntryB);
      staleProtoBCheck.attachPromptSequence!({
        chain: staleProtoChain,
        targetEntry: staleProtoEntryB,
        targetIndex: 1,
      });
      writeResumedEdgeSteps([
        [
          USER_INPUT,
          3,
          Buffer.concat([
            encodeProtoLengthDelimited(1, Buffer.from("ok")),
            encodeProtoLengthDelimited(2, Buffer.from("continue")),
          ]),
        ],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      // C captures a stale watcher with targetIndex=1 while A is already settled maybeRejected.
      const staleProtoStaleWatcher = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleProtoBaseA,
        {
          priorPromptCount: 1,
          promptCountBaseline: staleProtoBaseA,
          promptSequence: { chain: staleProtoChain, targetIndex: 1, preAdmission: true },
        },
      );
      assert.isFalse(yield* staleProtoStaleWatcher.hasUserInputSinceBaseline!());
      assert.isUndefined(yield* staleProtoStaleWatcher.ownUserInputIndex!());
      assert.equal(
        staleProtoChain.baseIndex,
        0,
        "stale watcher must decode tail needles before compacting and must not corrupt the chain when read",
      );
      const staleProtoEntryC = {
        needle: "go",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const staleProtoCCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        resumedEdgeSessionId,
        staleProtoBaseA,
        {
          priorPromptCount: 2,
          promptCountBaseline: staleProtoBaseA,
          promptSequence: { chain: staleProtoChain, targetIndex: 2 },
        },
      );
      staleProtoChain.entries.push(staleProtoEntryC);
      staleProtoCCheck.attachPromptSequence!({
        chain: staleProtoChain,
        targetEntry: staleProtoEntryC,
        targetIndex: 2,
      });
      writeResumedEdgeSteps([
        [USER_INPUT, 3, Buffer.from("go")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const staleProtoBIdx = yield* staleProtoBCheck.ownUserInputIndex!();
      const staleProtoCIdx = yield* staleProtoCCheck.ownUserInputIndex!();
      assert.isDefined(staleProtoBIdx);
      assert.isDefined(staleProtoCIdx);
      assert.isAbove(
        staleProtoCIdx!,
        staleProtoBIdx!,
        "B must own its mixed-field row and C must own its later row",
      );
      assert.equal(
        yield* staleProtoCCheck(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true, boundErrorToOwnUserInput: true },
        ),
        "completed",
        "C must complete cleanly after retrying past the stale mixed-field watcher capture",
      );

      // A stale pre-admission watcher on a 16-entry clean settled chain must not compact the chain
      // during capture, claim the prior prompt's input, provide a bogus upper bound, or complete on
      // a delayed planner response without its own user input.
      const cleanStaleSessionId = "session-clean-stale-preadmission";
      const cleanStaleDbPath = path.join(conversations, `${cleanStaleSessionId}.db`);
      let cleanStaleNextIdx = 0;
      const writeCleanStaleSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(cleanStaleDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(cleanStaleNextIdx, type, status, payload);
            cleanStaleNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeCleanStaleSteps([]);
      const cleanStaleChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [] as Array<{
          readonly needle: string;
          settled: boolean;
          maybeRejected: boolean;
          confirmedAbsent: boolean;
        }>,
      };
      const cleanStaleEntry0 = {
        needle: "clean-prompt-0",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanStaleBaseCheck = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        cleanStaleSessionId,
      );
      cleanStaleChain.entries.push(cleanStaleEntry0);
      cleanStaleBaseCheck.attachPromptSequence!({
        chain: cleanStaleChain,
        targetEntry: cleanStaleEntry0,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeCleanStaleSteps([
        [USER_INPUT, 3, Buffer.from("clean-prompt-0")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      let cleanStaleCheck15 = cleanStaleBaseCheck;
      for (let i = 1; i < 16; i += 1) {
        const entry = {
          needle: `clean-prompt-${i}`,
          settled: true,
          maybeRejected: false,
          confirmedAbsent: false,
        };
        const watcher = yield* watchAntigravityPromptOutcome(
          profileDirectory,
          cleanStaleSessionId,
          cleanStaleBaseCheck,
          {
            priorPromptCount: i,
            promptCountBaseline: cleanStaleBaseCheck,
            promptSequence: { chain: cleanStaleChain, targetIndex: i, preAdmission: true },
          },
        );
        cleanStaleChain.entries.push(entry);
        watcher.attachPromptSequence!({
          chain: cleanStaleChain,
          targetEntry: entry,
          targetIndex: i,
        });
        cleanStaleCheck15 = watcher;
        writeCleanStaleSteps([
          [USER_INPUT, 3, Buffer.from(`clean-prompt-${i}`)],
          [PLANNER_RESPONSE, 3, reply],
        ]);
      }
      assert.equal(cleanStaleChain.baseIndex, 0);
      const cleanStaleWatcher = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        cleanStaleSessionId,
        cleanStaleBaseCheck,
        {
          priorPromptCount: 15,
          promptCountBaseline: cleanStaleBaseCheck,
          promptSequence: { chain: cleanStaleChain, targetIndex: 15, preAdmission: true },
        },
      );
      assert.equal(
        cleanStaleChain.baseIndex,
        0,
        "stale preAdmission watcher on a clean settled chain must not compact baseIndex during capture",
      );
      assert.isUndefined(yield* cleanStaleWatcher.ownUserInputIndex!());
      assert.isFalse(yield* cleanStaleWatcher.hasUserInputSinceBaseline!());
      assert.isUndefined(yield* cleanStaleWatcher.errorExclusionIndex!());
      assert.isUndefined(
        yield* cleanStaleCheck15.ownUserInputIndex!(0, {
          stopBeforeUserInputAfter: () => cleanStaleWatcher,
          requireUserInputUpperBound: true,
        }),
        "conflicting stale watcher must report an unresolved upper bound",
      );
      writeCleanStaleSteps([[PLANNER_RESPONSE, 3, reply]]);
      assert.isUndefined(
        yield* cleanStaleWatcher(
          { stopReason: "end_turn" },
          { retired: true, requireUserInputBeforeComplete: true },
        ),
        "stale preAdmission watcher must not complete from a delayed planner response without its own user input",
      );

      // Reusing A's watcher for fallback steers B (confirmedAbsent) and C on an uncompacted chain
      // (baseIndex === 0) must skip confirmed-absent B when computing C's active offset.
      const absentFallbackSessionId = "session-absent-fallback-uncompacted";
      const absentFallbackDbPath = path.join(conversations, `${absentFallbackSessionId}.db`);
      let absentFallbackNextIdx = 0;
      const writeAbsentFallbackSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(absentFallbackDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(absentFallbackNextIdx, type, status, payload);
            absentFallbackNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeAbsentFallbackSteps([]);
      const absentFallbackEntryA = {
        needle: "prompt-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const absentFallbackEntryB = {
        needle: "prompt-b-absent",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: true,
      };
      const absentFallbackEntryC = {
        needle: "prompt-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const absentFallbackChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [absentFallbackEntryA, absentFallbackEntryB, absentFallbackEntryC],
      };
      const absentFallbackCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        absentFallbackSessionId,
      );
      absentFallbackCheckA.attachPromptSequence!({
        chain: absentFallbackChain,
        targetEntry: absentFallbackEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeAbsentFallbackSteps([
        [USER_INPUT, 3, Buffer.from("prompt-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("prompt-c")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(absentFallbackChain.baseIndex, 0);
      assert.equal(
        yield* absentFallbackCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: absentFallbackEntryC,
        }),
        2,
        "explicit target C on an uncompacted chain must skip confirmed-absent B and select C's row",
      );
      writeAbsentFallbackSteps([[USER_INPUT, 3, Buffer.from("prompt-d")]]);
      assert.equal(
        yield* absentFallbackCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: absentFallbackEntryC,
        }),
        2,
        "appending a later row D must not shift explicit target C past its own row",
      );
      assert.equal(
        yield* absentFallbackCheckA.ownUserInputIndex!(2),
        2,
        "delta-only lookup for C on an uncompacted chain must also skip confirmed-absent B",
      );
      assert.isUndefined(
        yield* absentFallbackCheckA.ownUserInputIndex!(1),
        "delta-only lookup for confirmed-absent B must not steal C's row",
      );
      assert.equal(
        yield* absentFallbackCheckA.errorExclusionIndex!(2, {
          targetSequenceEntry: absentFallbackEntryC,
        }),
        2,
        "error exclusion boundary for explicit target C must stay pinned to C's row",
      );

      // Delta-only lookups must stay stable after compaction across a confirmed-absent slot
      // (16 settled entries A..P with B confirmedAbsent and a 503 between C and D).
      const compactedDeltaSessionId = "session-compacted-delta-absent";
      const compactedDeltaDbPath = path.join(conversations, `${compactedDeltaSessionId}.db`);
      let compactedDeltaNextIdx = 0;
      const writeCompactedDeltaSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(compactedDeltaDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(compactedDeltaNextIdx, type, status, payload);
            compactedDeltaNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeCompactedDeltaSteps([]);
      const compactedDelta503 = errorPayload(
        "Error 503, Message: Service Unavailable, Status: 503 Service Unavailable, Details: []",
      );
      const compactedDeltaEntries = Array.from({ length: 16 }, (_, idx) => ({
        needle: `compacted-delta-${idx}`,
        settled: true,
        maybeRejected: false,
        confirmedAbsent: idx === 1,
      }));
      const compactedDeltaChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: compactedDeltaEntries,
      };
      const compactedDeltaCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        compactedDeltaSessionId,
      );
      compactedDeltaCheckA.attachPromptSequence!({
        chain: compactedDeltaChain,
        targetEntry: compactedDeltaEntries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      const compactedDeltaRows: Array<readonly [number, number, Uint8Array | null]> = [];
      let compactedRowC = -1;
      let compactedRowD = -1;
      for (let i = 0; i < 16; i += 1) {
        if (i === 1) continue;
        if (i === 2) compactedRowC = compactedDeltaRows.length;
        if (i === 3) compactedRowD = compactedDeltaRows.length;
        compactedDeltaRows.push([USER_INPUT, 3, Buffer.from(`compacted-delta-${i}`)]);
        if (i === 2) {
          compactedDeltaRows.push([ERROR_MESSAGE, 3, compactedDelta503]);
        } else {
          compactedDeltaRows.push([PLANNER_RESPONSE, 3, reply]);
        }
      }
      writeCompactedDeltaSteps(compactedDeltaRows);
      assert.equal(compactedDeltaChain.baseIndex, 0);
      assert.equal(
        yield* compactedDeltaCheckA.ownUserInputIndex!(2),
        compactedRowC,
        "initial delta-2 lookup from A must select C's row and compact the settled prefix",
      );
      assert.isAbove(
        compactedDeltaChain.baseIndex,
        2,
        "16-entry clean chain must compact past C on the first lookup",
      );
      assert.equal(
        yield* compactedDeltaCheckA.ownUserInputIndex!(2),
        compactedRowC,
        "repeated post-compaction delta-2 lookup from A must still select C (not D)",
      );
      assert.isUndefined(
        yield* compactedDeltaCheckA.ownUserInputIndex!(1),
        "post-compaction delta-1 lookup for confirmed-absent B must remain undefined",
      );
      assert.equal(
        yield* compactedDeltaCheckA.errorExclusionIndex!(1),
        0,
        "post-compaction delta-1 error exclusion for absent B must stay pinned to A's row",
      );
      assert.equal(
        failureOf(
          yield* compactedDeltaCheckA(
            { stopReason: "end_turn" },
            { boundErrorToOwnUserInput: true, userInputOffsetDelta: 2 },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "post-compaction delta-2 check must still catch C's 503 instead of skipping past D",
      );
      assert.equal(
        yield* compactedDeltaCheckA.ownUserInputIndex!(3),
        compactedRowD,
        "post-compaction delta-3 lookup must still resolve D's exact row",
      );

      // Retained confirmed-absent fallback entry on an uncompacted chain [X, A, absent B, C]
      // must compute A's proven predecessor boundary so B never inherits X's older 502.
      const absentPredSessionId = "session-absent-predecessor-boundary";
      const absentPredDbPath = path.join(conversations, `${absentPredSessionId}.db`);
      let absentPredNextIdx = 0;
      const writeAbsentPredSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(absentPredDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(absentPredNextIdx, type, status, payload);
            absentPredNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeAbsentPredSteps([]);
      const absentPredEntryX = {
        needle: "pred-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const absentPredEntryA = {
        needle: "pred-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const absentPredEntryB = {
        needle: "pred-b-absent",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: true,
      };
      const absentPredEntryC = {
        needle: "pred-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const absentPredChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [absentPredEntryX, absentPredEntryA, absentPredEntryB, absentPredEntryC],
      };
      // Watcher for A captured before X committed (startIndex === -1).
      const absentPredCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        absentPredSessionId,
      );
      absentPredCheckA.attachPromptSequence!({
        chain: absentPredChain,
        targetEntry: absentPredEntryA,
        targetIndex: 1,
      });
      writeAbsentPredSteps([
        [USER_INPUT, 3, Buffer.from("pred-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("pred-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("pred-c")],
      ]);
      assert.equal(absentPredChain.baseIndex, 0);
      assert.isUndefined(
        yield* absentPredCheckA.ownUserInputIndex!(1, {
          targetSequenceEntry: absentPredEntryB,
        }),
        "retained confirmed-absent B must keep ownUserInputIndex undefined",
      );
      assert.equal(
        yield* absentPredCheckA.errorExclusionIndex!(1, {
          targetSequenceEntry: absentPredEntryB,
        }),
        2,
        "retained confirmed-absent B must compute A's row as its predecessor boundary",
      );
      assert.isUndefined(
        failureOf(
          yield* absentPredCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              userInputOffsetDelta: 1,
              targetSequenceEntry: absentPredEntryB,
            },
          ),
        ),
        "bounded check for retained absent B must exclude X's 502 before A",
      );
      // Verify the aligned path (when A is still unsettled) also excludes X's 502.
      absentPredEntryA.settled = false;
      assert.equal(
        yield* absentPredCheckA.errorExclusionIndex!(1, {
          targetSequenceEntry: absentPredEntryB,
        }),
        2,
        "aligned check for retained confirmed-absent B must still compute A's predecessor boundary",
      );
      assert.isUndefined(
        failureOf(
          yield* absentPredCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              userInputOffsetDelta: 1,
              targetSequenceEntry: absentPredEntryB,
            },
          ),
        ),
        "aligned bounded check for retained absent B must still exclude X's 502 before A",
      );

      // Failed alignment (e.g. unrecognized payload on D) must not fall back to raw
      // positional offsets that recount confirmed-absent B and shift C onto D's row.
      const failedAlignAbsentSessionId = "session-failed-align-absent-fallback";
      const failedAlignAbsentDbPath = path.join(conversations, `${failedAlignAbsentSessionId}.db`);
      let failedAlignAbsentNextIdx = 0;
      const writeFailedAlignAbsentSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(failedAlignAbsentDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(failedAlignAbsentNextIdx, type, status, payload);
            failedAlignAbsentNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeFailedAlignAbsentSteps([]);
      const failAlignEntryA = {
        needle: "fail-align-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const failAlignEntryB = {
        needle: "fail-align-b-absent",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: true,
      };
      const failAlignEntryC = {
        needle: "fail-align-c",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const failAlignEntryD = {
        needle: "fail-align-d-expected",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const failAlignChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [failAlignEntryA, failAlignEntryB, failAlignEntryC, failAlignEntryD],
      };
      const failAlignCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        failedAlignAbsentSessionId,
      );
      failAlignCheckA.attachPromptSequence!({
        chain: failAlignChain,
        targetEntry: failAlignEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeFailedAlignAbsentSteps([
        [USER_INPUT, 3, Buffer.from("fail-align-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("fail-align-c")],
        [ERROR_MESSAGE, 3, compactedDelta503],
        [USER_INPUT, 3, Buffer.from("unrecognized-d-payload")],
      ]);
      assert.isUndefined(
        yield* failAlignCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: failAlignEntryC,
        }),
        "failed alignment with unsettled C before D must leave C's ownership unresolved instead of claiming D's row",
      );
      assert.equal(
        yield* failAlignCheckA.errorExclusionIndex!(2, {
          targetSequenceEntry: failAlignEntryC,
        }),
        0,
        "failed alignment must still preserve A's clean predecessor boundary before C",
      );
      assert.equal(
        failureOf(
          yield* failAlignCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              userInputOffsetDelta: 2,
              targetSequenceEntry: failAlignEntryC,
            },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "failed alignment must not skip C's 503 by recounting confirmed-absent B and shifting to D",
      );
      // Once C itself is settled (only trailing D is ambiguous/unrecognized), positional fallback
      // must preserve confirmed-absent B and resolve C's exact row (2, not 4).
      failAlignEntryC.settled = true;
      failAlignEntryD.maybeRejected = true;
      assert.equal(
        yield* failAlignCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: failAlignEntryC,
        }),
        2,
        "clean-prefix fallback after failed alignment on trailing D must skip absent B and select C",
      );

      // Failed alignment with an unsettled predecessor B in [A, B unsettled, C, D] and log
      // [A, C, 503, unrecognized D, reply] must NOT count B as a guaranteed input or shift C onto
      // D's row and hide C's 503.
      const unsettledPredSessionId = "session-failed-align-unsettled-pred";
      const unsettledPredDbPath = path.join(conversations, `${unsettledPredSessionId}.db`);
      let unsettledPredNextIdx = 0;
      const writeUnsettledPredSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(unsettledPredDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(unsettledPredNextIdx, type, status, payload);
            unsettledPredNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeUnsettledPredSteps([]);
      const unsettledPredEntryA = {
        needle: "unsettled-pred-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const unsettledPredEntryB = {
        needle: "unsettled-pred-b",
        settled: false,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const unsettledPredEntryC = {
        needle: "unsettled-pred-c",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const unsettledPredEntryD = {
        needle: "unsettled-pred-d-expected",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const unsettledPredChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: [
          unsettledPredEntryA,
          unsettledPredEntryB,
          unsettledPredEntryC,
          unsettledPredEntryD,
        ],
      };
      const unsettledPredCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        unsettledPredSessionId,
      );
      unsettledPredCheckA.attachPromptSequence!({
        chain: unsettledPredChain,
        targetEntry: unsettledPredEntryA,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeUnsettledPredSteps([
        [USER_INPUT, 3, Buffer.from("unsettled-pred-a")],
        [USER_INPUT, 3, Buffer.from("unsettled-pred-c")],
        [ERROR_MESSAGE, 3, compactedDelta503],
        [USER_INPUT, 3, Buffer.from("unrecognized-d-payload")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* unsettledPredCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: unsettledPredEntryC,
        }),
        "failed alignment with unsettled predecessor B must leave C's ownership unresolved instead of claiming D's row",
      );
      assert.equal(
        yield* unsettledPredCheckA.errorExclusionIndex!(2, {
          targetSequenceEntry: unsettledPredEntryC,
        }),
        0,
        "failed alignment with unsettled predecessor B must preserve A's proven predecessor boundary",
      );
      assert.equal(
        failureOf(
          yield* unsettledPredCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              requireUserInputBeforeComplete: true,
              userInputOffsetDelta: 2,
              targetSequenceEntry: unsettledPredEntryC,
            },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "failed alignment with unsettled predecessor B must catch C's 503 instead of completing on D's reply",
      );

      // Alignment overflow (> 128 entries) with unsettled predecessor B in a 131-entry chain must
      // likewise keep C's ownership unresolved and catch C's 503 instead of shifting onto D.
      const overflowUnsettledSessionId = "session-overflow-unsettled-pred";
      const overflowUnsettledDbPath = path.join(conversations, `${overflowUnsettledSessionId}.db`);
      let overflowUnsettledNextIdx = 0;
      const writeOverflowUnsettledSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(overflowUnsettledDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(overflowUnsettledNextIdx, type, status, payload);
            overflowUnsettledNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writeOverflowUnsettledSteps([]);
      const overflowEntries = Array.from({ length: 131 }, (_, idx) => ({
        needle: `overflow-unsettled-${idx}`,
        settled: idx !== 1,
        maybeRejected: false,
        confirmedAbsent: false,
      }));
      const overflowUnsettledChain = {
        anchorStartIndex: undefined as number | undefined,
        baseIndex: 0,
        entries: overflowEntries,
      };
      const overflowCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowUnsettledSessionId,
      );
      overflowCheckA.attachPromptSequence!({
        chain: overflowUnsettledChain,
        targetEntry: overflowEntries[0]!,
        targetIndex: 0,
        anchorAtSelfBaseline: true,
      });
      writeOverflowUnsettledSteps([
        [USER_INPUT, 3, Buffer.from("overflow-unsettled-0")],
        [USER_INPUT, 3, Buffer.from("overflow-unsettled-2")],
        [ERROR_MESSAGE, 3, compactedDelta503],
        [USER_INPUT, 3, Buffer.from("unrecognized-overflow-d")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* overflowCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: overflowEntries[2]!,
        }),
        "131-entry alignment overflow with unsettled predecessor B must leave C's ownership unresolved",
      );
      assert.equal(
        yield* overflowCheckA.errorExclusionIndex!(2, {
          targetSequenceEntry: overflowEntries[2]!,
        }),
        0,
        "131-entry alignment overflow with unsettled predecessor B must preserve A's proven predecessor boundary",
      );
      assert.equal(
        failureOf(
          yield* overflowCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              requireUserInputBeforeComplete: true,
              userInputOffsetDelta: 2,
              targetSequenceEntry: overflowEntries[2]!,
            },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "131-entry alignment overflow must still catch C's 503 instead of completing on D's reply",
      );

      // Failed alignment on [X, A, B maybeRejected, C confirmedAbsent, D] with unrecognized D must
      // retain the proven clean prefix [X, A] as C's error exclusion boundary so C excludes X's 502.
      const partialPrefixSessionId = "session-failed-align-partial-prefix-absent";
      const partialPrefixDbPath = path.join(conversations, `${partialPrefixSessionId}.db`);
      let partialPrefixNextIdx = 0;
      const writePartialPrefixSteps = (
        rows: ReadonlyArray<readonly [number, number, Uint8Array | null]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(partialPrefixDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          for (const [type, status, payload] of rows) {
            insert.run(partialPrefixNextIdx, type, status, payload);
            partialPrefixNextIdx += 1;
          }
        } finally {
          database.close();
        }
      };
      writePartialPrefixSteps([]);
      const partialPrefixEntryX = {
        needle: "partial-prefix-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialPrefixEntryA = {
        needle: "partial-prefix-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialPrefixEntryB = {
        needle: "partial-prefix-b",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const partialPrefixEntryC = {
        needle: "partial-prefix-c-absent",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: true,
      };
      const partialPrefixEntryD = {
        needle: "partial-prefix-d-expected",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const partialPrefixChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [
          partialPrefixEntryX,
          partialPrefixEntryA,
          partialPrefixEntryB,
          partialPrefixEntryC,
          partialPrefixEntryD,
        ],
      };
      const partialPrefixCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        partialPrefixSessionId,
      );
      partialPrefixCheckA.attachPromptSequence!({
        chain: partialPrefixChain,
        targetEntry: partialPrefixEntryA,
        targetIndex: 1,
      });
      writePartialPrefixSteps([
        [USER_INPUT, 3, Buffer.from("partial-prefix-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("partial-prefix-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("unrecognized-d-payload")],
      ]);
      assert.isUndefined(
        yield* partialPrefixCheckA.ownUserInputIndex!(2, {
          targetSequenceEntry: partialPrefixEntryC,
        }),
        "confirmed-absent C must keep ownUserInputIndex undefined on failed alignment",
      );
      assert.equal(
        yield* partialPrefixCheckA.errorExclusionIndex!(2, {
          targetSequenceEntry: partialPrefixEntryC,
        }),
        2,
        "failed alignment encountering maybeRejected B must retain proven clean prefix [X, A] boundary",
      );
      assert.isUndefined(
        failureOf(
          yield* partialPrefixCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              userInputOffsetDelta: 2,
              targetSequenceEntry: partialPrefixEntryC,
            },
          ),
        ),
        "confirmed-absent C must exclude X's older 502 even when alignment fails on D after maybeRejected B",
      );

      // P2 #1: Self-target C's own watcher must preserve proven predecessor boundaries when earlier
      // prompts arrive after baseline capture, on failed alignment, aligned-before-flush, and clean
      // chains — while keeping ownership/completion unresolved and never clamping A's upper bound.
      const selfFloorSessionId = "session-self-target-predecessor-floor";
      const selfFloorDbPath = path.join(conversations, `${selfFloorSessionId}.db`);
      const resetSelfFloorSteps = (rows: ReadonlyArray<readonly [number, number, Buffer]>) => {
        const database = new NodeSqlite.DatabaseSync(selfFloorDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB NOT NULL); DELETE FROM steps;",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          rows.forEach(([type, status, payload], idx) => {
            insert.run(idx, type, status, payload);
          });
        } finally {
          database.close();
        }
      };
      resetSelfFloorSteps([]);
      const selfFloorEntryX = {
        needle: "self-floor-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const selfFloorEntryA = {
        needle: "self-floor-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const selfFloorEntryB = {
        needle: "self-floor-b",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const selfFloorEntryC = {
        needle: "self-floor-c-expected",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const selfFloorChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [selfFloorEntryX, selfFloorEntryA, selfFloorEntryB, selfFloorEntryC],
      };
      const selfFloorBaseX = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        selfFloorSessionId,
      );
      const selfFloorCheckC = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        selfFloorSessionId,
        selfFloorBaseX,
        { priorPromptCount: 3, promptCountBaseline: selfFloorBaseX },
      );
      selfFloorCheckC.attachPromptSequence!({
        chain: selfFloorChain,
        targetEntry: selfFloorEntryC,
        targetIndex: 3,
      });
      // Subcase 1a: Alignment fails on unrecognized C after maybeRejected B.
      resetSelfFloorSteps([
        [USER_INPUT, 3, Buffer.from("self-floor-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("self-floor-a")],
        [PLANNER_RESPONSE, 3, reply],
        [USER_INPUT, 3, Buffer.from("unrecognized-c-payload")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* selfFloorCheckC.ownUserInputIndex!(),
        "self-target C must keep ownUserInputIndex undefined when alignment fails after maybeRejected B",
      );
      assert.equal(
        yield* selfFloorCheckC.errorExclusionIndex!(),
        2,
        "self-target C must retain proven predecessor floor A (idx 2) on failed alignment",
      );
      assert.isUndefined(
        yield* selfFloorCheckC(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "self-target C must exclude X's 502 and stay unresolved instead of completing on failed alignment",
      );

      // Subcase 1b: Aligned match before C flushes after maybeRejected B.
      resetSelfFloorSteps([
        [USER_INPUT, 3, Buffer.from("self-floor-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("self-floor-a")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* selfFloorCheckC.ownUserInputIndex!(),
        "self-target C must keep ownUserInputIndex undefined before C flushes",
      );
      assert.equal(
        yield* selfFloorCheckC.errorExclusionIndex!(),
        2,
        "self-target C must retain aligned predecessor floor A (idx 2) before C flushes",
      );
      assert.isUndefined(
        yield* selfFloorCheckC(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "self-target C must exclude X's 502 before C flushes when aligned after maybeRejected B",
      );

      // Subcase 1c: Clean chain before C flushes — C excludes X's 502 and does not clamp A's upper bound.
      resetSelfFloorSteps([]);
      const cleanFloorBaseX = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        selfFloorSessionId,
      );
      const cleanFloorEntryX = {
        needle: "clean-floor-x",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFloorEntryA = {
        needle: "clean-floor-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFloorEntryC = {
        needle: "clean-floor-c",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const cleanFloorChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [cleanFloorEntryX, cleanFloorEntryA, cleanFloorEntryC],
      };
      const cleanFloorCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        selfFloorSessionId,
        cleanFloorBaseX,
        { priorPromptCount: 1, promptCountBaseline: cleanFloorBaseX },
      );
      cleanFloorCheckA.attachPromptSequence!({
        chain: cleanFloorChain,
        targetEntry: cleanFloorEntryA,
        targetIndex: 1,
      });
      const cleanFloorCheckC = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        selfFloorSessionId,
        cleanFloorBaseX,
        { priorPromptCount: 2, promptCountBaseline: cleanFloorBaseX },
      );
      cleanFloorCheckC.attachPromptSequence!({
        chain: cleanFloorChain,
        targetEntry: cleanFloorEntryC,
        targetIndex: 2,
      });
      resetSelfFloorSteps([
        [USER_INPUT, 3, Buffer.from("clean-floor-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("clean-floor-a")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.isUndefined(
        yield* cleanFloorCheckC.ownUserInputIndex!(),
        "clean-chain self-target C must keep ownUserInputIndex undefined before C flushes",
      );
      assert.equal(
        yield* cleanFloorCheckC.errorExclusionIndex!(),
        2,
        "clean-chain self-target C must retain positional predecessor floor A (idx 2) before C flushes",
      );
      assert.isUndefined(
        yield* cleanFloorCheckC(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputBeforeComplete: true,
            reportProgress: true,
          },
        ),
        "clean-chain self-target C must exclude X's 502 before C flushes",
      );
      const cleanUpper503 = errorPayload(
        "Error 503, Message: Service Unavailable, Status: 503 Service Unavailable, Details: []",
      );
      resetSelfFloorSteps([
        [USER_INPUT, 3, Buffer.from("clean-floor-x")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("clean-floor-a")],
        [ERROR_MESSAGE, 3, cleanUpper503],
      ]);
      const cleanUpperOutcomeA = failureOf(
        yield* cleanFloorCheckA(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            stopBeforeUserInputAfter: () => cleanFloorCheckC,
          },
        ),
      );
      assert.equal(
        cleanUpperOutcomeA?.failure.code,
        "503 Service Unavailable",
        "C's predecessor floor (idx 2) must not clamp A's upper bound and hide A's own 503 at idx 3",
      );

      // P2: An unrelated malformed/unrecognized later prompt D after maybeRejected C must not
      // prevent settled prefix [A, B] from providing B (idx 2) as A's upper bound and catching A's 503.
      const upperFallbackSessionId = "session-upper-bound-settled-prefix-fallback";
      const upperFallbackDbPath = path.join(conversations, `${upperFallbackSessionId}.db`);
      const resetUpperFallbackSteps = (rows: ReadonlyArray<readonly [number, number, Buffer]>) => {
        const database = new NodeSqlite.DatabaseSync(upperFallbackDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB NOT NULL); DELETE FROM steps;",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          rows.forEach(([type, status, payload], idx) => {
            insert.run(idx, type, status, payload);
          });
        } finally {
          database.close();
        }
      };
      resetUpperFallbackSteps([]);
      const upperEntryA = {
        needle: "upper-prefix-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const upperEntryB = {
        needle: "upper-prefix-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const upperEntryC = {
        needle: "upper-prefix-c",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const upperEntryD = {
        needle: "upper-prefix-d-expected",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const upperFallbackChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [upperEntryA, upperEntryB, upperEntryC, upperEntryD],
      };
      const upperCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        upperFallbackSessionId,
      );
      upperCheckA.attachPromptSequence!({
        chain: upperFallbackChain,
        targetEntry: upperEntryA,
        targetIndex: 0,
      });
      const upperCheckB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        upperFallbackSessionId,
        upperCheckA,
        { priorPromptCount: 1, promptCountBaseline: upperCheckA },
      );
      upperCheckB.attachPromptSequence!({
        chain: upperFallbackChain,
        targetEntry: upperEntryB,
        targetIndex: 1,
      });
      const upperCheckC = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        upperFallbackSessionId,
        upperCheckA,
        { priorPromptCount: 2, promptCountBaseline: upperCheckA },
      );
      upperCheckC.attachPromptSequence!({
        chain: upperFallbackChain,
        targetEntry: upperEntryC,
        targetIndex: 2,
      });
      const upper503 = errorPayload(
        "Error 503, Message: Service Unavailable, Status: 503 Service Unavailable, Details: []",
      );
      resetUpperFallbackSteps([
        [USER_INPUT, 3, Buffer.from("upper-prefix-a")],
        [ERROR_MESSAGE, 3, upper503],
        [USER_INPUT, 3, Buffer.from("upper-prefix-b")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("unrecognized-d-payload")],
        [PLANNER_RESPONSE, 3, reply],
      ]);
      assert.equal(
        yield* upperCheckB.ownUserInputIndex!(),
        2,
        "B's own watcher must prove B at idx 2",
      );
      assert.equal(
        failureOf(
          yield* upperCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              stopBeforeUserInputAfter: () => upperCheckB,
            },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "settled prefix [A, B] must preserve B (idx 2) as A's upper bound despite unrecognized D",
      );
      assert.equal(
        failureOf(
          yield* upperCheckA(
            { stopReason: "end_turn" },
            {
              boundErrorToOwnUserInput: true,
              requireUserInputUpperBound: true,
              stopBeforeUserInputAfter: () => upperCheckB,
            },
          ),
        )?.failure.code,
        "503 Service Unavailable",
        "strict upper-bound check must also accept proven settled-prefix B (idx 2)",
      );
      // Control: using maybeRejected C as an upper bound when D breaks alignment must stay conservative.
      assert.isUndefined(
        yield* upperCheckA(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            stopBeforeUserInputAfter: () => upperCheckC,
          },
        ),
        "maybeRejected C must remain ambiguous when full alignment fails on unrecognized D",
      );

      // P2: Successful overflow compaction of a >128-entry chain via unique anchor D must preserve
      // exact resolvedRowIndex for the proven settled prefix [A, B] before maybeRejected C so
      // strict upper-bound checks on A still accept B (idx 2) and catch A's 503.
      const overflowPrefixSessionId = "session-overflow-compact-proven-prefix";
      const overflowPrefixDbPath = path.join(conversations, `${overflowPrefixSessionId}.db`);
      const resetOverflowPrefixSteps = (rows: ReadonlyArray<readonly [number, number, Buffer]>) => {
        const database = new NodeSqlite.DatabaseSync(overflowPrefixDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB NOT NULL); DELETE FROM steps;",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          rows.forEach(([type, status, payload], idx) => {
            insert.run(idx, type, status, payload);
          });
        } finally {
          database.close();
        }
      };
      resetOverflowPrefixSteps([]);
      const overflowPrefixEntryA = {
        needle: "overflow-prefix-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowPrefixEntryB = {
        needle: "overflow-prefix-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowPrefixEntryC = {
        needle: "overflow-prefix-c",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const overflowPrefixEntryD = {
        needle: "overflow-unique-anchor-d",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowPrefixTailEntries = Array.from({ length: 126 }, () => ({
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      }));
      const overflowPrefixChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [
          overflowPrefixEntryA,
          overflowPrefixEntryB,
          overflowPrefixEntryC,
          overflowPrefixEntryD,
          ...overflowPrefixTailEntries,
        ],
      };
      const overflowPrefixCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowPrefixSessionId,
      );
      overflowPrefixCheckA.attachPromptSequence!({
        chain: overflowPrefixChain,
        targetEntry: overflowPrefixEntryA,
        targetIndex: 0,
      });
      const overflowPrefixCheckB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowPrefixSessionId,
        overflowPrefixCheckA,
        { priorPromptCount: 1, promptCountBaseline: overflowPrefixCheckA },
      );
      overflowPrefixCheckB.attachPromptSequence!({
        chain: overflowPrefixChain,
        targetEntry: overflowPrefixEntryB,
        targetIndex: 1,
      });
      resetOverflowPrefixSteps([
        [USER_INPUT, 3, Buffer.from("overflow-prefix-a")],
        [ERROR_MESSAGE, 3, upper503],
        [USER_INPUT, 3, Buffer.from("overflow-prefix-b")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("overflow-unique-anchor-d")],
        ...Array.from({ length: 126 }, () => [USER_INPUT, 3, Buffer.from("continue")] as const),
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const overflowPrefixOutcomeA = failureOf(
        yield* overflowPrefixCheckA(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputUpperBound: true,
            stopBeforeUserInputAfter: () => overflowPrefixCheckB,
          },
        ),
      );
      assert.isAtLeast(
        overflowPrefixChain.baseIndex,
        3,
        "overflow unique anchor D must compact the >128-entry chain prefix",
      );
      assert.equal(
        yield* overflowPrefixCheckB.ownUserInputIndex!(),
        2,
        "compacted proven settled prefix must preserve B's exact row index (2)",
      );
      assert.equal(
        overflowPrefixOutcomeA?.failure.code,
        "503 Service Unavailable",
        "strict upper-bound check on A must accept proven compacted B (idx 2) and catch A's 503",
      );

      // P2: Overflow compaction must also preserve exact resolvedRowIndex for B when a newly
      // proven absent entry X precedes B ([A, X maybeRejected, B, unique D, 127 x "continue"]),
      // and must give X a proven resolvedAbsentSuccessor pointing to B (idx 2).
      const overflowAbsentBeforeBSessionId = "session-overflow-compact-absent-before-b";
      const overflowAbsentBeforeBDbPath = path.join(
        conversations,
        `${overflowAbsentBeforeBSessionId}.db`,
      );
      const resetOverflowAbsentBeforeBSteps = (
        rows: ReadonlyArray<readonly [number, number, Buffer]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(overflowAbsentBeforeBDbPath);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status INTEGER NOT NULL, step_payload BLOB NOT NULL); DELETE FROM steps;",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
          );
          rows.forEach(([type, status, payload], idx) => {
            insert.run(idx, type, status, payload);
          });
        } finally {
          database.close();
        }
      };
      resetOverflowAbsentBeforeBSteps([]);
      const overflowAbsentEntryA = {
        needle: "overflow-absent-a",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowAbsentEntryX = {
        needle: "overflow-absent-x-missing",
        settled: true,
        maybeRejected: true,
        confirmedAbsent: false,
      };
      const overflowAbsentEntryB = {
        needle: "overflow-absent-b",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowAbsentEntryD = {
        needle: "overflow-absent-unique-d",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      };
      const overflowAbsentTailEntries = Array.from({ length: 127 }, () => ({
        needle: "continue",
        settled: true,
        maybeRejected: false,
        confirmedAbsent: false,
      }));
      const overflowAbsentBeforeBChain = {
        anchorStartIndex: -1 as number | undefined,
        baseIndex: 0,
        entries: [
          overflowAbsentEntryA,
          overflowAbsentEntryX,
          overflowAbsentEntryB,
          overflowAbsentEntryD,
          ...overflowAbsentTailEntries,
        ],
      };
      const overflowAbsentCheckA = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowAbsentBeforeBSessionId,
      );
      overflowAbsentCheckA.attachPromptSequence!({
        chain: overflowAbsentBeforeBChain,
        targetEntry: overflowAbsentEntryA,
        targetIndex: 0,
      });
      const overflowAbsentCheckX = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowAbsentBeforeBSessionId,
        overflowAbsentCheckA,
        { priorPromptCount: 1, promptCountBaseline: overflowAbsentCheckA },
      );
      overflowAbsentCheckX.attachPromptSequence!({
        chain: overflowAbsentBeforeBChain,
        targetEntry: overflowAbsentEntryX,
        targetIndex: 1,
      });
      const overflowAbsentCheckB = yield* watchAntigravityPromptOutcome(
        profileDirectory,
        overflowAbsentBeforeBSessionId,
        overflowAbsentCheckA,
        { priorPromptCount: 2, promptCountBaseline: overflowAbsentCheckA },
      );
      overflowAbsentCheckB.attachPromptSequence!({
        chain: overflowAbsentBeforeBChain,
        targetEntry: overflowAbsentEntryB,
        targetIndex: 2,
      });
      resetOverflowAbsentBeforeBSteps([
        [USER_INPUT, 3, Buffer.from("overflow-absent-a")],
        [ERROR_MESSAGE, 3, upper503],
        [USER_INPUT, 3, Buffer.from("overflow-absent-b")],
        [ERROR_MESSAGE, 3, BAD_GATEWAY_ERROR],
        [USER_INPUT, 3, Buffer.from("overflow-absent-unique-d")],
        ...Array.from({ length: 127 }, () => [USER_INPUT, 3, Buffer.from("continue")] as const),
        [PLANNER_RESPONSE, 3, reply],
      ]);
      const overflowAbsentOutcomeByB = failureOf(
        yield* overflowAbsentCheckA(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputUpperBound: true,
            stopBeforeUserInputAfter: () => overflowAbsentCheckB,
          },
        ),
      );
      assert.isAtLeast(
        overflowAbsentBeforeBChain.baseIndex,
        3,
        "overflow unique anchor D must compact past A, absent X, and B",
      );
      assert.equal(
        overflowAbsentEntryX.confirmedAbsent,
        true,
        "missing settled maybeRejected X before B must be marked confirmedAbsent",
      );
      assert.equal(
        yield* overflowAbsentCheckB.ownUserInputIndex!(),
        2,
        "B after newly proven absent X must preserve its exact row index (2)",
      );
      assert.equal(
        overflowAbsentOutcomeByB?.failure.code,
        "503 Service Unavailable",
        "strict upper-bound check on A using B after newly absent X must catch A's 503",
      );
      const overflowAbsentOutcomeByX = failureOf(
        yield* overflowAbsentCheckA(
          { stopReason: "end_turn" },
          {
            boundErrorToOwnUserInput: true,
            requireUserInputUpperBound: true,
            stopBeforeUserInputAfter: () => overflowAbsentCheckX,
          },
        ),
      );
      assert.equal(
        overflowAbsentOutcomeByX?.failure.code,
        "503 Service Unavailable",
        "strict upper-bound check on A using newly absent X must resolve X's successor to B (idx 2) and catch A's 503",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
