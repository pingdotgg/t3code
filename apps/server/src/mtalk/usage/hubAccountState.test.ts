import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";
import { UsageLimitSourceSnapshot, UsageLimitSourceId } from "@t3tools/contracts";
import { makeCliproxyApi } from "../../usage/cliproxyApi.ts";
import recorded from "./fixtures/auth-files.json" with { type: "json" };
import recordedError from "./fixtures/quota-error.json" with { type: "json" };
import { hubAccountState, providerErrorText } from "./hubAccountState.ts";

const decodeSnapshot = Schema.decodeUnknownSync(UsageLimitSourceSnapshot);

// Recorded auth-files responses from CLIProxyAPI; identities scrubbed, credentials and paths omitted.
it.effect(
  "keeps full hub state beside readings, including off accounts and the separate quota-call error",
  () =>
    Effect.gen(function* () {
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = request.url.endsWith("auth-files")
            ? recorded
            : request.url.includes("/models")
              ? { models: [] }
              : recordedError;
          return HttpClientResponse.fromWeb(request, Response.json(body));
        }),
      );
      const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, http));
      const result = yield* api.readAccounts({
        url: "http://127.0.0.1:8318",
        managementKey: "test-only",
      });
      expect(result.accounts).toHaveLength(recorded.files.filter((row) => !row.disabled).length);
      expect(result.hubAccountStates).toHaveLength(recorded.files.length);
      expect(
        result.accounts.every(
          (account) => !recorded.files.find((row) => row.id === account.id)?.disabled,
        ),
      ).toBe(true);
      const error = result.hubAccountStates.find((row) => row.status === "error");
      expect(error).toMatchObject({ statusMessage: "invalid grant (retrying)", unavailable: true });
      expect(error?.errorText).toContain(
        "OAuth access token has expired. Re-authenticate to continue.",
      );
      expect(error?.errorText).toContain("HTTP 401");
      expect(result.hubAccountStates.some((row) => row.disabled)).toBe(true);
      expect(
        result.hubAccountStates.some(
          (row) => row.creditBalance && row.plan === "ChatGPT Pro 200 Subscription",
        ),
      ).toBe(true);
      expect(
        result.hubAccountStates.some((row) =>
          row.windows.some((window) => window.label.includes("Weekly")),
        ),
      ).toBe(true);
      const snapshot = decodeSnapshot({
        id: UsageLimitSourceId.make("test"),
        kind: "cliproxy",
        label: "Test",
        checkedAt: "2026-12-04T00:00:00.000Z",
        ...result,
      });
      expect(snapshot.hubAccountStates).toEqual(result.hubAccountStates);
      expect(JSON.stringify(snapshot)).not.toContain("test-only");
    }).pipe(Effect.provide(NodeCrypto.layer)),
);

it("ignores unfamiliar cooldown shapes and does not expose management or credential fields", () => {
  const state = hubAccountState({
    id: "test",
    provider: "claude",
    cooldowns: { unknown: "future" },
  });
  expect(state?.cooldownUntil).toBeUndefined();
  // Synthetic compatibility case; the recorded hub responses contain only empty cooldown arrays.
  expect(
    hubAccountState({
      id: "test",
      provider: "claude",
      cooldowns: [{ until: "2026-12-05T00:00:00Z" }],
    })?.cooldownUntil,
  ).toBe("2026-12-05T00:00:00.000Z");
  expect(
    providerErrorText(
      JSON.stringify({
        error: { type: "failure", message: "Full message", access_token: "secret" },
        token: "secret",
      }),
    ),
  ).not.toContain("secret");
  expect(
    providerErrorText(
      JSON.stringify({
        error: { type: "rate_limit_error", message: "Rate limited. Please try again later." },
      }),
    ),
  ).toContain("Rate limited. Please try again later.");
  expect(providerErrorText(JSON.stringify({ files: [{ token: "secret" }] }))).toBeUndefined();
});

