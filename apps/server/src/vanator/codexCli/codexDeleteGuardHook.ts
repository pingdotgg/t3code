// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- a short-lived hook process that Codex runs before the CLI runtime exists.
import {
  classifyDeleteCommand,
  type DeleteGuardInput,
  type DeleteGuardResult,
  hostDeleteGuardProbes,
} from "@t3tools/shared/deleteGuard";
import * as HostProcess from "@t3tools/shared/HostProcess";

export const CODEX_WORKSPACE_ROOT_ENV = "VENATOR_CODEX_WORKSPACE_ROOT";
export const CODEX_DELETE_GUARD_FAILURE_REASON = "VENATOR delete guard failed";

interface PreToolUsePayload {
  readonly cwd: string;
  readonly tool_name: string;
  readonly tool_input?: unknown;
}

function parsePreToolUsePayload(raw: string): PreToolUsePayload {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("PreToolUse payload must be a JSON object.");
  }
  const cwd = Reflect.get(parsed, "cwd");
  const toolName = Reflect.get(parsed, "tool_name");
  if (typeof cwd !== "string" || typeof toolName !== "string") {
    throw new Error("PreToolUse payload is missing cwd or tool_name.");
  }
  return {
    cwd,
    tool_name: toolName,
    tool_input: Reflect.get(parsed, "tool_input"),
  };
}

function commandOf(toolInput: unknown): string | undefined {
  if (typeof toolInput !== "object" || toolInput === null) return undefined;
  const command = Reflect.get(toolInput, "command") ?? Reflect.get(toolInput, "cmd");
  if (typeof command === "string") return command;
  return Array.isArray(command) ? command.join(" ") : undefined;
}

export function formatCodexDenyReply(reason: string): string {
  const reply = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  });
  // PowerShell re-encodes this output, so keep it ASCII.
  return reply.replace(
    /[\u007f-\uffff]/g,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Evaluates one Codex PreToolUse payload, returning deny JSON or undefined to allow.
 * Known limitation: Codex's `write_stdin` into an already-running command never triggers
 * PreToolUse, so this guard cannot inspect deletes typed into a long-lived shell session.
 */
export function evaluateCodexPreToolUse(input: {
  readonly payload: string;
  readonly workspaceRoot: string | undefined;
  readonly platform: NodeJS.Platform;
  readonly classify?: (input: DeleteGuardInput) => DeleteGuardResult;
}): string | undefined {
  const payload = parsePreToolUsePayload(input.payload);
  // A patch is file text, not a shell command.
  if (payload.tool_name === "apply_patch") return undefined;
  const command = commandOf(payload.tool_input);
  if (command === undefined) {
    if (payload.tool_name === "Bash") throw new Error("A shell call arrived without a command.");
    return undefined;
  }
  const classify = input.classify ?? classifyDeleteCommand;
  const result = classify({
    command,
    hookCwd: payload.cwd,
    roots: [input.workspaceRoot || payload.cwd],
    platform: input.platform,
    shell: input.platform === "win32" ? "powershell" : "posix",
    ...hostDeleteGuardProbes(input.platform),
  });
  if (result.kind !== "deny") return undefined;
  return formatCodexDenyReply(result.reason);
}

export interface RunCodexDeleteGuardHookOptions {
  readonly stdin?: AsyncIterable<Buffer | string>;
  readonly writeStdout?: (text: string) => void;
  readonly writeStderr?: (text: string) => void;
  readonly setExitCode?: (code: number) => void;
  readonly workspaceRoot?: string | undefined;
  readonly platform?: NodeJS.Platform;
  readonly classify?: (input: DeleteGuardInput) => DeleteGuardResult;
}

/** Fails closed internally: every unexpected error prints deny JSON so Codex blocks the tool call. */
export async function runCodexDeleteGuardHook(
  options?: RunCodexDeleteGuardHookOptions,
): Promise<void> {
  const writeStdout = options?.writeStdout ?? ((text: string) => process.stdout.write(text));
  const writeStderr = options?.writeStderr ?? ((text: string) => process.stderr.write(text));
  const setExitCode =
    options?.setExitCode ??
    ((code: number) => {
      process.exitCode = code;
    });
  try {
    const stdin = options?.stdin ?? process.stdin;
    const chunks: Array<Buffer> = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    const reply = evaluateCodexPreToolUse({
      payload: Buffer.concat(chunks).toString("utf8"),
      workspaceRoot: options ? options.workspaceRoot : process.env[CODEX_WORKSPACE_ROOT_ENV],
      platform: options?.platform ?? HostProcess.Platform.defaultValue(),
      ...(options?.classify === undefined ? {} : { classify: options.classify }),
    });
    if (reply !== undefined) writeStdout(reply);
  } catch {
    try {
      // Exit 0 lets Codex parse hookSpecificOutput deny JSON directly with the exact failure reason.
      writeStdout(formatCodexDenyReply(CODEX_DELETE_GUARD_FAILURE_REASON));
    } catch {
      // Fallback when stdout is broken: exit 2 + stderr still blocks the call.
      try {
        writeStderr(`${CODEX_DELETE_GUARD_FAILURE_REASON}\n`);
      } catch {}
      setExitCode(2);
    }
  }
}
