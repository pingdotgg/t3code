import { describe, expect, it } from "vite-plus/test";

import {
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";

describe("getThreadErrorBannerMessage", () => {
  it("extracts a readable nested message without trimming its whitespace", () => {
    const message =
      "  This model is not supported with a ChatGPT account.\nChoose another model.  ";
    const error = ` \n${JSON.stringify({ error: { message, code: "unsupported_model" } })}\t `;

    expect(getThreadErrorBannerMessage(error)).toBe(message);
  });

  it("extracts a clean headline from wrapped gateway API errors and embedded JSON errors", () => {
    const gatewayError =
      'API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-fable-5-2; last upstream error: token: [REDACTED] "error_description": "Refresh token: [REDACTED]; check Claude auth/key session and cooldown state via /v0/management/auth-files. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (100.126.231.125:8317).';
    expect(getThreadErrorBannerMessage(gatewayError)).toBe(
      "API Error: 503 auth_unavailable: no auth available",
    );

    const embeddedJson =
      'API Error: 503 [claude/claude-opus-5-5] [429]: {"type":"error","error":{"type":"rate_limit_error","message":"Please try again later."}} (reset after 10m).';
    expect(getThreadErrorBannerMessage(embeddedJson)).toBe(
      "API Error 503: Please try again later. (reset after 10m).",
    );
  });
});

describe("ThreadErrorBanner", () => {
  it("reappears when a later run fails with the same error on the same thread", () => {
    const error = "Turn failed";
    const dismissedKey = getThreadErrorBannerKey("env:thread-c", error, "run-a");
    dismissThreadErrorBannerForSession(dismissedKey);
    const laterRunKey = getThreadErrorBannerKey("env:thread-c", error, "run-b");

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(laterRunKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-c",
        error,
        isThreadErrorBannerDismissedForSession(laterRunKey),
      ),
    ).toBe(true);
  });
});
