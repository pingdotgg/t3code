import type { WrappedHistory } from "@t3tools/contracts/wrapped";
import { describe, expect, it } from "vite-plus/test";

import { buildWrappedReport, wrappedProviderFamily } from "./wrappedReport.ts";

const AT = Date.parse("2026-10-05T12:00:00.000Z");

/** Claude in OpenCode, as a server with or without the prompts' provider sends it. */
const history = (
  thread: string,
  prompts: number,
  usd: number,
  { hasProvider }: { readonly hasProvider: boolean },
): WrappedHistory => ({
  threads: [thread],
  models: [{ name: "Opus 5.5", family: "claude" }],
  prompts: Array.from({ length: prompts }, (_, index) => ({
    t: 0,
    at: AT + index * 60_000,
    f: "claude",
    ...(hasProvider ? { p: "opencode" } : {}),
    m: 0,
  })),
  settled: [],
  turns: [],
  tasks: [],
  spend: { since: AT, items: [{ t: 0, m: 0, d: "opencode", usd }], byDay: [[0, AT, usd]] },
  ...(hasProvider ? { familyByProvider: 1 } : {}),
});

const updated = history("a", 180, 20, { hasProvider: true });
const older = history("b", 30, 80, { hasProvider: false });

describe("buildWrappedReport", () => {
  it.each([
    ["an updated server", [updated]],
    ["an older server", [older]],
    ["one of each", [updated, older]],
  ])("does not set prompts against their own spend with %s", (_, histories) => {
    const { spend } = buildWrappedReport(histories, "UTC");
    expect(spend?.models[0]?.model.family).toBe("claude");
    expect(spend?.contrast).toBeUndefined();
  });
});

describe("wrappedProviderFamily", () => {
  it("leaves Antigravity to its model, because its family is shown as Gemini", () => {
    expect(wrappedProviderFamily("opencode")).toBe("opencode");
    expect(wrappedProviderFamily("antigravity")).toBeUndefined();
  });
});
