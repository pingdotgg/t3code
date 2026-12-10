import { describe, expect, it } from "@effect/vitest";
import { parse as parseToml } from "smol-toml";

import {
  assertCodexCliPathsIsolated,
  CODEX_DELETE_GUARD_STATUS_MESSAGE,
  CODEX_DELETE_GUARD_TIMEOUT_SEC,
  CodexCliConfigError,
  pathsOverlap,
  prepareCodexCliConfig,
} from "./codexCliConfig.ts";

describe("prepareCodexCliConfig", () => {
  it("writes Windows unelevated sandbox, fail-closed PreToolUse hook with timeout, and exact literal workspace trust", () => {
    const hookCommand = "& 'C:\\Program Files\\VENATOR\\t3.exe' '__codex-delete-guard'";
    const workspaceRoot = "E:\\Projects\\My Repo";

    const rendered = prepareCodexCliConfig("", {
      hookCommand,
      workspaceRoot,
      platform: "win32",
    });

    // Exact literal key keeps Windows backslashes intact rather than writing a wider git root.
    expect(rendered).toContain(`[projects.'${workspaceRoot}']`);

    const parsed = parseToml(rendered) as Record<string, unknown>;
    expect(parsed.check_for_update_on_startup).toBe(false);
    expect(parsed.features).toEqual({ hooks: true, apps: false, plugins: false });
    expect(parsed.tui).toEqual({ screen_reader_detection_done: true });
    expect(parsed.windows).toEqual({ sandbox: "unelevated" });
    expect(parsed.projects).toEqual({
      [workspaceRoot]: { trust_level: "trusted" },
    });

    const preToolUse = (
      parsed.hooks as { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> }
    ).PreToolUse;
    expect(preToolUse).toHaveLength(1);
    expect(preToolUse[0]!.hooks[0]).toEqual({
      type: "command",
      command: hookCommand,
      timeout: CODEX_DELETE_GUARD_TIMEOUT_SEC,
      statusMessage: CODEX_DELETE_GUARD_STATUS_MESSAGE,
      onFailure: "block",
    });

    // Idempotent on second run.
    expect(
      prepareCodexCliConfig(rendered, {
        hookCommand,
        workspaceRoot,
        platform: "win32",
      }),
    ).toBe(rendered);
  });

  it("upgrades an existing guard hook missing timeout and preserves elevated sandbox", () => {
    const hookCommand = "& 'C:\\venator\\t3.exe' '__codex-delete-guard'";
    const existing = [
      "[features]",
      "hooks = true",
      "",
      "[windows]",
      'sandbox = "elevated"',
      "",
      "[[hooks.PreToolUse]]",
      "",
      "[[hooks.PreToolUse.hooks]]",
      'type = "command"',
      `command = ${JSON.stringify(hookCommand)}`,
      `statusMessage = "${CODEX_DELETE_GUARD_STATUS_MESSAGE}"`,
      'onFailure = "block"',
      "",
    ].join("\n");

    const updated = prepareCodexCliConfig(existing, {
      hookCommand,
      workspaceRoot: "E:\\work\\app",
      platform: "win32",
    });
    const parsed = parseToml(updated) as Record<string, unknown>;
    expect(parsed.windows).toEqual({ sandbox: "elevated" });
    const hooks = (parsed.hooks as { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> })
      .PreToolUse;
    expect(hooks).toHaveLength(1);
    expect(hooks[0]!.hooks[0]?.timeout).toBe(CODEX_DELETE_GUARD_TIMEOUT_SEC);
  });

  it("refuses when the workspace is explicitly marked untrusted (case-insensitive on Windows)", () => {
    const existing = `[projects.'e:\\work\\secret']\ntrust_level = "untrusted"\n`;
    expect(() =>
      prepareCodexCliConfig(existing, {
        hookCommand: "& 'C:\\t3.exe' '__codex-delete-guard'",
        workspaceRoot: "E:\\Work\\Secret",
        platform: "win32",
      }),
    ).toThrow(CodexCliConfigError);
  });
});

describe("path containment refusal", () => {
  it("detects bidirectional containment and equality case-insensitively on Windows", () => {
    expect(pathsOverlap("E:\\Work\\Repo", "e:\\work\\repo\\.codex", "win32")).toBe(true);
    expect(pathsOverlap("E:\\Work\\Repo\\Sub", "e:\\work\\repo", "win32")).toBe(true);
    expect(pathsOverlap("E:\\Work\\Repo", "\\\\?\\e:\\work\\repo", "win32")).toBe(true);
    // Sibling directories sharing a prefix must not false-positive.
    expect(pathsOverlap("E:\\Work\\Repo", "E:\\Work\\Repo-codex", "win32")).toBe(false);
    expect(pathsOverlap("C:\\Users\\a\\.t3\\secrets", "E:\\Work\\Repo", "win32")).toBe(false);
  });

  it("refuses when workspace overlaps CODEX_HOME, token dir, or secrets dir in either direction", () => {
    const cases = [
      {
        name: "workspace contains CODEX_HOME",
        workspaceRoot: "E:\\Work\\Repo",
        codexHomes: ["e:\\work\\repo\\codex-home"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
      },
      {
        name: "CODEX_HOME contains workspace",
        workspaceRoot: "C:\\Users\\dev\\.codex\\projects\\app",
        codexHomes: ["c:\\users\\dev\\.codex"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
      },
      {
        name: "workspace contains token dir",
        workspaceRoot: "C:\\Users\\dev\\.t3",
        codexHomes: ["D:\\codex-home"],
        tokenDir: "c:\\users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "c:\\users\\dev\\.t3\\secrets",
      },
      {
        name: "token dir contains workspace",
        workspaceRoot: "C:\\Users\\dev\\.t3\\secrets\\codex-cli\\nested",
        codexHomes: ["D:\\codex-home"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
      },
      {
        name: "workspace overlaps VENATOR hook code root (dogfooding)",
        workspaceRoot: "E:\\vanator-ADE\\wt-d7",
        codexHomes: ["C:\\Users\\dev\\.t3\\codex-home"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
        hookCodeRoots: ["e:\\vanator-ade\\wt-d7"],
      },
      {
        name: "workspace is inside VENATOR hook code root",
        workspaceRoot: "E:\\vanator-ADE\\wt-d7\\apps\\web",
        codexHomes: ["C:\\Users\\dev\\.t3\\codex-home"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
        hookCodeRoots: ["E:\\vanator-ADE\\wt-d7"],
      },
    ];

    for (const testCase of cases) {
      let caught: unknown;
      try {
        assertCodexCliPathsIsolated({ ...testCase, platform: "win32" });
      } catch (error) {
        caught = error;
      }
      expect(caught, testCase.name).toBeInstanceOf(CodexCliConfigError);
      expect((caught as CodexCliConfigError).reason, testCase.name).toBe("unsafe_path");
    }

    expect(() =>
      assertCodexCliPathsIsolated({
        workspaceRoot: "E:\\Work\\Repo",
        codexHomes: ["C:\\Users\\dev\\.t3\\codex-home"],
        tokenDir: "C:\\Users\\dev\\.t3\\secrets\\codex-cli",
        secretsDir: "C:\\Users\\dev\\.t3\\secrets",
        hookCodeRoots: ["C:\\Program Files\\VENATOR", "C:\\Program Files\\nodejs"],
        platform: "win32",
      }),
    ).not.toThrow();
  });
});
