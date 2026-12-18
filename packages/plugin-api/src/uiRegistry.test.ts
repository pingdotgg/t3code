import { describe, expect, it } from "vite-plus/test";

import { createComposerController, type ComposerIntent, type UiPlugin } from "./ui.ts";
import { createComposerUiRegistry } from "./uiRegistry.ts";
import type { UiPluginRelease, UiPluginSelection } from "./uiRelease.ts";

const release = (overrides: Partial<UiPluginRelease> = {}): UiPluginRelease => ({
  format: 1,
  pluginId: "example/action",
  releaseId: "v1",
  hostApiVersion: "1",
  reactVersion: "19.3.0",
  contributions: [{ localId: "action", kind: "toolbar", order: 0 }],
  artifacts: { web: { entry: "/plugins/action/mf-manifest.json", expose: "./ui" } },
  ...overrides,
});

const selection = (
  releases: ReadonlyArray<UiPluginRelease>,
  selectedReplacement?: string,
): UiPluginSelection => ({
  format: 1,
  plugins: releases.map((entry) => ({ enabled: true, release: entry })),
  ...(selectedReplacement === undefined ? {} : { selectedReplacement }),
});

const moduleFor = (selected: UiPluginRelease, overrides: Partial<UiPlugin> = {}) => ({
  uiPlugin: {
    pluginId: selected.pluginId,
    releaseId: selected.releaseId,
    hostApiVersion: selected.hostApiVersion,
    target: "web" as const,
    contributions: selected.contributions.map((entry) =>
      entry.kind === "composer.intent.validate"
        ? {
            localId: entry.localId,
            kind: entry.kind,
            validate: () => ({ decision: "allow" as const }),
          }
        : { localId: entry.localId, kind: entry.kind, Component: () => null },
    ),
    ...overrides,
  },
});

const intent = (): ComposerIntent => ({
  submissionTarget: "provider-turn",
  dispatchMode: "auto",
  snapshot: {
    environmentId: "environment-a",
    projectId: "project-a",
    threadId: "thread-a",
    draftKey: "draft-a",
    revision: 1,
    text: "Draft text",
    attachmentCount: 1,
    canEdit: true,
    canSubmit: true,
    disabledReason: null,
    isRunning: false,
  },
});

const policyRelease = () =>
  release({
    contributions: [
      { localId: "policy", kind: "composer.intent.validate", required: true, order: 0 },
    ],
  });

