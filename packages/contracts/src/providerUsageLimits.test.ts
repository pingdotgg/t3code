import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { HttpQuotaResponse, UsageLimitSourceSnapshot } from "./providerUsageLimits.ts";

const decodeHttpQuotaResponse = Schema.decodeUnknownSync(HttpQuotaResponse);
const decodeSnapshot = Schema.decodeSync(UsageLimitSourceSnapshot);
const encodeSnapshot = Schema.encodeSync(UsageLimitSourceSnapshot);

describe("HttpQuotaResponse", () => {
  it("preserves account authentication failures through source snapshots", () => {
    const account = {
      id: "friday-personal",
      label: "Claude · API",
      status: "needs_auth",
      error: {
        code: "auth_required",
        message: "The login credential has expired; update the cookie or token",
      },
      windows: [],
    };
    const decoded = decodeHttpQuotaResponse({ version: 1, accounts: [account] });
    expect(decoded.accounts).toEqual([account]);
    const snapshot = decodeSnapshot({
      id: "http-quota",
      kind: "http",
      label: "Quota source",
      checkedAt: "2026-12-02T16:00:00Z",
      accounts: [],
      quotaAccounts: decoded.accounts,
    });
    expect(encodeSnapshot(snapshot).quotaAccounts).toEqual([account]);
  });

  it("keeps per-language labels supplied by an HTTP source", () => {
    const decoded = decodeHttpQuotaResponse({
      version: 1,
      accounts: [
        {
          id: "catpaw-personal",
          label: "Claude · Catpaw",
          windows: [
            {
              id: "catpaw_daily",
              kind: "other",
              label: "Daily",
              labels: { en: "Daily", "zh-CN": "日额度" },
              usedPercent: 62.91,
              resetsAt: "2026-12-01T16:00:00Z",
            },
          ],
        },
      ],
    });

    expect(decoded.accounts[0]?.windows[0]?.labels).toEqual({
      en: "Daily",
      "zh-CN": "日额度",
    });
  });

  it("preserves multi-provider bindings alongside the legacy single-instance field", () => {
    const shared = {
      id: "shared",
      label: "Shared quota",
      providerInstanceId: "claude",
      providerInstanceIds: ["claude", "codex", "gemini"],
      windows: [],
    };
    const legacy = {
      id: "legacy",
      label: "Legacy quota",
      providerInstanceId: "codex",
      windows: [],
    };
    const decoded = decodeHttpQuotaResponse({ version: 1, accounts: [shared, legacy] });
    expect(decoded.accounts).toEqual([shared, legacy]);
    const snapshot = decodeSnapshot({
      id: "http-quota",
      kind: "http",
      label: "Quota source",
      checkedAt: "2026-12-02T16:00:00Z",
      accounts: [],
      quotaAccounts: decoded.accounts,
    });
    expect(encodeSnapshot(snapshot).quotaAccounts).toEqual([shared, legacy]);
  });

  it("still decodes windows without labels", () => {
    const decoded = decodeHttpQuotaResponse({
      version: 1,
      accounts: [
        {
          id: "legacy",
          label: "Legacy",
          windows: [
            {
              id: "daily",
              kind: "other",
              label: "Daily",
              usedPercent: 10,
            },
          ],
        },
      ],
    });

    expect(decoded.accounts[0]?.windows[0]?.labels).toBeUndefined();
  });
});
