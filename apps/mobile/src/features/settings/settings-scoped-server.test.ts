import {
  createSettingsSaveQueue,
  pendingModelWritesAtom,
  SAVED_CHOICE_HOLD_MS,
  saveScopedWrites,
  withPendingModelWrites,
} from "@t3tools/client-runtime/settings-save-queue";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

const firstId = "first" as EnvironmentId;
const secondId = "second" as EnvironmentId;
const firstProject = "first-project" as ProjectId;
const secondProject = "second-project" as ProjectId;

describe("mobile usage-limit settings across environments", () => {
  it.each(["autoResumeLimitedThreads"] as const)(
    "shows %s as mixed and can enable it everywhere without changing other settings",
    (key) => {
      const targets = resolveMobileSettingsTargets(
        [
          environment(firstId, { ...DEFAULT_SERVER_SETTINGS, [key]: true }),
          environment(secondId, { ...DEFAULT_SERVER_SETTINGS, [key]: false }),
        ],
        null,
      );

      expect(uniformMobileSetting(targets, key)).toBeNull();
      const writes = planMobileScopedSettingsPatch(targets, false, { [key]: true });
      expect(writes).toEqual([
        { environmentId: firstId, patch: { [key]: true } },
        { environmentId: secondId, patch: { [key]: true } },
      ]);
      const updatedTargets = targets.map((target) => ({
        ...target,
        settings: {
          ...target.settings,
          [key]:
            writes.find((write) => write.environmentId === target.environment.environmentId)?.patch[
              key
            ] ?? target.settings[key],
        },
      }));
      expect(uniformMobileSetting(updatedTargets, key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(0, 1), key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(1), key)).toBe(false);
      expect(uniformMobileSetting([], key)).toBeNull();
    },
  );
});

function environment(environmentId: EnvironmentId, settings: ServerSettings): SettingsTarget {
  return {
    environmentId,
    serverConfig: {
      settings,
      environment: { capabilities: { projectSettingsOverrides: true } },
    },
  } as SettingsTarget;
}

it("keeps a reopened model picker on the latest choice across delayed project settings updates", async () => {
  const registry = AtomRegistry.make();
  onTestFinished(() => registry.dispose());
  const settings = Atom.make(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
  const queue = createSettingsSaveQueue(() => registry.get(settings));
  const members = [firstProject, secondProject].map((id) => ({ environmentId: firstId, id }));
  const targets = () =>
    resolveMobileSettingsTargets([environment(firstId, registry.get(settings))], members);
  const displayed = () =>
    withPendingModelWrites(targets(), registry.get(pendingModelWritesAtom)).map(
      ({ settings }) => settings.defaultModelSelection,
    );
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };
  const replies: ServerSettings[] = [];
  const pick = (defaultModelSelection: typeof model | null, reject = false) =>
    saveScopedWrites(
      targets().slice(0, 1),
      (current) => planMobileScopedSettingsPatch(current, true, { defaultModelSelection }),
      queue,
      registry,
      () => settings,
      async (_, patch) => {
        if (reject) return AsyncResult.failure(Cause.interrupt());
        const saved = applyServerSettingsPatch(replies.at(-1) ?? DEFAULT_SERVER_SETTINGS, patch);
        replies.push(saved);
        return AsyncResult.success(saved);
      },
    );

  const first = pick(model);
  expect(displayed()).toEqual([model, null]);
  const second = pick(null);
  expect(displayed()).toEqual([null, null]);
  await Promise.all([first, second]);
  const earlier = replies[0]!;
  const saved = replies[1]!;
  expect(earlier.projectSettingsOverrides[firstProject]?.defaultModelSelection).toEqual(model);

  // An unrelated star can reach the same settings stream before either model update.
  registry.set(settings, {
    ...DEFAULT_SERVER_SETTINGS,
    favorites: [{ provider: model.instanceId, model: model.model }],
  });
  registry.set(settings, earlier);
  expect(displayed()).toEqual([null, null]);
  registry.set(settings, saved);
  expect(registry.get(pendingModelWritesAtom)).toHaveLength(0);

  const rejected = pick(model, true);
  expect(displayed()).toEqual([model, null]);
  await rejected;
  expect(displayed()).toEqual([null, null]);
  // Both updates are skipped, and another client's pick looks like the superseded one.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => void vi.useRealTimers());
  await pick(model);
  await pick(null);
  registry.set(settings, earlier);
  expect(displayed()).toEqual([null, null]);
  await vi.advanceTimersByTimeAsync(SAVED_CHOICE_HOLD_MS);
  expect(displayed()).toEqual([model, null]);
  expect(registry.get(pendingModelWritesAtom)).toHaveLength(0);
});

describe("mobile project settings scope", () => {
  it("edits each checkout's own override without changing either environment default", () => {
    const firstSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "paragraph",
      projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } },
    };
    const secondSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "turn",
      projectSettingsOverrides: {},
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, firstSettings), environment(secondId, secondSettings)],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );

    const writes = planMobileScopedSettingsPatch(targets, true, {
      responseStreamingMode: "turn",
    });
    expect(writes).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrides: {
            [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
          },
        },
      },
      {
        environmentId: secondId,
        patch: { projectSettingsOverrides: { [secondProject]: { responseStreamingMode: "turn" } } },
      },
    ]);
    expect(firstSettings.responseStreamingMode).toBe("paragraph");
    expect(secondSettings.responseStreamingMode).toBe("turn");
  });

  it("resets only the selected page's override and rejects environment-wide writes", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
      },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings)],
      [{ environmentId: firstId, id: firstProject }],
    );

    expect(planMobileScopedSettingsClear(targets, ["responseStreamingMode"])).toEqual([
      {
        environmentId: firstId,
        patch: { projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } } },
      },
    ]);
    expect(
      planMobileScopedSettingsPatch(targets, true, { enableProviderUpdateChecks: false }),
    ).toEqual([]);
  });
});

describe("managed settings across environments", () => {
  it("names the manager when any selected environment locks the setting", () => {
    const managed = {
      ...environment(secondId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(secondId, DEFAULT_SERVER_SETTINGS).serverConfig,
        managedPolicy: { organization: "Example Corp", lockedSettings: ["storageCleanup"] },
      },
    } as SettingsTarget;
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, DEFAULT_SERVER_SETTINGS), managed],
      null,
    );

    expect(managedSettingReason(targets, ["storageCleanup.logsAfterDays"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull", "storageCleanup"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull"])).toBeUndefined();
    expect(managedSettingReason(targets.slice(0, 1), ["storageCleanup"])).toBeUndefined();
  });
});