describe("composer UI composition registry", () => {
  it("resolves constraints before activation and keeps ordering independent of load completion", () => {
    const first = release({
      pluginId: "example/a",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const second = release({
      pluginId: "example/b",
      contributions: [
        { localId: "action", kind: "toolbar", order: 0, after: ["example/a/action"] },
      ],
    });
    const third = release({
      pluginId: "example/c",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const registry = createComposerUiRegistry(selection([third, second, first]));
    registry.register(third, moduleFor(third));
    registry.register(second, moduleFor(second));
    registry.register(first, moduleFor(first));
    expect(registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual([
      "example/a/action",
      "example/b/action",
      "example/c/action",
    ]);
    registry.dispose();
  });

  it("keeps an enabled contribution usable when its ordering dependency is disabled", () => {
    const first = release({
      pluginId: "example/a",
      contributions: [{ localId: "action", kind: "toolbar", order: 10 }],
    });
    const second = release({
      pluginId: "example/b",
      contributions: [
        { localId: "action", kind: "toolbar", order: 0, after: ["example/a/action"] },
      ],
    });
    const registry = createComposerUiRegistry({
      format: 1,
      plugins: [
        { enabled: false, release: first },
        { enabled: true, release: second },
      ],
    });
    registry.register(second, moduleFor(second));
    expect(registry.getSnapshot().toolbar.map((entry) => entry.id)).toEqual(["example/b/action"]);
    registry.dispose();
  });

  it.each([
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, after: ["missing/plugin/action"] },
      ],
    },
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, after: ["example/action/b"] },
        { localId: "b", kind: "toolbar", order: 0, after: ["example/action/a"] },
      ],
    },
    {
      contributions: [
        { localId: "a", kind: "toolbar", order: 0, before: ["example/action/b"] },
        { localId: "b", kind: "decorator", order: 0 },
      ],
    },
  ] as const)(
    "rejects missing dependencies, cycles and cross-kind constraints",
    ({ contributions }) => {
      expect(() => createComposerUiRegistry(selection([release({ contributions })]))).toThrow(
        Error,
      );
    },
  );

  it("requires explicit replacement selection and falls back when that contribution fails", () => {
    const layout = release({
      pluginId: "example/layout",
      contributions: [
        { localId: "first", kind: "replacement", order: 0, slots: ["controls", "toolbar"] },
        { localId: "second", kind: "replacement", order: 1, slots: ["controls", "toolbar"] },
        { localId: "frame", kind: "decorator", order: 0 },
      ],
    });
    const unselected = createComposerUiRegistry(selection([layout]));
    unselected.register(layout, moduleFor(layout));
    expect(unselected.getSnapshot().replacement).toBeNull();
    unselected.dispose();
    const registry = createComposerUiRegistry(selection([layout], "example/layout/second"));
    registry.register(layout, moduleFor(layout));
    expect(registry.getSnapshot().replacement?.id).toBe("example/layout/second");
    registry.reportRenderFailure("example/layout/second", new Error("render failed"));
    expect(registry.getSnapshot().replacement).toBeNull();
    expect(registry.getSnapshot().decorators.map((entry) => entry.id)).toEqual([
      "example/layout/frame",
    ]);
    expect(registry.getSnapshot().diagnostics).toContainEqual(
      expect.objectContaining({
        pluginId: "example/layout",
        contributionId: "example/layout/second",
        stage: "render",
      }),
    );
    registry.dispose();
  });

  it("owns partial activation cleanup and runs every finalizer once despite failures", () => {
    const selected = release();
    const registry = createComposerUiRegistry(selection([selected]));
    const finalized: string[] = [];
    const activationError = new Error("activation failed");
    expect(() =>
      registry.register(
        selected,
        moduleFor(selected, {
          activate: (onCleanup) => {
            onCleanup(() => {
              finalized.push("first");
            });
            onCleanup(() => {
              finalized.push("second");
              throw new Error("cleanup failed");
            });
            throw activationError;
          },
        }),
      ),
    ).toThrow(activationError);
    expect([...finalized].sort()).toEqual(["first", "second"]);
    expect(registry.getSnapshot().toolbar).toEqual([]);
    expect(
      registry
        .getSnapshot()
        .diagnostics.map((entry) => entry.stage)
        .sort(),
    ).toEqual(["activation", "cleanup"]);
    const remove = registry.register(
      selected,
      moduleFor(selected, {
        activate: (onCleanup) => {
          onCleanup(() => {
            finalized.push("active");
          });
        },
      }),
    );
    remove();
    remove();
    const removeAgain = registry.register(
      selected,
      moduleFor(selected, {
        activate: (onCleanup) => {
          onCleanup(() => {
            finalized.push("new");
          });
        },
      }),
    );
    remove();
    expect(registry.getSnapshot().toolbar).toHaveLength(1);
    registry.dispose();
    removeAgain();
    registry.dispose();
    expect([...finalized].sort()).toEqual(["active", "first", "new", "second"]);
    expect(() => registry.register(selected, moduleFor(selected))).toThrow(Error);
  });
});

