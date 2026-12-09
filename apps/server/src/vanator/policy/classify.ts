import type { DesktopLevel } from "@t3tools/contracts";

import { WINDOWS_MCP_EXCLUDED_TOOLS } from "../desktop/windowsMcpInstall.ts";

export type { DesktopLevel };

export type RiskClass = "observe" | "act" | "launch" | "floor-only" | "unknown" | "excluded";

export interface Target {
  readonly processName?: string;
  readonly windowTitle?: string;
  readonly elementName?: string;
  readonly controlType?: string;
  readonly isPassword?: boolean;
}

export interface DecideInput {
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly target?: Target | undefined;
  readonly level: DesktopLevel;
  readonly allowlist: ReadonlyArray<string>;
  readonly sensitiveApps: ReadonlyArray<string>;
  readonly screenshotConsent: boolean;
  /** Process names of the app hosting this server; acting on them could answer its own cards. */
  readonly hostApps?: ReadonlyArray<string>;
}

export interface Decision {
  readonly kind: "allow" | "ask" | "refuse";
  readonly class: RiskClass;
  readonly floorRule?: string;
  readonly reason: string;
}

const EXCLUDED_TOOLS = new Set<string>(
  WINDOWS_MCP_EXCLUDED_TOOLS.map((tool) => tool.toLowerCase()),
);

const OBSERVE_TOOLS = new Set<string>([
  "Snapshot",
  "Screenshot",
  "DisplayInventory",
  "ControlStatus",
  "Wait",
  "WaitFor",
]);

const ACT_TOOLS = new Set<string>([
  "Click",
  "Type",
  "Scroll",
  "Move",
  "MultiSelect",
  "MultiEdit",
  "Shortcut",
]);

const SHELL_AND_INTERPRETER_EXECUTABLES = new Set<string>([
  "cmd",
  "powershell",
  "pwsh",
  "wscript",
  "cscript",
  "mshta",
  "python",
  "pythonw",
  "py",
  "node",
  "bash",
  "wsl",
  "powershell_ise",
  "wt",
  "conhost",
  "openconsole",
  "pyw",
  "sh",
  "git-bash",
  "mintty",
]);

// Versioned interpreters and WSL distro launchers: python3.14t, py3, ubuntu2204, kali.
const VERSIONED_INTERPRETER_RE =
  /^(?:(?:pythonw?|pyw?)\d+(?:\.\d+)*[wt]?|(?:ubuntu|debian|kali)\d*(?:\.\d+)*)$/;

// Windows runs these through a shell or script host even with shell=False.
const SCRIPT_EXTENSIONS = new Set<string>([
  "bat",
  "cmd",
  "ps1",
  "psm1",
  "vbs",
  "vbe",
  "js",
  "jse",
  "wsf",
  "wsh",
  "hta",
]);

// Whole Start Menu names of shells, terminals and interpreters: refused.
const SHELL_APP_NAME_RE =
  /^(?:command prompt|cmd|(?:windows )?powershell(?: ise)?(?: \d+(?:\.\d+)*)?(?: \((?:x86|x64)\))?|pwsh|(?:windows )?terminal(?: preview)?|python(?: \d+(?:\.\d+)*)?(?: \([^)]*\))?|idle(?: \([^)]*\))?|node(?:\.js)?(?: command prompt)?|git bash|bash|wsl|ubuntu(?: \d+(?:\.\d+)*)?(?: lts)?|debian|kali(?: linux)?|anaconda (?:powershell )?prompt(?: \([^)]*\))?|developer (?:command prompt|powershell) for vs(?: \d+)?)$/i;

// Names that only mention one: asked, so ordinary apps like "Python Docs" stay usable.
const SHELL_LIKE_APP_NAME_RE =
  /\b(?:prompt|cmd|powershell|pwsh|terminal|console|shell|python|idle|node|bash|wsl|ubuntu|debian|kali)/i;

// Windows-MCP's flags are `bool | str`; only an explicit false-like value turns one off.
const FALSE_FLAG_STRINGS = new Set<string>(["", "false", "0", "no", "off"]);

const SYSTEM_ADMIN_APPS = new Set<string>(["regedit", "mmc", "systemsettings"]);

// T3 Code's own window, in its desktop app or in a browser tab.
const HOST_APP_WINDOW_TITLE_RE = /\bT3 Code\b/i;

const DESTRUCTIVE_SHORTCUTS = new Set<string>(["alt+f4", "delete+shift", "ctrl+delete+shift"]);

const OS_LAUNCHER_SHORTCUTS = new Set<string>([
  "r+win",
  "win+x",
  "s+win",
  "ctrl+esc+shift",
  "alt+tab",
]);

