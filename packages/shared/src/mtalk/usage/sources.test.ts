import { expect, it } from "vite-plus/test";
import { normalizedUsageHubUrl } from "./sources.ts";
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
