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

it("recovers sharing-rejected input history but not tool namespaces", () => {
  const inputError = JSON.stringify({
    error: {
      code: "subscription_sharing_unsupported_capability",
      param: "input",
      message:
        "User subscription sharing currently supports only text, image, and file messages. Remove unsupported input items or use an API key instead.",
    },
  });
  const unsupportedContentInputError = JSON.stringify({
    error: {
      code: "subscription_sharing_unsupported_capability",
      param: "input",
      type: "invalid_request_error",
      message:
        "User subscription sharing supports text, image, and file input. Remove unsupported content or use an API key instead.",
    },
  });
  const classified = classifyCodexManagedError({ message: inputError, codexErrorInfo: "other" });
  const recoveryMessage = classified?.message ?? "";
  assert.include(recoveryMessage, "fresh session");
  assert.include(
    classifyCodexManagedError({ message: unsupportedContentInputError, codexErrorInfo: "other" })
      ?.message ?? "",
    "fresh session",
  );
  for (const [failure, recoverable] of [
    [{ code: "subscription_sharing_unsupported_capability", message: recoveryMessage }, true],
    [{ code: "other", message: inputError }, true],
    [{ code: "other", message: unsupportedContentInputError }, true],
    [
      {
        code: "subscription_sharing_unsupported_capability",
        message:
          "Codex used a feature that ChatGPT sharing does not support. Use another provider for this request.",
      },
      true,
    ],
    [
      {
        code: "subscription_sharing_unsupported_capability",
        message:
          "Codex sent a tool namespace that ChatGPT sharing does not support. Use another provider for this request.",
      },
      false,
    ],
    [
      {
        code: "other",
        message: JSON.stringify({
          error: {
            code: "subscription_sharing_unsupported_capability",
            message: "tool 'namespace' is not supported",
          },
        }),
      },
      false,
    ],
    [{ code: "subscription_sharing_usage_limit_exceeded", message: "limit" }, false],
  ] as const) {
    assert.equal(isCodexRejectedHistoryFailure(failure), recoverable, JSON.stringify(failure));
  }
});