it("drops expired and duplicate model bars from the recorded response at a fixed time", () => {
  const now = Date.parse("2026-12-04T21:00:00.000Z");
  for (const account of recorded.files) {
    const state = hubAccountState(account, now)!;
    expect(
      state.windows.every((window) => !window.resetsAt || Date.parse(window.resetsAt) > now),
    ).toBe(true);
    for (const window of state.windows.filter((window) => !window.id.startsWith("quota:"))) {
      expect(
        state.windows.some(
          (main) =>
            main.id.startsWith("quota:") &&
            main.id.split(":").at(-1) === window.id.split(":").at(-1) &&
            main.resetsAt === window.resetsAt,
        ),
      ).toBe(false);
    }
  }
  const raw = recorded.files[0]!;
  expect(hubAccountState(raw, 0)!.windows.length).toBeGreaterThan(
    hubAccountState(raw, now)!.windows.length,
  );
});

it.effect("malformed optional hub details never fail the existing readings", () =>
  Effect.gen(function* () {
    const http = HttpClient.make((request) =>
      Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          Response.json(
            request.url.endsWith("auth-files")
              ? {
                  files: [
                    {
                      ...recorded.files[0],
                      priority: "10",
                      status_message: null,
                      success: {},
                      failed: null,
                      status: false,
                      unavailable: "yes",
                    },
                  ],
                }
              : request.url.includes("/models")
                ? { models: [] }
                : recordedError,
          ),
        ),
      ),
    );
    const api = yield* makeCliproxyApi.pipe(Effect.provideService(HttpClient.HttpClient, http));
    const result = yield* api.readAccounts({
      url: "http://127.0.0.1:8318",
      managementKey: "test-only",
    });
    expect(result.accounts).toHaveLength(1);
    expect(result.hubAccountStates[0]).toMatchObject({ priority: 10, unavailable: false });
    expect(result.hubAccountStates[0]?.statusMessage).toBeUndefined();
  }).pipe(Effect.provide(NodeCrypto.layer)),
);

it("drops the recorded Sonnet weekly copy of the fresher account window despite different percentages", () => {
  const raw = recorded.files[0]!;
  expect(
    raw.model_quotas?.["claude-sonnet-5-5"]?.signals["Anthropic-Ratelimit-Unified-7d-Utilization"],
  ).toBe("0.16");
  expect(raw.quota.signals["Anthropic-Ratelimit-Unified-7d-Utilization"]).toBe("0.18");
  const state = hubAccountState(raw, Date.parse("2026-12-04T21:00:00.000Z"))!;
  expect(
    state.windows.some(
      (window) =>
        window.id.startsWith("quota:") && window.kind === "weekly" && window.usedPercent === 18,
    ),
  ).toBe(true);
  expect(
    state.windows.some(
      (window) => window.label.includes("claude-sonnet-5-5") && window.kind === "weekly",
    ),
  ).toBe(false);
});

it("preserves the recorded other-model window when only the account-wide weekly header shares its reset", () => {
  const raw = recorded.files[0]!;
  const quota = raw.model_quotas!["claude-fable-5-2"]!;
  // Compose a compatibility case from recorded signals: this account header omits the other-model window.
  const account = {
    ...raw,
    quota: {
      ...quota,
      signals: Object.fromEntries(
        Object.entries(quota.signals).filter(([key]) => !key.includes("7d_oi")),
      ),
    },
  };
  const state = hubAccountState(account, Date.parse("2026-11-28T00:00:00Z"))!;
  const weekly = state.windows.find((window) => window.id === "quota:7d")!;
  const other = state.windows.find((window) => window.id === "claude-fable-5-2:7d_oi")!;
  expect(weekly).toBeDefined();
  expect(other).toBeDefined();
  expect(other.resetsAt).toBe(weekly.resetsAt);
  expect(state.windows.some((window) => window.id === "claude-fable-5-2:7d")).toBe(false);
});
