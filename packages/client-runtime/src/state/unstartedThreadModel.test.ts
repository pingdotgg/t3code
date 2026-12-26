import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { describe, expect, it, vi } from "vite-plus/test";

import { resolveUnstartedThreadModelSelection } from "./unstartedThreadModel.ts";

const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus-4-6" };
const unstarted = { modelSelection: codex, latestRun: null, itemCount: 0, runtime: null };

function codexProvider(fields: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: codex.instanceId,
    enabled: true,
    installed: false,
    status: "error",
    auth: { status: "unknown" },
    ...fields,
  } as ServerProvider;
}

describe("resolveUnstartedThreadModelSelection", () => {
  it("replaces an unstarted thread's seed whose agent is not installed", () => {
    expect(resolveUnstartedThreadModelSelection(unstarted, [codexProvider({})], () => claude)).toBe(
      claude,
    );
  });

  it("replaces an unstarted thread's seed whose agent is disabled", () => {
    const disabled = [codexProvider({ enabled: false, status: "disabled" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, disabled, () => claude)).toBe(claude);
  });

  // regression: #54348 the startup thread is seeded with a model an older Codex cannot run
  it("replaces an unstarted thread's seed whose model needs a provider update", () => {
    const outdated = codexProvider({
      installed: true,
      status: "ready",
      updateRequiredModels: [{ slug: codex.model, name: "GPT-5.4", minVersion: "2.0.0" }],
    });
    const own = { ...codex, model: "gpt-older" };
    const resolve = (ownDefault: typeof own | null, models: ServerProvider["models"] = []) =>
      resolveUnstartedThreadModelSelection(unstarted, [{ ...outdated, models }], (instanceId) =>
        instanceId === codex.instanceId ? ownDefault : claude,
      );
    expect(resolve(own)).toBe(own);
    expect(resolve(null)).toBe(claude);
    expect(resolve(own, [{ slug: codex.model, isCustom: true } as never])).toBe(codex);
  });

  it("keeps the seed while its agent is still being checked, or once the thread started", () => {
    const checking = [codexProvider({ status: "warning" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, checking, () => claude)).toBe(codex);
    const started = { ...unstarted, itemCount: 1 };
    expect(resolveUnstartedThreadModelSelection(started, [codexProvider({})], () => claude)).toBe(
      codex,
    );
  });

  it("replaces a seed whose provider instance was removed", () => {
    const custom = { instanceId: ProviderInstanceId.make("codex-custom"), model: "gpt-5.4" };
    const seeded = { ...unstarted, modelSelection: custom };
    const loaded = [codexProvider({ installed: true, status: "ready" })];
    const resolveDefault = vi.fn(() => claude);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, resolveDefault)).toBe(claude);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, [], resolveDefault)).toBe(custom);
    expect(resolveDefault).toHaveBeenCalledTimes(1);
    expect(resolveUnstartedThreadModelSelection(seeded, loaded, () => null)).toBe(custom);
  });
});
