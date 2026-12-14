import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { TestClock } from "effect/testing";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";

import { MAX_STEP_BYTES } from "./AntigravityChildWork.ts";
import { CHILD, detachedProfile, ROOT, T0 } from "./AntigravityChildWork.testkit.ts";
import { UNPARSED_SCHEDULE_GRACE_MS } from "./AntigravitySchedule.ts";
import {
  type AntigravitySessionLogWatcherOptions,
  makeAntigravitySessionLogWatcher,
} from "./AntigravityTurnOutcome.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const TOOL = 8;
const ERROR_MESSAGE = 17;

const varint = (value: number) => {
  const bytes: Array<number> = [];
  while (value >= 0x80) {
    bytes.push((value & 0x7f) | 0x80);
    value = Math.floor(value / 0x80);
  }
  bytes.push(value);
  return Buffer.from(bytes);
};
const field = (number: number, body: Uint8Array) =>
  Buffer.concat([varint(number * 8 + 2), varint(body.length), body]);
// Step metadata (5) with its created_at (1) in seconds.
const stepMetadata = (createdAtSeconds: number, ...rest: ReadonlyArray<Uint8Array>) =>
  field(
    5,
    Buffer.concat([field(1, Buffer.concat([varint(1 * 8), varint(createdAtSeconds)])), ...rest]),
  );

