import { assert, it } from "@effect/vitest";
import { classifyCodexManagedError, isCodexRejectedHistoryFailure } from "./CodexManagedErrors.ts";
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

it("distinguishes unsupported tools from input items without exposing the raw response", () => {
  const code = "subscription_sharing_unsupported_capability";
  for (const [detail, expected] of [
    ["tool 'namespace' is not supported", "tool namespace"],
    ["input item 'additional_tools' is not supported", "input item"],
  ]) {
    const response = { error: { code, message: `${detail}; dummy-sensitive` } };
    for (const value of [response, JSON.stringify(response)]) {
      const failure = classifyCodexManagedError(value);
      assert.isDefined(failure);
      assert.include(failure!.message, expected!);
      assert.notInclude(failure!.message, "dummy-sensitive");
    }
  }
});

it("preserves credentials for the current subscriber and permission error codes", () => {
  for (const code of [
    "subscription_sharing_invalid_user",
    "subscription_sharing_user_not_eligible",
    "subscription_sharing_route_not_supported",
    "subscription_sharing_user_unavailable",
    "chatpass_v2_scope_not_authorized",
    "chatpass_v2_invalid_authorization_context",
  ]) {
    assert.strictEqual(classifyCodexManagedError({ error: { code } })?.code, code);
  }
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

it("does not infer sharing codes from incidental mentions in turn errors", () => {
  const mention = "Transport unavailable; this is not subscription_sharing_usage_limit_exceeded.";
  for (const value of [
    mention,
    { message: mention },
    { message: "Transport unavailable", additionalDetails: mention },
    { code: "other", message: mention },
  ]) {
    assert.isUndefined(classifyCodexManagedError(value));
  }
  assert.deepInclude(
    classifyCodexManagedError({
      error: { code: "subscription_sharing_usage_unavailable", message: mention },
    }),
    { code: "subscription_sharing_usage_unavailable", usageLimit: false },
  );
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

it("classifies param=input subscription_sharing_unsupported_capability and flags recoverable history", () => {
  const realCodexError = {
    message: JSON.stringify({
      error: {
        code: "subscription_sharing_unsupported_capability",
        message:
          "User subscription sharing currently supports only text, image, and file messages, item references, additional tools, compaction summaries, reasoning items, Web Search call items, developer function and custom tool call items, and programmatic tool calling items. Remove unsupported input items or use an API key instead.",
        param: "input",
        type: "invalid_request_error",
      },
    }),
    codexErrorInfo: "other",
    additionalDetails: null,
  };
  const classified = classifyCodexManagedError(realCodexError);
  assert.isDefined(classified);
  assert.equal(classified!.code, "subscription_sharing_unsupported_capability");
  assert.include(classified!.message, "input item");
  assert.include(classified!.message, "fresh session");
  assert.notInclude(classified!.message, "Remove unsupported input items");

  assert.isTrue(
    isCodexRejectedHistoryFailure({
      code: "invalid_encrypted_content",
      message: "Encrypted content could not be verified",
    }),
  );
  assert.isTrue(
    isCodexRejectedHistoryFailure({
      code: "subscription_sharing_unsupported_capability",
      message: classified!.message,
    }),
  );
  // Existing bricked threads persisted the legacy generic message before this fix.
  assert.isTrue(
    isCodexRejectedHistoryFailure({
      code: "subscription_sharing_unsupported_capability",
      message:
        "Codex used a feature that ChatGPT sharing does not support. Use another provider for this request.",
    }),
  );
  assert.isTrue(
    isCodexRejectedHistoryFailure({
      code: "other",
      message: realCodexError.message,
    }),
  );
  assert.isFalse(
    isCodexRejectedHistoryFailure({
      code: "subscription_sharing_unsupported_capability",
      message:
        "Codex sent a tool namespace that ChatGPT sharing does not support. Use another provider for this request.",
    }),
  );
  assert.isFalse(
    isCodexRejectedHistoryFailure({
      code: "other",
      message: JSON.stringify({
        error: {
          code: "subscription_sharing_unsupported_capability",
          message: "tool 'namespace' is not supported",
        },
      }),
    }),
  );
  assert.isFalse(
    isCodexRejectedHistoryFailure({
      code: "subscription_sharing_usage_limit_exceeded",
      message: "Your ChatGPT usage limit was reached.",
    }),
  );
});