// Prefix match so "Sending", "Payment" and "Installer" also ask; over-asking is the safe side.
const ENGLISH_SENSITIVE_ACTION_RE =
  /\b(?:send|submit|pay|check\s*out|buy|purchas|place\s+order|install)/i;

const ARABIC_SENSITIVE_ACTION_TERMS = ["إرسال", "ارسال", "ادفع", "شراء", "تثبيت"] as const;

const KEY_ALIASES: Readonly<Record<string, string>> = {
  control: "ctrl",
  lctrl: "ctrl",
  rctrl: "ctrl",
  lalt: "alt",
  ralt: "alt",
  option: "alt",
  lshift: "shift",
  rshift: "shift",
  windows: "win",
  lwin: "win",
  rwin: "win",
  winleft: "win",
  winright: "win",
  meta: "win",
  super: "win",
  escape: "esc",
  del: "delete",
};

const stripQuotes = (value: string): string => {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
};

// Windows ignores trailing dots and spaces (`cmd.exe.`) and accepts drive-relative paths (`C:cmd.exe`).
const basename = (value: string): string => {
  const cleaned = stripQuotes(value).replace(/^[a-z]:/i, "");
  const slashIndex = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? cleaned.slice(slashIndex + 1) : cleaned;
  return base.replace(/[. ]+$/, "");
};

/** Normalizes a Windows process or app name for case-insensitive comparison without `.exe`. */
export function normalizeProcessName(value: string): string {
  const base = basename(value).toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

/** Extracts the lowercased base name without any trailing file extension. */
export function normalizeExecutableBaseName(value: string): string {
  const base = basename(value).toLowerCase();
  const dotIndex = base.lastIndexOf(".");
  return dotIndex > 0 ? base.slice(0, dotIndex) : base;
}

/** Normalizes a shortcut string or key array into sorted, lowercased, canonical `a+b` form. */
export function normalizeShortcut(raw: unknown): string | null {
  let parts: Array<string>;
  if (typeof raw === "string") {
    parts = raw.split("+");
  } else if (Array.isArray(raw)) {
    parts = [];
    for (const item of raw) {
      if (typeof item !== "string") return null;
      parts.push(...item.split("+"));
    }
  } else {
    return null;
  }
  const normalized = parts
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0)
    .map((part) => KEY_ALIASES[part] ?? part);
  if (normalized.length === 0) return null;
  return normalized.toSorted().join("+");
}

export function hasSensitiveActionWording(value: string | undefined): boolean {
  if (value === undefined || value.trim().length === 0) return false;
  if (ENGLISH_SENSITIVE_ACTION_RE.test(value)) return true;
  return ARABIC_SENSITIVE_ACTION_TERMS.some((term) => value.includes(term));
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function isFlagOn(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === "string") return !FALSE_FLAG_STRINGS.has(value.trim().toLowerCase());
  return true;
}

function isShellOrInterpreter(executable: string): boolean {
  const name = normalizeExecutableBaseName(executable);
  if (SHELL_AND_INTERPRETER_EXECUTABLES.has(name) || VERSIONED_INTERPRETER_RE.test(name))
    return true;
  const base = basename(executable).toLowerCase();
  const dotIndex = base.lastIndexOf(".");
  return dotIndex > 0 && SCRIPT_EXTENSIONS.has(base.slice(dotIndex + 1));
}

const CANONICAL_TOOL_NAMES = new Map<string, string>(
  [...OBSERVE_TOOLS, ...ACT_TOOLS, "Clipboard", "App", "files_trash"].map((tool) => [
    tool.toLowerCase(),
    tool,
  ]),
);

function classifyCall(tool: string, args: Record<string, unknown>): RiskClass {
  if (EXCLUDED_TOOLS.has(tool.toLowerCase())) return "excluded";
  if (tool === "files_trash") return "floor-only";
  if (OBSERVE_TOOLS.has(tool)) return "observe";
  if (ACT_TOOLS.has(tool)) return "act";
  if (tool === "Clipboard") {
    const mode = stringArg(args, "mode")?.toLowerCase();
    if (mode === "set") return "act";
    if (mode === "get") return "floor-only";
    return "unknown";
  }
  if (tool === "App") {
    const mode = stringArg(args, "mode")?.toLowerCase() ?? "launch";
    if (mode === "switch" || mode === "resize" || mode === "launch") return "launch";
    if (mode === "launch_executable") return "floor-only";
    return "unknown";
  }
  return "unknown";
}

function isSystemAdminApp(name: string | undefined): boolean {
  if (name === undefined) return false;
  return (
    SYSTEM_ADMIN_APPS.has(normalizeProcessName(name)) ||
    SYSTEM_ADMIN_APPS.has(normalizeExecutableBaseName(name))
  );
}

