import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { previewThreads, resolvePreviewRemoteEnvironment } from "./threadRowPreviewThreads.ts";

describe("resolvePreviewRemoteEnvironment", () => {
  it("labels remote preview rows with the user's linked environments", () => {
    const remoteEnvironments = [
      { label: "Home Linux Box", machine: "server" as const },
      { label: "Work MacBook", machine: "laptop" as const },
    ];
    const remoteThreads = previewThreads({
      environmentId: EnvironmentId.make("env-local"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-01-02T12:00:00Z"),
      random: null,
    }).filter((sample) => sample.remote);

    expect(
      remoteThreads.map((sample) =>
        resolvePreviewRemoteEnvironment({ remoteEnvironments, index: sample.remoteIndex ?? 0 }),
      ),
    ).toEqual([
      { label: "Home Linux Box", machine: "server" },
      { label: "Work MacBook", machine: "laptop" },
      { label: "Home Linux Box", machine: "server" },
    ]);
  });

  it("falls back to a clearly sample name when no remote environment has a label", () => {
    expect(
      resolvePreviewRemoteEnvironment({
        remoteEnvironments: [{ label: "   ", machine: "server" }],
        index: 0,
      }),
    ).toEqual({ label: "Example Mac", machine: "laptop" });
  });
});
