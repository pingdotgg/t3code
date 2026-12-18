import { uiHostCompatibility } from "@t3tools/plugin-api/ui-sharing";
import type { ComposerIntent } from "@t3tools/plugin-api/ui";
import type { UiPluginRelease } from "@t3tools/plugin-api/ui-release";
import { describe, expect, it, vi } from "vite-plus/test";

import { getUiComposition } from "./uiComposition";
import { initializeFederatedUiPlugins } from "./uiPlugins";

const release: UiPluginRelease = {
  format: 1,
  pluginId: "example/draft",
  releaseId: "v1",
  ...uiHostCompatibility,
  contributions: [
    { localId: "action", kind: "toolbar", order: 0 },
    { localId: "validate", kind: "composer.intent.validate", order: 0, required: true },
  ],
  artifacts: { web: { entry: "/federation/draft/mf-manifest.json", expose: "./ui" } },
};
const selection = (selected = release) => ({
  format: 1 as const,
  plugins: [{ enabled: true, release: selected }],
});
const moduleFor = (selected = release, activate?: () => void, message?: string) => ({
  uiPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web",
    contributions: [
      { localId: "action", kind: "toolbar", Component: () => null },
      {
        localId: "validate",
        kind: "composer.intent.validate",
        validate: () => (message ? { decision: "reject", message } : { decision: "allow" }),
      },
    ],
    ...(activate ? { activate } : {}),
  },
});
const intent: ComposerIntent = {
  submissionTarget: "provider-turn",
  snapshot: {
    environmentId: "env",
    projectId: "project-a",
    threadId: "thread",
    draftKey: "env/thread",
    revision: 0,
    text: "Draft",
    attachmentCount: 1,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
  },
};

describe("UI release startup", () => {
  it.each([
    "http://plugins.example.test/draft/mf-manifest.json",
    "http://192.168.1.20:3111/draft/mf-manifest.json",
  ])("refuses a UI plugin served over plain HTTP from a non-loopback host at %s", async (entry) => {
    vi.stubGlobal("window", { location: { href: "https://app.example.test/settings" } });
    try {
      const loaded = await initializeFederatedUiPlugins(
        selection({ ...release, artifacts: { web: { entry, expose: "./ui" } } }),
      );
      try {
        expect(loaded.registry.getSnapshot().toolbar).toEqual([]);
        expect(loaded.registry.getSnapshot().diagnostics).toContainEqual({
          pluginId: "example/draft",
          stage: "load",
          message: "Plugin manifests must use HTTPS, or HTTP on loopback.",
        });
      } finally {
        loaded.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("boots with the built-in layout when the selected replacement plugin is disabled", async () => {
    const layout: UiPluginRelease = {
      format: 1,
      pluginId: "example/layout",
      releaseId: "v1",
      ...uiHostCompatibility,
      contributions: [
        { localId: "compact", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
      ],
      artifacts: { web: { entry: "/federation/layout/mf-manifest.json", expose: "./ui" } },
    };
    const loader = vi.fn(async () => ({
      uiPlugin: {
        pluginId: layout.pluginId,
        releaseId: layout.releaseId,
        hostApiVersion: layout.hostApiVersion,
        target: "web",
        contributions: [{ localId: "compact", kind: "replacement", Component: () => null }],
      },
    }));
    const loaded = await initializeFederatedUiPlugins(
      {
        format: 1,
        plugins: [{ enabled: false, release: layout }],
        selectedReplacement: "example/layout/compact",
      },
      loader,
    );
    try {
      expect(loader).not.toHaveBeenCalled();
      expect(loaded.registry.getSnapshot().replacement).toBeNull();
      expect(loaded.registry.getSnapshot().diagnostics).toEqual([]);
    } finally {
      loaded.dispose();
    }
  });

  it.each([
    {
      name: "unreachable",
      selected: release,
      load: () => Promise.reject(new Error("Artifact unavailable")),
    },
    {
      name: "incompatible",
      selected: { ...release, reactVersion: "0.0.0" },
      load: () => Promise.resolve(moduleFor()),
    },
    {
      name: "built for a different release",
      selected: release,
      load: () => Promise.resolve(moduleFor({ ...release, releaseId: "different-release" })),
    },
  ])("preserves required validation when a release is $name", async ({ selected, load }) => {
    const loader = vi.fn(load);
    const loaded = await initializeFederatedUiPlugins(selection(selected), loader);
    try {
      expect(loaded.registry.getSnapshot().toolbar).toEqual([]);
      expect(loaded.registry.getSnapshot().diagnostics).toContainEqual(
        expect.objectContaining({ pluginId: "example/draft", stage: "load" }),
      );
      expect(loaded.registry.validate(intent)).toMatchObject({
        decision: "reject",
        contributionId: "example/draft/validate",
      });
      if (selected.reactVersion === "0.0.0") expect(loader).not.toHaveBeenCalled();
      else expect(loader).toHaveBeenCalledOnce();
    } finally {
      loaded.dispose();
    }
  });

  it("starts without a stalled artifact and ignores the result after the deadline", async () => {
    const pending = Promise.withResolvers<unknown>();
    const activate = vi.fn();
    vi.useFakeTimers();
    try {
      const startup = initializeFederatedUiPlugins(selection(), () => pending.promise);
      await vi.advanceTimersByTimeAsync(10_000);
      const loaded = await startup;
      try {
        expect(getUiComposition().validate(intent)).toMatchObject({
          decision: "reject",
          contributionId: "example/draft/validate",
        });
        pending.resolve(moduleFor(release, activate));
        await pending.promise;
        expect(activate).not.toHaveBeenCalled();
        expect(getUiComposition().getSnapshot().toolbar).toEqual([]);
        expect(getUiComposition().validate(intent)).toMatchObject({
          decision: "reject",
          contributionId: "example/draft/validate",
        });
      } finally {
        loaded.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps serving the latest policy without activating a superseded artifact", async () => {
    const pending = Promise.withResolvers<unknown>();
    const currentActivation = vi.fn();
    const supersededActivation = vi.fn();
    const first = initializeFederatedUiPlugins(selection(), () => pending.promise);
    const latest = await initializeFederatedUiPlugins(selection(), async () =>
      moduleFor(release, currentActivation, "Review the current draft"),
    );
    try {
      pending.resolve(moduleFor(release, supersededActivation));
      (await first).dispose();

      expect(currentActivation).toHaveBeenCalledOnce();
      expect(supersededActivation).not.toHaveBeenCalled();
      expect(
        getUiComposition()
          .getSnapshot()
          .toolbar.map(({ id }) => id),
      ).toEqual(["example/draft/action"]);
      expect(getUiComposition().validate(intent)).toEqual({
        decision: "reject",
        message: "Review the current draft",
        contributionId: "example/draft/validate",
      });
    } finally {
      latest.dispose();
    }
  });
});
