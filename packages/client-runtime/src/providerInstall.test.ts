import type { ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { expect, it } from "vite-plus/test";

import { providerInstallStep } from "./providerInstall.ts";

it("follows an install by what the environment reports, until it reports the provider", () => {
  const codex = {
    driver: "codex",
    enabled: true,
    installed: false,
    checkedAt: "before",
    status: "error",
    auth: { status: "unauthenticated" },
    setup: { canAuthenticate: true, canInstall: true },
  } as ServerProvider;
  const idle = {
    phase: "idle",
    totalBytes: 96_400_000,
    downloadedBytes: 0,
  } as ProviderInstallState;
  const step = (installation: ProviderInstallState | null, provider = codex) =>
    providerInstallStep(provider, installation, "Mac mini", "before", new Intl.NumberFormat("en"));

  // Nothing is offered until the environment has answered, as after a dropped connection.
  expect(step(null)).toMatchObject({ kind: "checking" });
  expect(step(idle)).toMatchObject({
    kind: "offer",
    note: "Codex isn't installed on Mac mini. Installing downloads 97 MB onto that machine.",
  });
  expect(
    step({ ...idle, phase: "downloading", downloadedBytes: 24_100_000, operationId: "one" }),
  ).toMatchObject({ kind: "running", percent: 25, operationId: "one" });
  expect(step({ ...idle, phase: "failed", message: "Disk full." })).toMatchObject({
    kind: "offer",
    retry: true,
    problem: "Disk full.",
  });
  expect(step({ ...idle, phase: "succeeded" })).toMatchObject({ kind: "checking" });
  expect(step({ ...idle, phase: "succeeded" }, { ...codex, installed: true })).toBeNull();
  // Removed again, or never found: the last install doesn't stand in the way of another.
  expect(step({ ...idle, phase: "succeeded" }, { ...codex, checkedAt: "after" })).toMatchObject({
    kind: "offer",
  });
});
