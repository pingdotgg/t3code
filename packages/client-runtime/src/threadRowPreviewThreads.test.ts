import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { mFallback, type M } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  previewThreads,
  resolvePreviewRemoteEnvironment,
  SAMPLE_REMOTE_ENVIRONMENT_LABEL,
} from "./threadRowPreviewThreads.ts";

describe("resolvePreviewRemoteEnvironment", () => {
  it("uses real linked remote environments and cycles across them by remoteIndex", () => {
    const remoteEnvironments = [
      { label: "Home Linux Box", machine: "server" as const },
      { label: "Work MacBook", machine: "laptop" as const },
    ];

    const threads = previewThreads({
      environmentId: EnvironmentId.make("env-local"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-01-02T12:00:00Z"),
      random: null,
    });

    const remoteThreads = threads.filter((sample) => sample.remote);
    expect(remoteThreads.map((sample) => sample.remoteIndex)).toEqual([0, 1, 2]);
    expect(
      threads.filter((sample) => !sample.remote).every((sample) => sample.remoteIndex === null),
    ).toBe(true);

    const resolved = remoteThreads.map((sample) =>
      resolvePreviewRemoteEnvironment({
        remoteEnvironments,
        index: sample.remoteIndex ?? 0,
      }),
    );

    expect(resolved).toEqual([
      { label: "Home Linux Box", machine: "server" },
      { label: "Work MacBook", machine: "laptop" },
      { label: "Home Linux Box", machine: "server" },
    ]);
  });

  it("falls back to an unmistakably sample machine name when no real remote environments exist", () => {
    expect(
      resolvePreviewRemoteEnvironment({
        remoteEnvironments: [],
        index: 0,
      }),
    ).toEqual({
      label: "Example Mac",
      machine: "laptop",
    });

    expect(
      resolvePreviewRemoteEnvironment({
        remoteEnvironments: [{ label: "   " }, { label: null }],
        index: 1,
      }),
    ).toEqual({
      label: "Example Mac",
      machine: "laptop",
    });
  });

  it("passes the sample fallback label through the provided message resolver", () => {
    const resolve = ((message: unknown) =>
      message === SAMPLE_REMOTE_ENVIRONMENT_LABEL
        ? "Beispiel-Mac"
        : mFallback(message as never)) as M;
    const resolved = resolvePreviewRemoteEnvironment({
      remoteEnvironments: [],
      index: 0,
      resolve,
    });

    expect(resolved).toEqual({
      label: "Beispiel-Mac",
      machine: "laptop",
    });
  });
});
