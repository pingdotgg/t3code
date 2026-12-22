import { assert, it } from "@effect/vitest";
import { classifyCodexManagedError, isCodexRejectedAudioInput } from "./CodexManagedErrors.ts";
it("maps streamed failures to safe actionable messages and reconnect decisions", () => {
  assert.deepEqual(
    classifyCodexManagedError({
      error: {
        code: "subscription_sharing_v2_invalid_user",
        message: "opaque token dummy-sensitive",
      },
    }),
    {
      message:
        "ChatGPT could not validate this connection. Check the selected account and sharing permissions.",
      code: "subscription_sharing_v2_invalid_user",
      usageLimit: false,
    },
  );
  assert.include(
    classifyCodexManagedError("subscription_sharing_usage_limit_exceeded")!.message,
    "Usage settings",
  );
  assert.equal(
    classifyCodexManagedError("subscription_sharing_usage_limit_exceeded")!.code,
    "subscription_sharing_usage_limit_exceeded",
  );
  assert.include(
    classifyCodexManagedError("subscription_sharing_unsupported_capability")!.message,
    "feature",
  );
  assert.isUndefined(classifyCodexManagedError(undefined));
  assert.isUndefined(classifyCodexManagedError({ error: "unknown" }));
});

it("treats only ChatGPT sharing allowance limits as usage limits", () => {
  assert.deepInclude(
    classifyCodexManagedError(
      "stream disconnected before completion: The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.",
    ),
    { code: "subscription_sharing_usage_limit_exceeded", usageLimit: true },
  );
  assert.isTrue(
    classifyCodexManagedError("subscription_sharing_workplace_individual_usage_limit_exceeded")!
      .usageLimit,
  );
  assert.isFalse(classifyCodexManagedError("subscription_sharing_usage_unavailable")!.usageLimit);
  assert.isUndefined(
    classifyCodexManagedError("stream disconnected before completion: error decoding response"),
  );
  assert.isUndefined(classifyCodexManagedError("You've hit your usage limit."));
});

it("reads sharing codes from structured errors and exact turn details", () => {
  const code = "subscription_sharing_usage_limit_exceeded";
  const response = { error: { code } };
  for (const value of [
    response,
    JSON.stringify(response),
    { message: "Provider stopped", additionalDetails: code },
    { message: "Provider stopped", additionalDetails: JSON.stringify(response) },
  ]) {
    assert.deepInclude(classifyCodexManagedError(value), { code, usageLimit: true });
  }
});

// regression: #61812 Codex replays an audio_url it rejected as too long on every later turn
it("recognizes Codex rejecting an audio data URL as too long", () => {
  assert.isTrue(
    isCodexRejectedAudioInput({
      code: "other",
      message: JSON.stringify({
        type: "error",
        status: 400,
        error: {
          message:
            "Invalid 'input[11].content[2].audio_url': string too long. Expected a string with maximum length 52428800, but got a string with length 52437814 instead.",
          type: "invalid_request_error",
          param: "input[11].content[2].audio_url",
          code: "string_above_max_length",
        },
      }),
    }),
  );
});

// regression: a model that advertises audio can still reject it, and Codex keeps the rejected audio in its native thread
it("recognizes Codex rejecting audio input the model does not support", () => {
  assert.isTrue(
    isCodexRejectedAudioInput({
      code: "other",
      message: JSON.stringify({
        error: {
          code: "invalid_value",
          message: "Audio input is not supported by this model.",
          param: "input",
          type: "invalid_request_error",
        },
      }),
    }),
  );
});