const markPrompt = (
  profileDirectory: string,
  sessionId: string,
  options?: AntigravitySessionLogWatcherOptions,
) => makeAntigravitySessionLogWatcher(profileDirectory, sessionId, options).markPrompt();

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
// Claude models draw on the third-party meter, apart from Gemini's, so the refusal names it.
const THIRD_PARTY_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Third-party quota reached., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[model:claude-opus-5-5-high quotaResetDelay:4h7m28.886792931s quotaResetTimeStamp:2026-11-27T05:07:05Z uiMessage:true] reason:QUOTA_EXHAUSTED]]",
);
// A model of no known family leaves the quota to the turn's model.
const UNKNOWN_MODEL_QUOTA_ERROR = errorPayload(
  "Error 429, Message: Quota reached., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[model:tab-flash-lite quotaResetTimeStamp:2026-11-27T05:07:05Z] reason:QUOTA_EXHAUSTED]]",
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
// The agent's local proxy could not reach Google; Go renders a non-JSON body's status line as Status.
const BACKEND_UNREACHABLE_ERROR = errorPayload(
  "model unreachable: Error 502, Message: Bad Gateway: Failed to connect to backend API, Status: 502 Bad Gateway, Details: []",
);
// Mid-reply, the same proxy writes a second status line into the open stream.
const BROKEN_STREAM_ERROR = errorPayload(
  "iterateResponseStream: invalid stream chunk: HTTP/1.0 502 Bad Gateway\r\nServer: BaseHTTP/0.6 Python/3.14.8\r\nContent-Length: 20",
);
const UNAVAILABLE_ERROR = errorPayload(
  "Error 503, Message: The service is currently unavailable., Status: UNAVAILABLE, Details: []",
);
const UNKNOWN_ERROR = errorPayload(
  "trajectory converter lost the cascade token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
);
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

describe("AntigravitySessionLogWatcher outcome", () => {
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
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)",
          );
          for (const [type, payload] of steps) insert.run(nextIndex++, type, payload);
        } finally {
          database.close();
        }
      };
      const watcher = makeAntigravitySessionLogWatcher(profileDirectory, sessionId);
      const turn = (
        steps: ReadonlyArray<readonly [number, Uint8Array]>,
        result: EffectAcpSchema.PromptResponse = { stopReason: "end_turn" },
        options?: { readonly retired?: boolean; readonly model?: string },
      ) =>
        Effect.gen(function* () {
          const log = yield* watcher.markPrompt();
          appendSteps(steps);
          return yield* log.outcome(result, options?.model ?? "gemini-4-neon", options);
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
          modelScope: "gemini-default",
        }),
      );
      assert.deepInclude(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, STATUS_QUOTA_ERROR],
        ]))?.failure,
        { class: "usage_limit", resetAt: "1970-01-01T00:04:42.000Z", modelScope: "gemini-default" },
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
            modelScope: "gemini-default",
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
        // The JSON body names the refused model as the Go map does.
        assert.equal(
          (yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, jsonQuotaError({ model: "claude-opus-5-5-high" }, compact)],
          ]))?.failure.modelScope,
          "third-party",
        );
      }
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, THIRD_PARTY_QUOTA_ERROR],
        ]),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "RESOURCE_EXHAUSTED",
          retryable: true,
          resetAt: "2026-11-27T05:07:05.000Z",
          modelScope: "third-party",
        }),
      );
      assert.equal(
        (yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, UNKNOWN_MODEL_QUOTA_ERROR],
        ]))?.failure.modelScope,
        "gemini-default",
      );
      // An unresolved default could run on any quota, so its refusal holds the whole account.
      assert.isUndefined(
        (yield* turn(
          [
            [USER_INPUT, input],
            [ERROR_MESSAGE, QUOTA_ERROR],
          ],
          undefined,
          { model: ANTIGRAVITY_DEFAULT_MODEL },
        ))?.failure.modelScope,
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
          modelScope: "gemini-default",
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
          class: "transport_error",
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
      // A proxy's 5xx and Google's outages are transport errors the orchestrator continues, and
      // any other error keeps its first line.
      const failed = (error: Uint8Array) =>
        turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
      assert.deepEqual(
        yield* failed(BACKEND_UNREACHABLE_ERROR),
        reusable({
          class: "transport_error",
          message: "Bad Gateway: Failed to connect to backend API",
          code: "502",
          retryable: true,
        }),
      );
      assert.deepEqual(
        yield* failed(BROKEN_STREAM_ERROR),
        reusable({
          class: "transport_error",
          message: "iterateResponseStream: invalid stream chunk: HTTP/1.0 502 Bad Gateway",
          code: "broken_stream_5xx",
          retryable: true,
        }),
      );
      assert.deepEqual(
        yield* failed(UNAVAILABLE_ERROR),
        reusable({
          class: "transport_error",
          message: "The service is currently unavailable.",
          code: "UNAVAILABLE",
          retryable: true,
        }),
      );
      const unknown = (yield* failed(UNKNOWN_ERROR))?.failure;
      assert.match(unknown!.message, /^trajectory converter lost the cascade/);
      assert.notInclude(unknown!.message, "ghp_abcdefghijklmnopqrstuvwxyz0123456789");
      assert.notInclude(unknown!.message, "stack trace");
      assert.isNull(unknown!.retryable);
      // A payload without the harness's error line gives no text to keep.
      assert.equal(
        (yield* failed(Buffer.from("opaque")))?.failure.message,
        "Antigravity stopped this turn because of an error.",
      );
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
          modelScope: "gemini-default",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reads the prompt's latest error step that no finished reply followed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "4c1d2e3f-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const watcher = makeAntigravitySessionLogWatcher(profileDirectory, sessionId);
      const append = (steps: ReadonlyArray<readonly [number, number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${sessionId}.db`));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)",
          );
          for (const [type, status, payload] of steps) insert.run(type, status, payload);
        } finally {
          database.close();
        }
      };
      const turn = (
        steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
        options?: { readonly retired?: boolean },
      ) =>
        Effect.gen(function* () {
          const log = yield* watcher.markPrompt();
          append(steps);
          return yield* log.outcome({ stopReason: "end_turn" }, "gemini-4-neon", options);
        });
      const DONE = 3;
      const RUNNING = 2;
      const createdAt = Date.parse("2026-12-01T09:00:00Z") / 1_000;
      const rateLimitText = new TextDecoder().decode(RATE_LIMIT_ERROR);
      // A whole error step carries its creation time; a relative delay counts from it.
      const stampedRateLimit = Buffer.concat([
        stepMetadata(createdAt),
        field(19, Buffer.from(rateLimitText)),
      ]);
      yield* TestClock.setTime(Date.parse("2026-12-01T10:00:00Z"));

      // Steps the agent adds after its error do not hide it.
      assert.equal(
        (yield* turn([
          [USER_INPUT, DONE, Buffer.from("Run the fixture.")],
          [ERROR_MESSAGE, DONE, QUOTA_ERROR],
          [TOOL, DONE, Buffer.from("checkpoint")],
          [PLANNER_RESPONSE, RUNNING, Buffer.from("partial")],
        ]))?.failure.class,
        "usage_limit",
      );
      // A finished reply after the error means the agent recovered.
      assert.isUndefined(
        yield* turn([
          [ERROR_MESSAGE, DONE, QUOTA_ERROR],
          [PLANNER_RESPONSE, DONE, Buffer.from("Recovered.")],
        ]),
      );
      // The step's own time anchors the reset, even for a prompt the watchdog retired.
      for (const retired of [false, true]) {
        assert.equal(
          (yield* turn([[ERROR_MESSAGE, DONE, stampedRateLimit]], { retired }))?.failure.resetAt,
          "2026-12-01T09:00:42.000Z",
        );
      }
      // A step past the read bound is read for its text only, so the reset counts from now.
      const oversized = Buffer.concat([
        stepMetadata(createdAt),
        field(19, Buffer.from(rateLimitText)),
        field(20, Buffer.alloc(MAX_STEP_BYTES)),
      ]);
      assert.deepInclude((yield* turn([[ERROR_MESSAGE, DONE, oversized]]))?.failure, {
        class: "usage_limit",
        resetAt: "2026-12-01T10:00:42.000Z",
      });
      assert.isUndefined(
        (yield* turn([[ERROR_MESSAGE, DONE, oversized]], { retired: true }))?.failure.resetAt,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  // File symlinks need Developer Mode or elevation on Windows.
  it.effect.skipIf(!symlinksSupported)("reads only this session's own unlinked log", () =>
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
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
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
      const linked = yield* markPrompt(profileDirectory, own);
      append(peer, ERROR_MESSAGE, QUOTA_ERROR);
      assert.isUndefined(linked.startIndex);
      assert.isUndefined(yield* linked.outcome({ stopReason: "end_turn" }, "claude-opus-5-5"));
      assert.equal(
        (yield* linked.outcome({ stopReason: "refusal" }, "claude-opus-5-5"))?.failure.class,
        "usage_limit",
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("keeps a typed refusal when the session log is unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(conversations, { recursive: true });
      const own = "e6aba774-5472-4277-b6ee-27b2e05570a7";

      // An unreadable log gives no evidence, but the agent's typed refusal still fails the turn,
      // holding the meter of the turn's model.
      yield* fs.writeFileString(path.join(conversations, `${own}.db`), "not a database");
      const corrupt = yield* markPrompt(profileDirectory, own);
      assert.isUndefined(yield* corrupt.outcome({ stopReason: "end_turn" }, "claude-opus-5-5"));
      assert.deepEqual(
        yield* corrupt.outcome({ stopReason: "refusal" }, "claude-opus-5-5"),
        reusable({
          class: "usage_limit",
          message: "You have reached your Antigravity quota for this period.",
          code: "QUOTA_EXHAUSTED",
          retryable: true,
          modelScope: "third-party",
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("AntigravitySessionLogWatcher prompt steps", () => {
  // Step.planner_response (20) with its reply (1) and, when it acts, a tool call (7).
  const reply = (text: string, toolCall?: string) =>
    field(
      20,
      Buffer.concat([
        field(1, Buffer.from(text)),
        ...(toolCall === undefined ? [] : [field(7, field(2, Buffer.from(toolCall)))]),
      ]),
    );
  const DONE = 3;
  const RUNNING = 2;
  const FAILED = 7;
  const INVOKE_SUBAGENT = 127;
  // A native `schedule` call: GENERIC step metadata (5) with created_at (1) and the call (4).
  const SCHEDULE = 132;
  const TIMER_RUNNING = 6;
  const scheduleStep = (createdAtSeconds: number, args: unknown, name = "schedule") =>
    stepMetadata(
      createdAtSeconds,
      field(
        4,
        Buffer.concat([
          field(1, Buffer.from("call-1")),
          field(2, Buffer.from(name)),
          field(3, Buffer.from(JSON.stringify(args))),
        ]),
      ),
    );
  const CREATED_AT = Date.parse("2026-11-30T13:38:12Z") / 1_000;

  it.effect(
    "reports an answer only when the prompt's last step is a finished reply with no tool call",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "0c7e8a51-8f87-4a4e-9a3e-5d2f6b1c9d10";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const append = (session: string, type: number, status: number, payload: Uint8Array) => {
          const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${session}.db`));
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
            );
            database
              .prepare(
                "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
              )
              .run(type, status, payload);
          } finally {
            database.close();
          }
        };
        const answeredAfter = (
          steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
          session = sessionId,
        ) =>
          Effect.gen(function* () {
            const { answered } = yield* markPrompt(profileDirectory, session);
            for (const [type, status, payload] of steps) append(session, type, status, payload);
            return yield* answered;
          });

        // The log is created by the prompt itself.
        assert.isTrue(yield* answeredAfter([[PLANNER_RESPONSE, DONE, reply("All done.")]]));
        // Narration that still calls a tool is not the end of the turn.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, reply("Editing now.", "replace_file_content")],
          ]),
        );
        // The edited reply counts as the reply.
        assert.isTrue(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, field(20, field(8, Buffer.from("Edited reply.")))],
          ]),
        );
        // A blank reply is no answer.
        assert.isFalse(yield* answeredAfter([[PLANNER_RESPONSE, DONE, reply(" \n")]]));
        // A finished reply followed by a tool step is not the last word.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, reply("Here it is.")],
            [TOOL, DONE, Buffer.from("tool")],
          ]),
        );
        // A reply that is not valid text proves nothing.
        assert.isFalse(
          yield* answeredAfter([
            [PLANNER_RESPONSE, DONE, field(20, field(1, Buffer.from([0xff, 0xfe])))],
          ]),
        );
        // A reply still streaming is not finished.
        assert.isFalse(
          yield* answeredAfter(
            [[PLANNER_RESPONSE, RUNNING, reply("Partial")]],
            "5b0c1f2e-1d6a-4c1b-9a77-0f3e2d4c5b61",
          ),
        );
        // A reply saying it waits on a background command that is still running is not the end.
        assert.isFalse(
          yield* answeredAfter(
            [
              [TOOL, RUNNING, Buffer.from("command")],
              [PLANNER_RESPONSE, DONE, reply("The build is running; I'll report when it ends.")],
            ],
            "6e1d2a3b-4c5d-4e6f-8a9b-0c1d2e3f4a5b",
          ),
        );
        // Nor is one waiting on a subagent it launched, which reports back into the prompt.
        assert.isFalse(
          yield* answeredAfter(
            [
              [INVOKE_SUBAGENT, DONE, Buffer.from("subagent")],
              [PLANNER_RESPONSE, DONE, reply("Waiting for the research subagent.")],
            ],
            "7f2e3b4c-5d6e-4f70-9b8c-1d2e3f4a5b6c",
          ),
        );
        // A failed step earlier in the session leaves nothing running.
        assert.isTrue(
          yield* answeredAfter(
            [
              [ERROR_MESSAGE, FAILED, Buffer.from("error")],
              [PLANNER_RESPONSE, DONE, reply("Recovered and done.")],
            ],
            "8a3f4c5d-6e7f-4081-8c9d-2e3f4a5b6c7d",
          ),
        );
        // A prompt that added no steps has no answer, even after an earlier answered turn.
        assert.isFalse(yield* answeredAfter([]));
        // Another session's answer, or timer, is not this session's.
        const unreadable = yield* markPrompt(profileDirectory, "not/a-session");
        assert.isFalse(yield* unreadable.answered);
        assert.isUndefined(yield* unreadable.pendingTimer(undefined));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  const sessionLogIn = Effect.fn("sessionLogIn")(function* (profileDirectory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversations, { recursive: true });
    const append = (session: string, type: number, status: number, payload: Uint8Array) => {
      const database = new NodeSqlite.DatabaseSync(path.join(conversations, `${session}.db`));
      try {
        database.exec(
          "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
        );
        database
          .prepare(
            "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
          )
          .run(type, status, payload);
      } finally {
        database.close();
      }
    };
    return { profileDirectory, append };
  });
  const timerLog = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* sessionLogIn(yield* fs.makeTempDirectoryScoped());
  });

  const timerOf = (
    profileDirectory: string,
    sessionId: string,
    options?: { readonly referenceTime?: () => number | undefined },
  ) =>
    markPrompt(profileDirectory, sessionId).pipe(
      Effect.map((log) => {
        assert.isDefined(log.startIndex, "the log was not readable");
        return Effect.suspend(() => log.pendingTimer(options?.referenceTime?.()));
      }),
    );

  it.effect("does not let a timer left unfinished after it was due hold an answered prompt", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "9b4a5d6e-7f80-4192-8dae-3f4a5b6c7d8e";
      // A cancelled prompt left its 15-minute timer unfinished in the log.
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }),
      );
      const { answered } = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, PLANNER_RESPONSE, DONE, reply("All done."));
      yield* TestClock.setTime((CREATED_AT + 600) * 1_000);
      assert.isFalse(yield* answered, "a timer still due keeps the prompt open");
      yield* TestClock.setTime((CREATED_AT + 901) * 1_000);
      assert.isTrue(yield* answered, "a timer past due holds nothing");

      // The prompt's own timer that never fired is a stall, not an answer, even after the
      // finished reply that follows it.
      const own = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 60 }));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("I'll check back in a minute."));
      assert.isFalse(yield* own.answered, "the prompt's own overdue timer holds it open");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("does not let an earlier prompt's schedule no timer has hold an answered prompt", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "0d1e2f3a-0000-4000-8000-0000000000a7";
      // A cancelled prompt left schedules with durations no real timer has.
      for (const DurationSeconds of [0, -60, 2 * 60 * 60 + 1, 1e308]) {
        append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds }));
      }
      yield* TestClock.setTime(CREATED_AT * 1_000);
      const later = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, PLANNER_RESPONSE, DONE, reply("All done."));
      assert.isTrue(
        yield* later.answered,
        "an earlier prompt's out-of-range schedule holds nothing",
      );

      const own = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 0 }));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("I'll check back."));
      assert.isFalse(yield* own.answered, "the prompt's own unfinished schedule holds it open");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("keeps an answered prompt open while a subagent an earlier turn launched works", () =>
    Effect.gen(function* () {
      const children = yield* detachedProfile();
      const { append } = yield* sessionLogIn(children.profile);
      append(ROOT, INVOKE_SUBAGENT, DONE, Buffer.from("subagent"));
      append(ROOT, PLANNER_RESPONSE, DONE, reply("The research subagent is on it."));
      yield* children.child(CHILD, "call_child");
      yield* children.transcript(
        CHILD,
        [{ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "reading" }],
        T0 + 30_000,
      );
      yield* TestClock.setTime(T0 + 60_000);
      const later = yield* markPrompt(children.profile, ROOT);
      append(ROOT, PLANNER_RESPONSE, DONE, reply("All done."));
      yield* children.settle;
      assert.isFalse(yield* later.answered, "the earlier turn's subagent still works");

      yield* children.report(CHILD, "report", T0 + 90_000);
      yield* TestClock.setTime(T0 + 120_000);
      yield* children.settle;
      assert.isTrue(yield* later.answered, "a subagent that reported holds nothing");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("reads when the prompt's latest unfinished native timer is due", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "ac5b6e7f-8091-42a3-9ebf-4a5b6c7d8e9f";
      // A timer from before the prompt is not the prompt's own.
      append(sessionId, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 60 }));
      const pendingTimer = yield* timerOf(profileDirectory, sessionId);
      assert.isUndefined(yield* pendingTimer);
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }),
      );
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 300 }),
      );
      assert.equal(yield* pendingTimer, (CREATED_AT + 900) * 1_000);

      const other = "bd6c7f80-91a2-43b4-8fc0-5b6c7d8e9fa0";
      const otherTimer = yield* timerOf(profileDirectory, other);
      // A fired timer and another tool are no pending timer.
      append(other, SCHEDULE, DONE, scheduleStep(CREATED_AT, { DurationSeconds: 900 }));
      append(
        other,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: 900 }, "run_command"),
      );
      // So are durations no real timer has: none, negative, or past the two-hour cap.
      for (const DurationSeconds of [0, -60, 2 * 60 * 60 + 1, 1e308]) {
        append(other, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds }));
      }
      assert.isUndefined(yield* otherTimer);
      append(other, SCHEDULE, TIMER_RUNNING, scheduleStep(CREATED_AT, { DurationSeconds: 7_200 }));
      assert.equal(yield* otherTimer, (CREATED_AT + 7_200) * 1_000, "the cap itself is a timer");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "resolves 5-field CronExpression deadlines with progress anchoring, jitter, cap, and validation",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, append } = yield* timerLog;
        const localMs = (hour: number, minute: number, second = 0) => {
          const pad = (value: number) => String(value).padStart(2, "0");
          return DateTime.toEpochMillis(
            DateTime.makeZonedUnsafe(`2026-11-30T${pad(hour)}:${pad(minute)}:${pad(second)}`, {
              timeZone: DateTime.zoneMakeLocal(),
              adjustForTimeZone: true,
            }),
          );
        };
        const createdAtSec = localMs(13, 21, 12) / 1_000;

        // First fire with ExactTiming: true has no jitter; omitted/false adds 10% of period (2m).
        const exactSession = "ce7d8091-a2b3-44c5-9fd1-6c7d8e9fa0b1";
        let referenceTime: number | undefined;
        const exactTimer = yield* timerOf(profileDirectory, exactSession, {
          referenceTime: () => referenceTime,
        });
        append(
          exactSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(createdAtSec, {
            CronExpression: "*/20 * * * *",
            ExactTiming: true,
            MaxIterations: 24,
            Prompt: "check workers",
          }),
        );
        assert.equal(yield* exactTimer, localMs(13, 40, 0), "first exact fire");

        // Progress before step creation still anchors to stepCreatedAtMs.
        referenceTime = localMs(13, 10, 0);
        assert.equal(yield* exactTimer, localMs(13, 40, 0), "anchored to max(created, ref)");

        // Progress after the first tick advances the recurring deadline to the next cycle.
        referenceTime = localMs(13, 40, 30);
        assert.equal(yield* exactTimer, localMs(14, 0, 0), "recurring fire after progress");

        // Keeping referenceTime fixed keeps the deadline fixed so an unfired cron still stalls.
        assert.equal(yield* exactTimer, localMs(14, 0, 0), "fixed ref keeps deadline fixed");

        // Default jitter (ExactTiming omitted) adds bounded jitter (10% of 20m = 2m).
        const jitterSession = "df8e9102-b3c4-45d6-a0e2-7d8e9fa0b1c2";
        let jitterRef: number | undefined;
        const jitterTimer = yield* timerOf(profileDirectory, jitterSession, {
          referenceTime: () => jitterRef,
        });
        append(
          jitterSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(createdAtSec, {
            CronExpression: "*/20 * * * *",
            DurationSeconds: null,
            MaxIterations: 24,
            Prompt: "check workers",
          }),
        );
        assert.equal(yield* jitterTimer, localMs(13, 42, 0), "jittered first fire (+2m)");
        jitterRef = localMs(13, 41, 0);
        assert.equal(yield* jitterTimer, localMs(14, 2, 0), "jittered recurring fire (+2m)");

        // Hourly cron caps jitter at 5 minutes (10% of 60m = 6m -> capped at 5m).
        const hourlySession = "e09fa213-c4d5-46e7-b1f3-8e9fa0b1c2d3";
        const hourlyTimer = yield* timerOf(profileDirectory, hourlySession);
        append(
          hourlySession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(localMs(13, 5, 0) / 1_000, { CronExpression: "0 * * * *" }),
        );
        assert.equal(yield* hourlyTimer, localMs(14, 5, 0), "jitter capped at 5 minutes");

        // Cap at 2 hours: exactly 2h is accepted (capped at anchor + 2h); >2h returns undefined.
        const capSession = "f1a0b324-d5e6-47f8-c204-9fa0b1c2d3e4";
        const capTimer = yield* timerOf(profileDirectory, capSession);
        const noonSec = localMs(12, 0, 0) / 1_000;
        append(
          capSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(noonSec, { CronExpression: "0 */3 * * *" }),
        );
        assert.isUndefined(yield* capTimer, ">2h next fire gives no stall exemption");
        append(
          capSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(noonSec, { CronExpression: "0 */2 * * *" }),
        );
        assert.equal(yield* capTimer, localMs(14, 0, 0), "exactly 2h next fire is capped at 2h");

        // A cron that never fires gives no deadline.
        const impossibleSession = "02b1c435-e6f7-4809-d315-a0b1c2d3e4f5";
        const impossibleTimer = yield* timerOf(profileDirectory, impossibleSession);
        append(
          impossibleSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(createdAtSec, { CronExpression: "0 0 31 2 *" }),
        );
        assert.isUndefined(yield* impossibleTimer);

        // Empty, invalid, 6-field, or mutually exclusive schedules are ones this build cannot
        // read: each gets the bounded grace from its creation.
        for (const [index, args] of [
          { CronExpression: "" },
          { CronExpression: "not a cron" },
          { CronExpression: "60 * * * *" },
          { CronExpression: "*/5 * * * * *" },
          { DurationSeconds: 900, CronExpression: "*/20 * * * *" },
        ].entries()) {
          const unreadSession = `57a6b7c8-0000-4000-8000-00000000000${index}`;
          const unreadTimer = yield* timerOf(profileDirectory, unreadSession);
          append(unreadSession, SCHEDULE, TIMER_RUNNING, scheduleStep(createdAtSec, args));
          assert.equal(
            yield* unreadTimer,
            createdAtSec * 1_000 + UNPARSED_SCHEDULE_GRACE_MS,
            JSON.stringify(args),
          );
        }

        // One-shot DurationSeconds is NOT extended by later stream progress, and proto3 empty/zero
        // defaults on the mutually exclusive field are ignored.
        const durationSession = "13c2d546-f708-491a-e426-b1c2d3e4f506";
        let durationRef: number | undefined = localMs(13, 30, 0);
        const durationTimer = yield* timerOf(profileDirectory, durationSession, {
          referenceTime: () => durationRef,
        });
        append(
          durationSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(createdAtSec, { DurationSeconds: 900, CronExpression: "" }),
        );
        assert.equal(yield* durationTimer, (createdAtSec + 900) * 1_000);
        durationRef = localMs(13, 40, 0);
        assert.equal(yield* durationTimer, (createdAtSec + 900) * 1_000);

        const zeroDurationCronSession = "35e4f768-192a-4b3c-8648-d3e4f5061728";
        const zeroDurationCronTimer = yield* timerOf(profileDirectory, zeroDurationCronSession);
        append(
          zeroDurationCronSession,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(createdAtSec, {
            DurationSeconds: 0,
            CronExpression: "*/20 * * * *",
            ExactTiming: true,
          }),
        );
        assert.equal(
          yield* zeroDurationCronTimer,
          localMs(13, 40, 0),
          "proto3 DurationSeconds: 0 does not reject CronExpression",
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "does not let an abandoned CronExpression from a prior prompt hold an answered prompt once past due",
    () =>
      Effect.gen(function* () {
        const { profileDirectory, append } = yield* timerLog;
        const localMs = (hour: number, minute: number, second = 0) => {
          const pad = (value: number) => String(value).padStart(2, "0");
          return DateTime.toEpochMillis(
            DateTime.makeZonedUnsafe(`2026-11-30T${pad(hour)}:${pad(minute)}:${pad(second)}`, {
              timeZone: DateTime.zoneMakeLocal(),
              adjustForTimeZone: true,
            }),
          );
        };
        const sessionId = "24d3e657-0819-4a2b-f537-c2d3e4f50617";
        append(
          sessionId,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(localMs(13, 21, 0) / 1_000, {
            CronExpression: "*/20 * * * *",
            MaxIterations: 24,
            Prompt: "poll",
          }),
        );
        const { answered } = yield* markPrompt(profileDirectory, sessionId);
        append(sessionId, PLANNER_RESPONSE, DONE, reply("All done."));
        yield* TestClock.setTime(localMs(13, 35, 0));
        assert.isFalse(yield* answered, "prior cron still due keeps prompt open");
        yield* TestClock.setTime(localMs(13, 42, 1));
        assert.isTrue(yield* answered, "abandoned prior cron past due holds nothing");

        // The prompt's own unfired cron stays a stall even past due.
        const own = yield* markPrompt(profileDirectory, sessionId);
        append(
          sessionId,
          SCHEDULE,
          TIMER_RUNNING,
          scheduleStep(localMs(13, 43, 0) / 1_000, {
            CronExpression: "*/20 * * * *",
            ExactTiming: true,
          }),
        );
        append(sessionId, PLANNER_RESPONSE, DONE, reply("I'll check every 20 minutes."));
        yield* TestClock.setTime(localMs(14, 15, 0));
        assert.isFalse(yield* own.answered, "prompt's own overdue cron still holds it open");
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("pins a fresh profile's first log on the read after the prompt creates it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fs.makeTempDirectoryScoped();
      const sessionId = "68b7c8d9-0000-4000-8000-0000000000a1";
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      const writeLog = (
        file: string,
        steps: ReadonlyArray<readonly [number, number, Uint8Array]>,
      ) => {
        const database = new NodeSqlite.DatabaseSync(file);
        try {
          database.exec(
            "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (step_type, status, step_format, step_payload) VALUES (?, ?, 0, ?)",
          );
          for (const [type, status, payload] of steps) insert.run(type, status, payload);
        } finally {
          database.close();
        }
      };
      const watcher = makeAntigravitySessionLogWatcher(profileDirectory, sessionId);

      // Turn 1 of a fresh profile runs before the agent made its conversations folder.
      const first = yield* watcher.markPrompt();
      assert.equal(first.startIndex, -1);
      yield* fs.makeDirectory(conversations, { recursive: true });
      const log = path.join(conversations, `${sessionId}.db`);
      writeLog(log, [
        [USER_INPUT, DONE, Buffer.from("Hi.")],
        [PLANNER_RESPONSE, DONE, reply("Hello.")],
      ]);
      assert.isTrue(yield* first.answered);

      // Another file put in its place later is not the log this prompt read.
      const replacement = path.join(conversations, "replacement.db");
      writeLog(replacement, [[PLANNER_RESPONSE, DONE, reply("Hello.")]]);
      yield* fs.rename(replacement, log);
      assert.isFalse(yield* first.answered);
      assert.equal(
        (yield* watcher.markPrompt()).startIndex,
        1,
        "the next prompt marks the new file",
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("reads past more stale unfinished steps than a query returns", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "79c8d9ea-0000-4000-8000-0000000000b2";
      // A cancelled prompt left its tool steps running in the log.
      for (let index = 0; index < 80; index += 1) {
        append(sessionId, TOOL, RUNNING, Buffer.from(`tool ${index}`));
      }
      const { answered } = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, PLANNER_RESPONSE, DONE, reply("All done."));
      assert.isTrue(yield* answered);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("lets a daemon command the prompt left running end the prompt", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "8ad9eafb-0000-4000-8000-0000000000c3";
      const command = (args: Record<string, unknown>) =>
        scheduleStep(CREATED_AT, { CommandLine: "vp run dev", ...args }, "run_command");

      const daemon = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, TOOL, RUNNING, command({ IsDaemon: true }));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("The dev server is running."));
      assert.isTrue(yield* daemon.answered);
      assert.isUndefined(yield* daemon.pendingTimer(undefined));

      // A command it waits on is no daemon.
      const waiting = yield* markPrompt(profileDirectory, sessionId);
      append(sessionId, TOOL, RUNNING, command({ IsDaemon: false }));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("The build is running."));
      assert.isFalse(yield* waiting.answered);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("gives a schedule it cannot read a bounded grace and reports the drift once", () =>
    Effect.gen(function* () {
      const { profileDirectory, append } = yield* timerLog;
      const drift: Array<string> = [];
      const options: AntigravitySessionLogWatcherOptions = {
        onProtocolDrift: (reason) => Effect.sync(() => drift.push(reason)),
      };
      const sessionId = "9beafb0c-0000-4000-8000-0000000000d4";
      const log = yield* markPrompt(profileDirectory, sessionId, options);
      append(
        sessionId,
        SCHEDULE,
        TIMER_RUNNING,
        scheduleStep(CREATED_AT, { DurationSeconds: "soon", Prompt: "check" }),
      );
      const graceEnds = CREATED_AT * 1_000 + UNPARSED_SCHEDULE_GRACE_MS;
      assert.equal(yield* log.pendingTimer(undefined), graceEnds);
      assert.equal(yield* log.pendingTimer(undefined), graceEnds);
      assert.deepEqual(drift, ["unparsed_arguments"]);
      append(sessionId, PLANNER_RESPONSE, DONE, reply("I'll check soon."));
      assert.isFalse(yield* log.answered, "the prompt's own unread schedule keeps it open");

      // A step with no creation time gets its grace from the prompt's mark.
      const markedAt = Date.parse("2026-12-01T10:00:00Z");
      yield* TestClock.setTime(markedAt);
      const unstampedSession = "acfb0c1d-0000-4000-8000-0000000000e5";
      const unstamped = yield* markPrompt(profileDirectory, unstampedSession, options);
      append(
        unstampedSession,
        SCHEDULE,
        TIMER_RUNNING,
        field(
          5,
          field(
            4,
            Buffer.concat([
              field(1, Buffer.from("call-2")),
              field(2, Buffer.from("schedule")),
              field(3, Buffer.from(JSON.stringify({ DurationSeconds: 60 }))),
            ]),
          ),
        ),
      );
      assert.equal(yield* unstamped.pendingTimer(undefined), markedAt + UNPARSED_SCHEDULE_GRACE_MS);
      assert.deepEqual(drift, ["unparsed_arguments", "missing_created_at"]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  // The read retries sleep on the live clock.
  it.live("keeps the last mark but proves nothing while the agent holds the log locked", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { profileDirectory, append } = yield* timerLog;
      const sessionId = "bd0c1d2e-0000-4000-8000-0000000000f6";
      const file = path.join(
        profileDirectory,
        "antigravity-acp",
        "conversations",
        `${sessionId}.db`,
      );
      append(sessionId, USER_INPUT, DONE, Buffer.from("Hi."));
      append(sessionId, PLANNER_RESPONSE, DONE, reply("Hello."));
      const watcher = makeAntigravitySessionLogWatcher(profileDirectory, sessionId);
      const marked = yield* watcher.markPrompt();
      assert.equal(marked.startIndex, 2);

      const locked = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const writer = new NodeSqlite.DatabaseSync(file);
              writer.exec("BEGIN EXCLUSIVE");
              return writer;
            }),
            (writer) =>
              Effect.sync(() => {
                writer.exec("ROLLBACK");
                writer.close();
              }),
          );
          // A prompt sent while the agent writes starts after the last step read...
          const log = yield* watcher.markPrompt();
          assert.equal(log.startIndex, 2);
          // ...but a locked read is no evidence of an answer, an error or a timer.
          assert.isUndefined(yield* log.outcome({ stopReason: "end_turn" }, "claude-opus-5-5"));
          assert.isUndefined(yield* log.pendingTimer(undefined));
          // A watcher that never read the log has no start at all.
          assert.isUndefined((yield* markPrompt(profileDirectory, sessionId)).startIndex);
          return log;
        }),
      );

      append(sessionId, PLANNER_RESPONSE, DONE, reply("Done."));
      assert.isTrue(yield* marked.answered);
      assert.isFalse(yield* locked.answered, "a start from the watermark proves no answer");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
