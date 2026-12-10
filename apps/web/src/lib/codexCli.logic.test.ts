import { CodexCliError, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { terminalNumber } from "@t3tools/shared/terminalLabels";
import { describe, expect, it } from "vite-plus/test";

import {
  nextCodexCliTerminalId,
  orderCodexCliProviders,
  resolveDefaultCodexCliInstanceId,
  resolveTerminalCloseStrategy,
  shouldReportCodexCliLaunchFailure,
  staleCodexCliTerminalIds,
  type CodexCliProviderCandidate,
} from "./codexCli.logic";

const codexDriver = ProviderDriverKind.make("codex");
const claudeDriver = ProviderDriverKind.make("claudeAgent");

function provider(
  instanceId: string,
  driver: ProviderDriverKind,
  enabled = true,
  displayName?: string,
): CodexCliProviderCandidate {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver,
    enabled,
    ...(displayName !== undefined ? { displayName } : {}),
  };
}

describe("codexCli instance selection", () => {
  it("prefers the thread's enabled Codex instance and orders it first", () => {
    const providers = [
      provider("claudeAgent", claudeDriver, true),
      provider("codex-primary", codexDriver, true, "Codex Primary"),
      provider("codex-work", codexDriver, true, "Codex Work"),
      provider("codex-off", codexDriver, false, "Codex Disabled"),
    ];
    const workId = ProviderInstanceId.make("codex-work");

    expect(resolveDefaultCodexCliInstanceId(providers, workId)).toBe(workId);
    expect(orderCodexCliProviders(providers, workId).map((entry) => entry.instanceId)).toEqual([
      ProviderInstanceId.make("codex-work"),
      ProviderInstanceId.make("codex-primary"),
    ]);
  });

  it("falls back to the first enabled Codex instance when the thread uses another or disabled provider", () => {
    const providers = [
      provider("claudeAgent", claudeDriver, true),
      provider("codex-disabled", codexDriver, false),
      provider("codex-fallback", codexDriver, true),
      provider("codex-second", codexDriver, true),
    ];

    expect(
      resolveDefaultCodexCliInstanceId(providers, ProviderInstanceId.make("claudeAgent")),
    ).toBe(ProviderInstanceId.make("codex-fallback"));
    expect(
      resolveDefaultCodexCliInstanceId(providers, ProviderInstanceId.make("codex-disabled")),
    ).toBe(ProviderInstanceId.make("codex-fallback"));
  });

  it("returns null when no enabled Codex provider exists", () => {
    const providers = [
      provider("claudeAgent", claudeDriver, true),
      provider("codex-disabled", codexDriver, false),
    ];

    expect(resolveDefaultCodexCliInstanceId(providers, null)).toBeNull();
    expect(orderCodexCliProviders(providers, null)).toEqual([]);
  });
});

describe("codexCli close routing and terminal id allocation", () => {
  it("routes only Codex CLI terminals to stopCodexCli and keeps regular terminals on terminal.close", () => {
    const tracked = new Set(["codex-cli-1", "custom-cli-id"]);

    expect(
      resolveTerminalCloseStrategy({
        terminalId: "codex-cli-1",
        trackedCodexCliTerminalIds: tracked,
      }),
    ).toBe("codex-cli");
    expect(
      resolveTerminalCloseStrategy({
        terminalId: "custom-cli-id",
        trackedCodexCliTerminalIds: tracked,
      }),
    ).toBe("codex-cli");
    // Reloaded tabs lose in-memory tracking but retain their codex-cli- prefix.
    expect(
      resolveTerminalCloseStrategy({
        terminalId: "codex-cli-2",
        trackedCodexCliTerminalIds: new Set(),
      }),
    ).toBe("codex-cli");
    expect(
      resolveTerminalCloseStrategy({
        terminalId: "term-1",
        trackedCodexCliTerminalIds: tracked,
      }),
    ).toBe("terminal");
    expect(
      resolveTerminalCloseStrategy({
        terminalId: "default",
        trackedCodexCliTerminalIds: tracked,
      }),
    ).toBe("terminal");
  });

  it("allocates unique Codex CLI ids that never collide with existing ids or project-script reusable ids", () => {
    const first = nextCodexCliTerminalId(["term-1", "codex-cli-1"]);
    expect(first).toBe("codex-cli-2");
    expect(terminalNumber(first)).toBeUndefined();

    const suffixed = nextCodexCliTerminalId(["codex-cli-1"], "abcd");
    expect(suffixed).toBe("codex-cli-2-abcd");
    expect(terminalNumber(suffixed)).toBeUndefined();
  });
});

describe("codexCli session recovery", () => {
  it("treats only Codex CLI tabs with no local or server session as dead", () => {
    expect(
      staleCodexCliTerminalIds(
        ["default", "codex-cli-1", "codex-cli-2", "codex-cli-3"],
        new Set(["codex-cli-2"]),
        new Set(["codex-cli-3", "default"]),
      ),
    ).toEqual(["codex-cli-1"]);
  });

  it("reports launch failures except the stopped result of a stop the user asked for", () => {
    const stopped = new CodexCliError({ reason: "stopped", detail: "stopped while starting" });
    const failed = new CodexCliError({ reason: "launch_failed", detail: "boom" });
    expect(shouldReportCodexCliLaunchFailure(stopped, true)).toBe(false);
    expect(shouldReportCodexCliLaunchFailure(stopped, false)).toBe(true);
    expect(shouldReportCodexCliLaunchFailure(failed, true)).toBe(true);
    expect(shouldReportCodexCliLaunchFailure(new Error("network"), true)).toBe(true);
  });
});
