import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as EffectAcpSchema from "effect-acp/compat";
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts";

import {
  watchAntigravityPromptOutcome,
  watchAntigravityRunningOutputTokens,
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
const encodeVarint = (value: number): number[] => {
  const bytes: number[] = [];
  let n = value;
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  bytes.push(n);
  return bytes;
};
const encodeLengthField = (field: number, payload: Uint8Array) =>
  Buffer.concat([
    Buffer.from([...encodeVarint((field << 3) | 2), ...encodeVarint(payload.length)]),
    payload,
  ]);
// Native Antigravity step_type=17 protobuf layout: field 24 -> field 3 -> field 2 (message) & field 6 (step id).
const protobufErrorPayload = (
  message: string,
  stepId = "61ff39fa-62a7-47c5-8f4b-34dd03c2b87b-180",
) =>
  encodeLengthField(
    24,
    encodeLengthField(
      3,
      Buffer.concat([
        encodeLengthField(2, Buffer.from(message)),
        encodeLengthField(6, Buffer.from(stepId)),
      ]),
    ),
  );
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
// Gemini rejects a saved empty, corrupted, or malformed media item on every later prompt.
const INVALID_MEDIA_JSON_ERROR = errorPayload(
  `Agent execution terminated due to error.\u0012INVALID_ARGUMENT (code 400): Request failed.\u001aHTTP 400 Bad Request\n\n${JSON.stringify(
    {
      error: {
        code: 400,
        details: [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            domain: "cloudcode-pa.googleapis.com",
            metadata: { error_number: "2011" },
            reason: "INVALID_MEDIA",
          },
        ],
        message: "Media input rejected.",
        status: "INVALID_ARGUMENT",
      },
    },
  )}\n`,
);
const INVALID_MEDIA_GO_MAP_ERROR = errorPayload(
  "Error 400, Message: Media input rejected., Status: INVALID_ARGUMENT, Details: [map[@type:type.googleapis.com/google.rpc.ErrorInfo domain:cloudcode-pa.googleapis.com metadata:map[error_number:2011] reason:INVALID_MEDIA]]",
);
const INVALID_MEDIA_STATUS_ERROR = errorPayload(
  "INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.",
);
const GENERIC_INVALID_ARGUMENT_ERROR = errorPayload(
  "INVALID_ARGUMENT (code 400): Request contains an invalid argument.",
);
const EMPTY_DETAILS_QUOTING_INVALID_MEDIA = errorPayload(
  "Error 400, Message: Unknown field reason:INVALID_MEDIA, Status: INVALID_ARGUMENT, Details: []",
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
// Transport errors trimmed from Antigravity 1.5.27 when a network switch or drop breaks SSE.
// Protobuf field tag 0x32 ('2') follows the message string directly in the native step blob.
const NETWORK_BANNER_EOF_ERROR = Buffer.from(
  'There was a network issue connecting to the server, please try again.\u0012agent executor error: generating and executing: request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
);
const REQUEST_EOF_ERROR = Buffer.from(
  'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF2&419c72e6-5854-4d01-8691-a181bc37a8e0-1',
);
const STREAM_UNEXPECTED_EOF_ERROR = Buffer.from(
  "API error (attempt 1): stream reading error: unexpected EOF2'778b0295-6b4e-4b03-b65f-932f3d10dc43-72",
);
const STREAM_IDLE_TIMEOUT_ERROR = Buffer.from(
  "API error (attempt 1): request failed: stream idle timeout (5m0s): context deadline exceeded2(5a73b415-4a99-488e-8134-6f9bbc556d6f-213",
);
const UNKNOWN_INTERNAL_ERROR = errorPayload("unexpected planner state transition");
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
          const check = yield* watchAntigravityPromptOutcome(profileDirectory, sessionId);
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
      const badGatewayOutcome = yield* turn([
        [USER_INPUT, input],
        [ERROR_MESSAGE, BAD_GATEWAY_ERROR],
      ]);
      assert.deepInclude(badGatewayOutcome?.failure, {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        retryable: true,
      });
      assert.equal(badGatewayOutcome?.resumeWith, "continue");
      // Go harness transport/stream errors decode cleanly from protobuf field 24.3.2 and auto-resume.
      // makeProviderFailure strips URL query strings (`?alt=sse`) when sanitizing diagnostics.
      for (const [raw, expected] of [
        [
          'API error (attempt 2): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF',
          'API error (attempt 2): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent": EOF',
        ],
        [
          "API error (attempt 1): stream reading error: unexpected EOF",
          "API error (attempt 1): stream reading error: unexpected EOF",
        ],
        [
          'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": read tcp 198.18.0.1:55263->198.18.6.107:443: read: connection reset by peer',
          'API error (attempt 1): request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent": read tcp 198.18.0.1:55263->198.18.6.107:443: read: connection reset by peer',
        ],
        [
          "API error (attempt 2): request failed: stream idle timeout (10m0s): context deadline exceeded",
          "API error (attempt 2): request failed: stream idle timeout (10m0s): context deadline exceeded",
        ],
        [
          "API error (attempt 1): request failed: http2: stream error: stream ID 1; INTERNAL_ERROR",
          "API error (attempt 1): request failed: http2: stream error: stream ID 1; INTERNAL_ERROR",
        ],
      ] as const) {
        assert.deepEqual(
          yield* turn([
            [USER_INPUT, input],
            [ERROR_MESSAGE, protobufErrorPayload(raw)],
          ]),
          {
            ...reusable({
              class: "transport_error",
              message: expected,
              code: null,
              retryable: true,
            }),
            resumeWith: "continue",
          },
        );
      }
      // The harness error text leads the payload, but the 16 KiB read cuts off a long Go stack
      // trace after it. The error string must still decode and auto-resume.
      const transport =
        "API error (attempt 1): request failed: http2: stream error: stream ID 1; INTERNAL_ERROR";
      const truncatedPayload = encodeLengthField(
        24,
        encodeLengthField(
          3,
          Buffer.concat([
            encodeLengthField(2, Buffer.from(transport)),
            encodeLengthField(3, Buffer.from("x".repeat(20_000))),
          ]),
        ),
      );
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, truncatedPayload],
        ]),
        {
          ...reusable({
            class: "transport_error",
            message: transport,
            code: null,
            retryable: true,
          }),
          resumeWith: "continue",
        },
      );
      // A lowercase "eof" in an ordinary message is not a transport failure.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, protobufErrorPayload("API error: syntax error before eof")],
        ]),
        reusable({
          class: "provider_error",
          message: "API error: syntax error before eof",
          code: null,
          retryable: null,
        }),
      );
      // Non-transient structured harness errors surface their message without auto-resuming.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, protobufErrorPayload("API error: unsupported parameter")],
        ]),
        reusable({
          class: "provider_error",
          message: "API error: unsupported parameter",
          code: null,
          retryable: null,
        }),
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
      // Raw Antigravity 1.5.27 transport drops (including protobuf tags glued after EOF and
      // network issue banners) classify as retryable transport errors and auto-resume.
      for (const error of [
        NETWORK_BANNER_EOF_ERROR,
        REQUEST_EOF_ERROR,
        STREAM_UNEXPECTED_EOF_ERROR,
        STREAM_IDLE_TIMEOUT_ERROR,
      ]) {
        const outcome = failureOf(
          yield* turn([
            [USER_INPUT, input],
            [PLANNER_RESPONSE, reply],
            [TOOL, reply],
            [ERROR_MESSAGE, error],
          ]),
        );
        assert.equal(outcome?.failure.class, "transport_error");
        assert.equal(outcome?.failure.retryable, true);
        assert.equal(outcome?.threadDisposition, "reusable");
        assert.equal(outcome?.resumeWith, "continue");
      }
      // Unrecognized non-HTTP errors still fall back to a generic non-auto-resuming provider error.
      assert.deepEqual(
        yield* turn([
          [USER_INPUT, input],
          [PLANNER_RESPONSE, reply],
          [ERROR_MESSAGE, UNKNOWN_INTERNAL_ERROR],
        ]),
        reusable({
          class: "provider_error",
          message: "Antigravity stopped this turn because of an error.",
          code: null,
          retryable: null,
        }),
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
      // Saved history the harness or the model refuses fails every later prompt.
      for (const [error, code] of [
        [MISSING_SIGNATURE_ERROR, "INVALID_THINKING_SIGNATURE"],
        [INVALID_SIGNATURE_ERROR, "INVALID_THINKING_SIGNATURE"],
        [INVALID_MEDIA_JSON_ERROR, "INVALID_MEDIA"],
        [INVALID_MEDIA_GO_MAP_ERROR, "INVALID_MEDIA"],
        [INVALID_MEDIA_STATUS_ERROR, "INVALID_MEDIA"],
      ] as const) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, code);
        assert.equal(outcome?.threadDisposition, "broken");
      }
      // Other 400s, including ones that only quote INVALID_MEDIA, stay reusable.
      for (const [error, code] of [
        [GENERIC_INVALID_ARGUMENT_ERROR, "INVALID_ARGUMENT"],
        [EMPTY_DETAILS_QUOTING_INVALID_MEDIA, "INVALID_ARGUMENT"],
      ] as const) {
        const outcome = yield* turn([
          [USER_INPUT, input],
          [ERROR_MESSAGE, error],
        ]);
        assert.equal(outcome?.failure.code, code);
        assert.equal(outcome?.threadDisposition, "reusable");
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

  it.effect("accumulates running turn output tokens from new gen_metadata rows only", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-output-tokens-" });
      const conversations = path.join(root, "antigravity-acp", "conversations");
      yield* fs.makeDirectory(path.join(root, "antigravity-acp"), { recursive: true });
      const sessionId = "session-live-speed";
      const file = path.join(conversations, `${sessionId}.db`);

      const varint = (value: number): number[] => {
        const bytes: number[] = [];
        let n = value;
        while (n >= 0x80) {
          bytes.push((n & 0x7f) | 0x80);
          n >>>= 7;
        }
        bytes.push(n);
        return bytes;
      };
      const fieldVarint = (field: number, value: number) => [
        ...varint((field << 3) | 0),
        ...varint(value),
      ];
      const fieldBytes = (field: number, payload: number[]) => [
        ...varint((field << 3) | 2),
        ...varint(payload.length),
        ...payload,
      ];
      const genRow = (usage: {
        output?: number;
        thinking?: number;
        text?: number;
        retryOutput?: number;
      }) => {
        const primary = [
          ...(usage.output === undefined ? [] : fieldVarint(3, usage.output)),
          ...(usage.thinking === undefined ? [] : fieldVarint(9, usage.thinking)),
          ...(usage.text === undefined ? [] : fieldVarint(10, usage.text)),
        ];
        const retry =
          usage.retryOutput === undefined
            ? []
            : fieldBytes(17, fieldBytes(2, fieldVarint(3, usage.retryOutput)));
        return Uint8Array.from(fieldBytes(1, [...fieldBytes(4, primary), ...retry]));
      };

      const insertRow = (idx: number, data: Uint8Array) => {
        const database = new NodeSqlite.DatabaseSync(file);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)",
          );
          database.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(idx, data);
        } finally {
          database.close();
        }
      };

      // Turn 1 starts before `conversations/` or the DB exists.
      const readTurn1 = yield* watchAntigravityRunningOutputTokens(root, sessionId);
      assert.isUndefined(yield* readTurn1);
      yield* fs.makeDirectory(conversations, { recursive: true });
      // Duplicate retry usage in field 17 must not double-count field 4.
      insertRow(0, genRow({ output: 400, thinking: 150, text: 250, retryOutput: 400 }));
      assert.equal(yield* readTurn1, 400);
      insertRow(1, genRow({ thinking: 120, text: 80 }));
      assert.equal(yield* readTurn1, 600);
      // No new rows keeps the accumulated total stable.
      assert.equal(yield* readTurn1, 600);

      // Turn 2 starts after idx 1 and must ignore Turn 1's rows.
      const readTurn2 = yield* watchAntigravityRunningOutputTokens(root, sessionId);
      assert.isUndefined(yield* readTurn2);
      insertRow(2, genRow({ output: 325 }));
      assert.deepEqual(
        yield* Effect.all([readTurn2, readTurn2], { concurrency: "unbounded" }),
        [325, 325],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "marks a retired prompt completed only for a final DONE planner response without tool calls",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* fs.makeTempDirectoryScoped();
        const sessionId = "b8c4a0d2-3d17-42b0-9a14-0e7d6c5b4a32";
        const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const varint = (value: number) => {
          const bytes: number[] = [];
          let remaining = value;
          do {
            let byte = remaining & 0x7f;
            remaining >>>= 7;
            if (remaining > 0) byte |= 0x80;
            bytes.push(byte);
          } while (remaining > 0);
          return Buffer.from(bytes);
        };
        const protoField = (field: number, body: Uint8Array) =>
          Buffer.concat([varint((field << 3) | 2), varint(body.length), body]);
        const finalPlannerPayload = protoField(20, protoField(1, Buffer.from("All done.")));
        const toolCallPlannerPayload = protoField(
          20,
          Buffer.concat([
            protoField(1, Buffer.from("Running command.")),
            protoField(7, protoField(1, Buffer.from("call_1"))),
          ]),
        );
        let nextIndex = 0;
        const runRetired = (
          steps: ReadonlyArray<readonly [number, number, number, Uint8Array]>,
          steered = false,
        ) =>
          Effect.gen(function* () {
            const turnStart = steered
              ? yield* watchAntigravityPromptOutcome(profileDirectory, sessionId)
              : undefined;
            const check = yield* watchAntigravityPromptOutcome(
              profileDirectory,
              sessionId,
              turnStart,
            );
            const database = new NodeSqlite.DatabaseSync(
              path.join(conversations, `${sessionId}.db`),
            );
            try {
              database.exec(
                "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
              );
              const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)");
              for (const [type, status, format, payload] of steps) {
                insert.run(nextIndex++, type, status, format, payload);
              }
            } finally {
              database.close();
            }
            return yield* check({ stopReason: "end_turn" }, { retired: true });
          });

        assert.equal(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Continue")],
            [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
          ]),
          "completed",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Run command")],
            [PLANNER_RESPONSE, 3, 0, toolCallPlannerPayload],
          ]),
          "a DONE planner response that issued tool calls has not finished the turn",
        );
        assert.isUndefined(
          yield* runRetired([
            [USER_INPUT, 3, 0, Buffer.from("Still thinking")],
            [PLANNER_RESPONSE, 2, 0, finalPlannerPayload],
          ]),
        );
        assert.isUndefined(
          yield* runRetired([[PLANNER_RESPONSE, 3, 0, finalPlannerPayload]], true),
          "a steered prompt's final reply counts only after agy reads the steer",
        );
        assert.equal(
          yield* runRetired(
            [
              [USER_INPUT, 3, 0, Buffer.from("Keep it brief")],
              [PLANNER_RESPONSE, 3, 0, finalPlannerPayload],
            ],
            true,
          ),
          "completed",
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
