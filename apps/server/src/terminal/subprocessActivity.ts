// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import type { TerminalSummary } from "@t3tools/contracts/terminal";

type Activity = TerminalSummary["commandActivity"];
const agents = new Set([
  "codex",
  "claude",
  "claude-code",
  "opencode",
  "gemini",
  "agy",
  "cursor-agent",
  "agent",
  "kiro-cli",
  "copilot",
  "pi",
  "grok",
  "muse",
  "fx",
]);
const builds = new Set([
  "ninja",
  "ninja-build",
  "soong_ui",
  "soong_build",
  "make",
  "gmake",
  "gradle",
  "gradlew",
  "bazel",
  "cmake",
  "cargo",
]);

export function managedCommand(name: string | null) {
  if (!name) return false;
  const command = name.toLowerCase();
  return agents.has(command) || builds.has(command);
}

export function terminalHook(content: string): Activity {
  const event = /^(?:633;(?:SYNARA|T3CODE)_AGENT_EVENT=)(Start|Stop|PermissionRequest)$/.exec(
    content,
  )?.[1];
  if (event === "Start") return "running";
  if (event === "Stop") return "completed";
  if (event === "PermissionRequest") return "waiting";
  return undefined;
}

// Kept separate from process liveness. A CLI awaiting its next prompt still owns the PTY.
export class TerminalCommandActivity {
  phase: Activity;
  changedAt: string | undefined;
  private hooked = false;
  private seenChild = false;

  hook(phase: NonNullable<Activity>) {
    this.hooked = this.seenChild || phase !== "completed";
    this.phase = phase;
  }

  inspect(running: boolean, name: string | null) {
    if (running) {
      this.seenChild = true;
      if (!this.hooked) {
        this.phase = managedCommand(name)
          ? "running"
          : this.phase === "running"
            ? "completed"
            : undefined;
      }
    } else {
      this.seenChild = false;
      this.hooked = false;
      if (this.phase) this.phase = "completed";
    }
  }
}