describe("composer intent validation", () => {
  it("blocks missing required policy through load failure and cleanup, while questions remain answerable", () => {
    const selected = policyRelease();
    const registry = createComposerUiRegistry(selection([selected]));
    expect(registry.validate(intent())).toMatchObject({
      decision: "reject",
      contributionId: "example/action/policy",
    });
    registry.markUnavailable(selected.pluginId, new Error("remote is missing"));
    expect(registry.getSnapshot().diagnostics).toContainEqual(
      expect.objectContaining({ pluginId: "example/action", stage: "load" }),
    );
    expect(registry.validate(intent()).decision).toBe("reject");
    expect(registry.validate({ ...intent(), submissionTarget: "pending-user-input" })).toEqual({
      decision: "allow",
    });
    const remove = registry.register(selected, moduleFor(selected));
    expect(registry.validate(intent())).toEqual({ decision: "allow" });
    remove();
    expect(registry.validate(intent()).decision).toBe("reject");
    registry.dispose();
  });

  it.each([
    () => {
      throw new Error("policy failed");
    },
    () => undefined,
    () => ({ decision: "reject", message: "" }),
    () => Promise.resolve({ decision: "allow" }),
    (value: ComposerIntent) => {
      Object.assign(value.snapshot, { text: "changed" });
      return { decision: "allow" };
    },
  ])("fails closed for invalid, asynchronous or throwing policy implementations", (validate) => {
    const selected = policyRelease();
    const registry = createComposerUiRegistry(selection([selected]));
    registry.register(selected, {
      uiPlugin: {
        ...moduleFor(selected).uiPlugin,
        contributions: [{ localId: "policy", kind: "composer.intent.validate", validate }],
      },
    });
    const captured = intent();
    expect(registry.validate(captured)).toMatchObject({
      decision: "reject",
      contributionId: "example/action/policy",
    });
    expect(captured.snapshot.text).toBe("Draft text");
    expect(registry.getSnapshot().diagnostics[0]?.stage).toBe("validation");
    registry.dispose();
  });

  it("stops at the first rejection and preserves policy when an unrelated visual contribution fails", () => {
    const selected = release({
      contributions: [
        { localId: "first", kind: "composer.intent.validate", required: true, order: 0 },
        { localId: "later", kind: "composer.intent.validate", required: true, order: 1 },
        { localId: "button", kind: "toolbar", order: 0 },
      ],
    });
    const registry = createComposerUiRegistry(selection([selected]));
    let laterRan = false;
    registry.register(
      selected,
      moduleFor(selected, {
        contributions: [
          {
            localId: "first",
            kind: "composer.intent.validate",
            validate: () => ({ decision: "reject", message: "Review draft" }),
          },
          {
            localId: "later",
            kind: "composer.intent.validate",
            validate: () => {
              laterRan = true;
              return { decision: "allow" };
            },
          },
          { localId: "button", kind: "toolbar", Component: () => null },
        ],
      }),
    );
    registry.reportRenderFailure("example/action/button", new Error("button crashed"));
    expect(registry.validate(intent())).toEqual({
      decision: "reject",
      message: "Review draft",
      contributionId: "example/action/first",
    });
    expect(laterRan).toBe(false);
    registry.dispose();
  });
});

describe("retained composer controller", () => {
  it("keeps immutable snapshots and rejects stale actions until the owner reconnects", () => {
    const initial = intent().snapshot;
    let text = initial.text;
    const owner = createComposerController(initial, {
      appendText: (suffix) => {
        text += suffix;
      },
      replaceText: (next) => {
        text = next;
      },
      requestSubmit: () => true,
    });
    const firstSnapshot = owner.controller.getSnapshot();
    let changes = 0;
    const unsubscribe = owner.controller.subscribe(() => {
      changes++;
    });
    owner.publish({ ...initial });
    expect(changes).toBe(0);
    owner.controller.actions.appendText(" suffix");
    owner.publish({ ...initial, text, revision: 2 });
    expect(changes).toBe(1);
    expect(firstSnapshot.text).toBe("Draft text");
    expect(() => Object.assign(owner.controller.getSnapshot(), { text: "outside change" })).toThrow(
      TypeError,
    );
    expect(owner.controller.getSnapshot().text).toBe("Draft text suffix");
    expect(() => owner.publish({ ...initial, environmentId: "environment-b" })).toThrow(Error);
    expect(owner.controller.getSnapshot().environmentId).toBe("environment-a");
    owner.dispose();
    expect(owner.controller.actions.replaceText("wrong draft")).toBe(false);
    expect(text).toBe("Draft text suffix");
    owner.resume();
    owner.controller.actions.replaceText("reconnected");
    expect(text).toBe("reconnected");
    unsubscribe();
    owner.dispose();
  });
});
