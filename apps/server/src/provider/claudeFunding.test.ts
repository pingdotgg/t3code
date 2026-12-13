import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  classifyClaudeStreamedOverageFunding,
  classifyClaudeUsageFunding,
  hasConflictingClaudeEnvOverride,
  hasUnsafeClaudeEnvironment,
  hasUnsafeClaudeSettingsTier,
  isClaudeOverageMetered,
} from "./claudeFunding.ts";

const nowIso = "2026-12-13T12:00:00.000Z";
const nowMs = Date.parse(nowIso);

const limitsWith = (
  overage?: ServerProviderUsageLimits["overage"],
  overageObservedAt: string | null = nowIso,
): ServerProviderUsageLimits => ({
  checkedAt: nowIso,
  windows: [],
  ...(overage ? { overage } : {}),
  ...(overageObservedAt !== null ? { overageObservedAt } : {}),
});

describe("claudeFunding", () => {
  it("classifies live get_usage responses including $0 monthly caps and spend flags", () => {
    expect(classifyClaudeUsageFunding({ rate_limits_available: false, rate_limits: null })).toBe(
      "unknown",
    );
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: false, monthly_limit: null } },
      }),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: {
          spend: { enabled: false },
          extra_usage: { is_enabled: true, monthly_limit: 0 },
        },
      }),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: {
          spend: { enabled: true },
          extra_usage: { is_enabled: false, monthly_limit: 0 },
        },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 5000 } },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { extra_usage: { is_enabled: true, monthly_limit: null } },
      }),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding({
        rate_limits_available: true,
        rate_limits: { spend: { enabled: "yes" }, extra_usage: { is_enabled: false } },
      }),
    ).toBe("unknown");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0 } },
        },
        limitsWith({ enabled: true, status: "rejected", disabledReason: "out_of_credits" }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: true, monthly_limit: 0 } },
        },
        limitsWith(
          { enabled: true, status: "rejected", disabledReason: "out_of_credits" },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000 - 1)),
        ),
        nowMs,
      ),
    ).toBe("included");
    expect(
      classifyClaudeUsageFunding(
        {
          rate_limits_available: true,
          rate_limits: { extra_usage: { is_enabled: false, monthly_limit: null } },
        },
        limitsWith({ status: "allowed", inUse: false }),
        nowMs,
      ),
    ).toBe("included");
  });

  it("admits only fresh policy-disabled or zero-limit streamed overage telemetry", () => {
    for (const disabledReason of [
      "org_level_disabled",
      "seat_tier_level_disabled",
      "member_level_disabled",
      "org_service_level_disabled",
      "overage_not_provisioned",
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({ status: "rejected", disabledReason, inUse: false }),
          nowMs,
        ),
      ).toBe("included");
    }
    for (const disabledReason of [
      "seat_tier_zero_credit_limit",
      "group_zero_credit_limit",
      "member_zero_credit_limit",
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({ enabled: true, status: "rejected", disabledReason, inUse: false }),
          nowMs,
        ),
      ).toBe("included");
    }
    for (const disabledReason of [
      "out_of_credits",
      "org_level_disabled_until",
      "no_limits_configured",
      "fetch_error",
      "unknown",
      undefined,
    ]) {
      expect(
        classifyClaudeStreamedOverageFunding(
          limitsWith({
            status: "rejected",
            ...(disabledReason ? { disabledReason } : {}),
            inUse: false,
          }),
          nowMs,
        ),
      ).toBe("unknown");
    }
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith({ status: "rejected", disabledReason: "org_level_disabled", inUse: true }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith({ enabled: true, status: "rejected", disabledReason: "out_of_credits" }),
        nowMs,
      ),
    ).toBe("metered");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          null,
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          "not-a-date",
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs + 120_001)),
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000)),
        ),
        nowMs,
      ),
    ).toBe("included");
    expect(
      classifyClaudeStreamedOverageFunding(
        limitsWith(
          { status: "rejected", disabledReason: "org_level_disabled", inUse: false },
          DateTime.formatIso(DateTime.makeUnsafe(nowMs - 7 * 24 * 60 * 60 * 1000 - 1)),
        ),
        nowMs,
      ),
    ).toBe("unknown");
    expect(isClaudeOverageMetered({ status: "allowed_warning", inUse: false })).toBe(true);
    expect(
      isClaudeOverageMetered({
        enabled: true,
        status: "rejected",
        disabledReason: "member_zero_credit_limit",
        inUse: false,
      }),
    ).toBe(false);
  });

  it("rejects alternate backends, conflicting overrides, and mismatched forceLoginOrgUUID", () => {
    expect(hasUnsafeClaudeEnvironment({ claude_code_use_bedrock: "1" })).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CODE_USE_VERTEX: "true" })).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CODE_USE_FOUNDRY: "yes" })).toBe(true);
    expect(
      hasUnsafeClaudeEnvironment({
        CLAUDE_CODE_USE_BEDROCK: "0",
        CLAUDE_CODE_USE_VERTEX: "false",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
      }),
    ).toBe(false);
    expect(hasUnsafeClaudeEnvironment({ anthropic_api_key: "sk-ant-test" })).toBe(true);
    expect(hasUnsafeClaudeEnvironment({ CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR: "3" })).toBe(true);
    expect(
      hasConflictingClaudeEnvOverride(
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
        { claude_code_oauth_token: "tok-b" },
      ),
    ).toBe(true);
    expect(
      hasConflictingClaudeEnvOverride(
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
        { CLAUDE_CODE_OAUTH_TOKEN: "tok-a" },
      ),
    ).toBe(false);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: "org-a" }, undefined)).toBe(true);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: "org-a" }, "org-a")).toBe(false);
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: ["org-a", "org-b"] }, "org-b")).toBe(
      false,
    );
    expect(hasUnsafeClaudeSettingsTier({ forceLoginOrgUUID: ["org-a"] }, "org-b")).toBe(true);
  });
});
