import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  withProviderPreparationSelection,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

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

  it("keeps an unavailable preparation selected on an unstarted thread", () => {
    const unavailable = [codexProvider({ availability: "unavailable" })];
    expect(
      resolveUnstartedThreadModelSelection(unstarted, unavailable, () => claude, {
        [codex.instanceId]: withProviderPreparationSelection(
          { driver: ProviderDriverKind.make("codex") },
          "example/preparation#removed",
        ),
      }),
    ).toBe(codex);
  });

  it("keeps the seed while its agent is still being checked, or once the thread started", () => {
    const checking = [codexProvider({ status: "warning" })];
    expect(resolveUnstartedThreadModelSelection(unstarted, checking, () => claude)).toBe(codex);
    const started = { ...unstarted, itemCount: 1 };
    expect(resolveUnstartedThreadModelSelection(started, [codexProvider({})], () => claude)).toBe(
      codex,
    );
  });
});
