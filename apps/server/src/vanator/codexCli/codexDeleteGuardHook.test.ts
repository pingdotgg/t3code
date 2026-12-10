import { describe, expect, it } from "@effect/vitest";

import {
  CODEX_DELETE_GUARD_FAILURE_REASON,
  runCodexDeleteGuardHook,
} from "./codexDeleteGuardHook.ts";

async function* chunksOf(text: string): AsyncGenerator<Buffer> {
  yield Buffer.from(text, "utf8");
}

async function runHook(input: {
  readonly payload?: string;
  readonly stdin?: AsyncIterable<Buffer | string>;
  readonly workspaceRoot?: string;
  readonly platform?: NodeJS.Platform;
  readonly classify?: Parameters<typeof runCodexDeleteGuardHook>[0] extends infer O
    ? O extends { readonly classify?: infer C }
      ? C
      : never
    : never;
}) {
  let stdout = "";
  let stderr = "";
  let exitCode: number | undefined;
  await runCodexDeleteGuardHook({
    stdin: input.stdin ?? chunksOf(input.payload ?? ""),
    writeStdout: (text) => {
      stdout += text;
    },
    writeStderr: (text) => {
      stderr += text;
    },
    setExitCode: (code) => {
      exitCode = code;
    },
    workspaceRoot: input.workspaceRoot,
    platform: input.platform ?? "win32",
    ...(input.classify === undefined ? {} : { classify: input.classify }),
  });
  return { stdout, stderr, exitCode };
}

describe("runCodexDeleteGuardHook", () => {
  it("fails closed with deny JSON when payload is invalid or an internal error is thrown", async () => {
    const invalidJson = await runHook({ payload: "{not-json" });
    expect(invalidJson.exitCode).toBeUndefined();
    expect(JSON.parse(invalidJson.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: CODEX_DELETE_GUARD_FAILURE_REASON,
      },
    });

    const missingCommand = await runHook({
      payload: JSON.stringify({ cwd: "E:\\work", tool_name: "Bash", tool_input: {} }),
      workspaceRoot: "E:\\work",
    });
    expect(JSON.parse(missingCommand.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: CODEX_DELETE_GUARD_FAILURE_REASON,
      },
    });

    const classifierCrash = await runHook({
      payload: JSON.stringify({
        cwd: "E:\\work",
        tool_name: "Bash",
        tool_input: { command: "Write-Output hi" },
      }),
      workspaceRoot: "E:\\work",
      classify: () => {
        throw new Error("boom");
      },
    });
    expect(JSON.parse(classifierCrash.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: CODEX_DELETE_GUARD_FAILURE_REASON,
      },
    });
  });

  it("denies outside-workspace deletes via @t3tools/shared/deleteGuard and allows safe commands", async () => {
    const denied = await runHook({
      payload: JSON.stringify({
        cwd: "E:\\work\\repo",
        tool_name: "Bash",
        tool_input: { command: "Remove-Item -Recurse -Force E:\\outside\\target.txt" },
      }),
      workspaceRoot: "E:\\work\\repo",
      platform: "win32",
    });
    const parsed = JSON.parse(denied.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(parsed.hookSpecificOutput.permissionDecision).toBe("deny");
    expect(parsed.hookSpecificOutput.permissionDecisionReason).toContain("outside");

    const allowed = await runHook({
      payload: JSON.stringify({
        cwd: "E:\\work\\repo",
        tool_name: "Bash",
        tool_input: { command: "Write-Output hello" },
      }),
      workspaceRoot: "E:\\work\\repo",
      platform: "win32",
    });
    expect(allowed.stdout).toBe("");
    expect(allowed.exitCode).toBeUndefined();
  });
});
