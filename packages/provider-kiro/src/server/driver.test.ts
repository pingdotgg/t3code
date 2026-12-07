import { assert, describe, it } from "@effect/vitest";
import { kiroAuthFromWhoami } from "./status.ts";
import { isKiroUsageLimitMessage, kiroUsageLimitsFromPanel } from "./usageLimits.ts";

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      {
        status: "authenticated",
        type: "api_key",
        label: "Kiro API key",
        emailUnavailable: "A Kiro API key names no account email.",
      },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });

  // Kiro CLI 3.8.2's own wording, and the service's text Kiro CLI 3.1.0 passed on (kirodotdev/Kiro#12313).
  it("classifies Kiro's monthly credit limit as a usage limit", () => {
    assert.isTrue(isKiroUsageLimitMessage("The monthly usage limit has been reached"));
    assert.isTrue(
      isKiroUsageLimitMessage(
        "You've reached your monthly usage limit. Please return next month to continue building.\n(Request ID: a335f9a0-90f3-4bd2-8d75-1139feb4a388)",
      ),
    );
    assert.isFalse(
      isKiroUsageLimitMessage(
        "Too many requests have been sent recently, please wait and try again later",
      ),
    );
  });

  // `kiro-cli chat --no-interactive /usage` on Kiro CLI 3.8.2, and a Q Developer Pro plan's header
  // as reported in kirodotdev/Kiro#12313.
  it("reads credit usage from Kiro's usage panel", () => {
    const checkedAt = "2026-12-07T20:00:00.000Z";
    assert.deepEqual(
      kiroUsageLimitsFromPanel(
        "Estimated Usage | resets on 2026-01-01 | KIRO PRO\nCredits (412.37 of 1000 covered in plan), 41.2%\nAdditional credits:\n  Add-on credits available for purchase\nManage your plan or purchase add-on credits at https://app.kiro.dev/account/usage\n",
        checkedAt,
      ),
      {
        checkedAt,
        windows: [
          {
            id: "credits",
            kind: "monthly",
            label: "Credits",
            usedPercent: 41.2,
            resetsAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    );
    assert.deepEqual(
      kiroUsageLimitsFromPanel(
        "Estimated Usage | resets on Unknown | Q Developer Pro\n",
        checkedAt,
      ),
      {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "unsupported",
          message: "Kiro: Estimated Usage | resets on Unknown | Q Developer Pro",
        },
      },
    );
  });

  it("reports output without Kiro's usage panel as a failed read", () => {
    const checkedAt = "2026-12-07T20:00:00.000Z";
    assert.deepEqual(kiroUsageLimitsFromPanel("error: not logged in\n", checkedAt), {
      checkedAt,
      windows: [],
      unavailable: {
        reason: "probeFailed",
        message: "Kiro's /usage printed no usage panel: error: not logged in",
      },
    });
    assert.deepEqual(kiroUsageLimitsFromPanel("  \n", checkedAt), {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed", message: "Kiro's /usage printed nothing." },
    });
  });
});
