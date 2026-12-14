import { ProviderInstanceId, UsageLimitSourceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildUsageLimitSourceConfig,
  parseCookieDomainsInput,
  parseMonthlyBudgetInput,
  sourceIdFromUrl,
} from "./usageSourceConfig";

describe("mobile usage source config", () => {
  it("keeps bindings and unrelated config fields when editing a quota source", () => {
    const existing = {
      kind: "http",
      url: "https://quota.test/usage",
      managementKey: "",
      label: "Old label",
      cookieDomains: ["login.test"],
      accountBindings: { api: null },
      enabled: true,
    } as const;
    expect(
      buildUsageLimitSourceConfig({
        existing,
        format: "quota",
        label: "New label",
        url: " https://quota.test/usage ",
        managementKey: "",
        cookieDomainsText: "login.test, other.test",
        monthlyBudgetUsd: null,
        providerInstanceId: null,
        accountBindings: { api: ProviderInstanceId.make("claudeAgent") },
        enabled: false,
      }),
    ).toEqual({
      kind: "http",
      url: "https://quota.test/usage",
      managementKey: "",
      label: "New label",
      cookieDomains: ["login.test", "other.test"],
      accountBindings: { api: ProviderInstanceId.make("claudeAgent") },
      enabled: false,
    });
  });

  it("keeps a saved binding when the form does not edit bindings", () => {
    const existing = {
      kind: "http",
      url: "https://quota.test/usage",
      managementKey: "",
      accountBindings: { api: null },
      enabled: true,
    } as const;
    expect(
      buildUsageLimitSourceConfig({
        existing,
        format: "quota",
        label: "",
        url: existing.url,
        managementKey: "",
        cookieDomainsText: "",
        monthlyBudgetUsd: null,
        providerInstanceId: null,
        enabled: true,
      }).accountBindings,
    ).toEqual({ api: null });
  });

  it("switches to OpenAI Costs without carrying quota fields", () => {
    const existing = {
      kind: "http",
      url: "https://quota.test/usage",
      managementKey: "saved",
      cookieDomains: ["login.test"],
      accountBindings: { api: null },
      enabled: true,
    } as const;
    expect(
      buildUsageLimitSourceConfig({
        existing,
        format: "openaiCosts",
        label: "Codex API",
        url: "https://api.openai.com/v1/organization/costs",
        managementKey: "saved",
        cookieDomainsText: "login.test",
        monthlyBudgetUsd: 200,
        providerInstanceId: ProviderInstanceId.make("codex"),
        enabled: true,
      }),
    ).toEqual({
      kind: "http",
      url: "https://api.openai.com/v1/organization/costs",
      managementKey: "saved",
      label: "Codex API",
      format: "openaiCosts",
      monthlyBudgetUsd: 200,
      providerInstanceId: ProviderInstanceId.make("codex"),
      enabled: true,
    });
  });

  it("builds a Meituan OIDC source with default URL and clears cookie/budget fields", () => {
    const existing = {
      kind: "http",
      url: "https://quota.test/usage",
      managementKey: "saved",
      cookieDomains: ["console.catpaw.sankuai.com"],
      monthlyBudgetUsd: 200,
      accountBindings: { "catpaw-personal": null },
      enabled: true,
    } as const;
    expect(
      buildUsageLimitSourceConfig({
        existing,
        format: "meituanOidc",
        label: "Meituan OIDC",
        url: "",
        managementKey: "saved",
        cookieDomainsText: "console.catpaw.sankuai.com",
        monthlyBudgetUsd: 200,
        providerInstanceId: ProviderInstanceId.make("codex"),
        accountBindings: { "catpaw-personal": ProviderInstanceId.make("claudeAgent") },
        enabled: true,
      }),
    ).toEqual({
      kind: "http",
      format: "meituanOidc",
      url: "https://ssosv.sankuai.com",
      managementKey: "",
      label: "Meituan OIDC",
      accountBindings: { "catpaw-personal": ProviderInstanceId.make("claudeAgent") },
      enabled: true,
    });
  });

  it("allocates a fresh id instead of overwriting a saved source with the same URL", () => {
    const sources = {
      "http-quota.test": {
        kind: "http",
        url: "https://quota.test/u",
        managementKey: "",
        enabled: true,
      },
      "http-quota.test-2": {
        kind: "http",
        url: "https://quota.test/u",
        managementKey: "",
        enabled: true,
      },
    } as const;
    // A new source with the same URL, format, or account must land on a free id; only editing
    // reuses an existing one.
    expect(sourceIdFromUrl("https://quota.test/u", sources)).toBe(
      UsageLimitSourceId.make("http-quota.test-3"),
    );
    expect(sourceIdFromUrl("https://quota.test/u", {})).toBe(
      UsageLimitSourceId.make("http-quota.test"),
    );
  });

  it("suffixes a new id when another URL already uses the same host", () => {
    const sources = {
      "http-quota.test": {
        kind: "http",
        url: "https://quota.test/first",
        managementKey: "",
        enabled: true,
      },
    } as const;
    expect(sourceIdFromUrl("https://quota.test/second", sources)).toBe(
      UsageLimitSourceId.make("http-quota.test-2"),
    );
  });

  it("parses cookie domains and monthly budgets like the web dialog", () => {
    expect(parseCookieDomainsInput(" a.test, B.test; a.test\na.test ")).toEqual([
      "a.test",
      "B.test",
    ]);
    expect(parseMonthlyBudgetInput(" 200 ")).toBe(200);
    expect(parseMonthlyBudgetInput("0")).toBeNull();
    expect(parseMonthlyBudgetInput("")).toBeNull();
  });
});
