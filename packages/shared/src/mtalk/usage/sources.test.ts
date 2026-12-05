import { expect, it } from "vite-plus/test";
import { normalizedUsageHubUrl, isHubWindowCopy } from "./sources.ts";
it("matches equivalent loopback hub URLs without collapsing distinct base paths", () => {
  expect(normalizedUsageHubUrl("http://localhost:8317/management.html")).toBe(
    normalizedUsageHubUrl("http://127.0.0.1:8317/"),
  );
  expect(normalizedUsageHubUrl("http://localhost:8317/team/management.html")).toBe(
    "http://127.0.0.1:8317/team",
  );
  expect(normalizedUsageHubUrl("http://localhost:8317/team/")).not.toBe(
    normalizedUsageHubUrl("http://127.0.0.1:8317/"),
  );
});

it("compares hub window keys and reset times, falling back to kind only for ordinary readings", () => {
  const model = { id: "model:7d_oi", kind: "weekly", resetsAt: "2026-12-05T00:00:00Z" };
  expect(isHubWindowCopy(model, { ...model, id: "quota:7d" })).toBe(false);
  expect(isHubWindowCopy(model, { ...model, id: "quota:7d_oi" })).toBe(true);
  expect(
    isHubWindowCopy(model, { ...model, id: "quota:7d_oi", resetsAt: "2026-12-06T00:00:00Z" }),
  ).toBe(false);
  expect(isHubWindowCopy(model, { ...model, id: "weekly" })).toBe(true);
});