function isHostApp(input: DecideInput, launchName: string | undefined): boolean {
  const title = input.target?.windowTitle;
  if (title !== undefined && HOST_APP_WINDOW_TITLE_RE.test(title)) return true;
  if (launchName !== undefined && HOST_APP_WINDOW_TITLE_RE.test(launchName)) return true;
  const hostApps = new Set((input.hostApps ?? []).map(normalizeProcessName));
  const processName = input.target?.processName;
  return (
    (processName !== undefined && hostApps.has(normalizeProcessName(processName))) ||
    (launchName !== undefined && hostApps.has(normalizeProcessName(launchName)))
  );
}

/** Pure policy evaluator for Windows-MCP calls. Runs before every desktop tool call. */
export function decide(rawInput: DecideInput): Decision {
  const input = {
    ...rawInput,
    tool: CANONICAL_TOOL_NAMES.get(rawInput.tool.toLowerCase()) ?? rawInput.tool,
  };
  const riskClass = classifyCall(input.tool, input.args);
  const mode = stringArg(input.args, "mode")?.toLowerCase();

  if (riskClass === "excluded") {
    return {
      kind: "refuse",
      class: "excluded",
      reason: `Tool "${input.tool}" is excluded from desktop control.`,
    };
  }

  // Moving files outside the workspace to the Recycle Bin always asks, even at level "full".
  if (input.tool === "files_trash") {
    return {
      kind: "ask",
      class: "floor-only",
      floorRule: "files_trash_outside_workspace",
      reason: "Moving files outside the workspace to the Recycle Bin always requires approval.",
    };
  }

  // Rule 6 (refusal half) runs before any ask rule so shell/interpreter launches are never promptable.
  if (input.tool === "App" && mode === "launch_executable") {
    const executable = stringArg(input.args, "executable");
    if (executable !== undefined && isShellOrInterpreter(executable)) {
      return {
        kind: "refuse",
        class: "floor-only",
        floorRule: "shell_or_interpreter",
        reason: `Launching shell or interpreter executable "${normalizeExecutableBaseName(executable)}" is refused.`,
      };
    }
    return {
      kind: "ask",
      class: "floor-only",
      floorRule: "launch_executable",
      reason: "Launching an executable directly always requires approval.",
    };
  }

  // Rule 6 also covers App(mode=launch), which resolves `name` through the Start Menu.
  // Windows-MCP matches that name fuzzily, so D3 resolves the real target before calling here.
  const isLaunch = input.tool === "App" && (mode ?? "launch") === "launch";
  const launchAppName = isLaunch ? stringArg(input.args, "name")?.trim() : undefined;
  const resolvedLaunchProcess = isLaunch ? input.target?.processName?.trim() : undefined;
  if (
    resolvedLaunchProcess !== undefined &&
    resolvedLaunchProcess.length > 0 &&
    isShellOrInterpreter(resolvedLaunchProcess)
  ) {
    return {
      kind: "refuse",
      class: riskClass,
      floorRule: "shell_or_interpreter",
      reason: `Launching shell or interpreter executable "${normalizeExecutableBaseName(resolvedLaunchProcess)}" is refused.`,
    };
  }
  if (
    launchAppName !== undefined &&
    (isShellOrInterpreter(launchAppName) || SHELL_APP_NAME_RE.test(launchAppName))
  ) {
    return {
      kind: "refuse",
      class: riskClass,
      floorRule: "shell_or_interpreter",
      reason: `Launching shell or interpreter "${launchAppName}" is refused.`,
    };
  }
  if (launchAppName !== undefined && SHELL_LIKE_APP_NAME_RE.test(launchAppName)) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "shell_like_app",
      reason: `"${launchAppName}" may be a shell or interpreter and requires approval.`,
    };
  }

  // Rule 5: Clipboard(mode=get) always asks.
  if (input.tool === "Clipboard" && mode === "get") {
    return {
      kind: "ask",
      class: "floor-only",
      floorRule: "clipboard_read",
      reason: "Reading the clipboard always requires approval.",
    };
  }

  // Snapshot and Screenshot write a file when given save_path, so they are no longer read-only.
  if (
    (input.tool === "Snapshot" || input.tool === "Screenshot") &&
    stringArg(input.args, "save_path") !== undefined
  ) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "save_to_file",
      reason: "Saving a capture to a file always requires approval.",
    };
  }

  // Rule 1: Password field always asks.
  if (input.target?.isPassword === true) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "password_field",
      reason: "Interacting with a password field always requires approval.",
    };
  }

  // Rule 2: Send, payment, or install wording in elementName or windowTitle always asks.
  if (
    hasSensitiveActionWording(input.target?.elementName) ||
    hasSensitiveActionWording(input.target?.windowTitle)
  ) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "sensitive_action_wording",
      reason: "Target indicates a send, payment, or install action and requires approval.",
    };
  }

  // Rules 3 & 4: Destructive and OS launcher / focus-escape shortcuts always ask.
  if (input.tool === "Shortcut") {
    const shortcut = normalizeShortcut(input.args.shortcut ?? input.args.keys);
    if (shortcut !== null && DESTRUCTIVE_SHORTCUTS.has(shortcut)) {
      return {
        kind: "ask",
        class: riskClass,
        floorRule: "destructive_shortcut",
        reason: `Destructive shortcut "${shortcut}" always requires approval.`,
      };
    }
    if (shortcut !== null && OS_LAUNCHER_SHORTCUTS.has(shortcut)) {
      return {
        kind: "ask",
        class: riskClass,
        floorRule: "os_launcher_shortcut",
        reason: `OS launcher or focus-escape shortcut "${shortcut}" always requires approval.`,
      };
    }
  }

  // Rule 8: regedit, mmc, or SystemSettings as target or launch name always asks.
  const launchName = input.tool === "App" ? stringArg(input.args, "name") : undefined;
  if (isSystemAdminApp(input.target?.processName) || isSystemAdminApp(launchName)) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "system_admin_app",
      reason: "Targeting regedit, mmc, or SystemSettings always requires approval.",
    };
  }

  // Acting on T3 Code's own window could approve the agent's own cards or change its settings.
  if (riskClass !== "observe" && isHostApp(input, launchName)) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "host_app",
      reason: "Acting on T3 Code's own window always requires approval.",
    };
  }

  // Rule 7: Target process on the user's sensitive-app list always asks.
  const sensitiveSet = new Set(input.sensitiveApps.map(normalizeProcessName));
  const targetProcess =
    input.target?.processName !== undefined && input.target.processName.trim().length > 0
      ? normalizeProcessName(input.target.processName)
      : undefined;
  if (
    (targetProcess !== undefined && sensitiveSet.has(targetProcess)) ||
    (launchName !== undefined && sensitiveSet.has(normalizeProcessName(launchName)))
  ) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "sensitive_app",
      reason: "Target application is on the sensitive-app list and requires approval.",
    };
  }

  // Screenshot consent gate (Screenshot or Snapshot with use_vision=true).
  if (
    (input.tool === "Screenshot" ||
      (input.tool === "Snapshot" && isFlagOn(input.args.use_vision))) &&
    !input.screenshotConsent
  ) {
    return {
      kind: "ask",
      class: "observe",
      floorRule: "screenshot_consent",
      reason: "Screen capture requires screenshot consent for this thread.",
    };
  }

  if (riskClass === "unknown") {
    return {
      kind: "ask",
      class: "unknown",
      reason: `Tool "${input.tool}" is not classified and requires approval.`,
    };
  }

  if (riskClass === "observe") {
    return {
      kind: "allow",
      class: "observe",
      reason: `Observe call "${input.tool}" is allowed at level "${input.level}".`,
    };
  }

  if (input.level === "read") {
    return {
      kind: "ask",
      class: riskClass,
      reason: `Desktop level is "read"; ${riskClass} call "${input.tool}" requires approval.`,
    };
  }

  // Rule 9: Uncertain cases ask — an act or launch call at write or above with no target.processName.
  if (targetProcess === undefined) {
    return {
      kind: "ask",
      class: riskClass,
      floorRule: "unknown_target",
      reason: "Target process is unknown; cannot verify allowlist or app rules without approval.",
    };
  }

  if (input.level === "full") {
    return {
      kind: "allow",
      class: riskClass,
      reason: `Desktop level is "full"; "${input.tool}" on "${targetProcess}" is allowed.`,
    };
  }

  const allowlisted = new Set(input.allowlist.map(normalizeProcessName)).has(targetProcess);

  if (input.level === "write") {
    if (riskClass === "act" && allowlisted) {
      return {
        kind: "allow",
        class: "act",
        reason: `Act call "${input.tool}" on allowlisted app "${targetProcess}" is allowed at level "write".`,
      };
    }
    return {
      kind: "ask",
      class: riskClass,
      reason:
        riskClass === "launch"
          ? `Launch call "${input.tool}" requires approval at level "write".`
          : `Target "${targetProcess}" is not allowlisted for level "write".`,
    };
  }

  // level === "execute"
  if ((riskClass === "act" || riskClass === "launch") && allowlisted) {
    return {
      kind: "allow",
      class: riskClass,
      reason: `${riskClass} call "${input.tool}" on allowlisted app "${targetProcess}" is allowed at level "execute".`,
    };
  }

  return {
    kind: "ask",
    class: riskClass,
    reason: `Target "${targetProcess}" is not allowlisted for level "execute".`,
  };
}
