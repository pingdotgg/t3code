import { GIT_BASH_LAUNCHER_NOTE } from "@t3tools/shared/shell";

import { MARKER } from "../app/DesktopCliShim.ts";
import { WSL_RUNTIME_CURRENT_LINK } from "./DesktopWslEnvironment.ts";

export type WslCliCommandAction = "state" | "install" | "uninstall";

export interface WslCliCommandReport {
  readonly distro: string | null;
  readonly installedPath: string | null;
  readonly onPath: boolean;
  readonly shadowedBy: string | null;
  readonly error: string | null;
}

const PATH_MARKER = "__T3CODE_LOGIN_PATH__";

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// The runtime folder changes with every app version, so the command follows the link the backend
// moves at each start. It reads the same home the backend does: the login shell's T3CODE_HOME, else ~/.t3.
const LAUNCHER = [
  "#!/bin/sh",
  `# ${MARKER}`,
  // Lets the CLI name this launcher, not the versioned runtime, in the commands it suggests.
  'export T3CODE_CLI_PATH="$0"',
  // Exec the resolved folder: pruning keeps a runtime only while a process names its real path.
  `runtime_dir=$(cd -P "\${T3CODE_HOME:-$HOME/.t3}/wsl-runtime/${WSL_RUNTIME_CURRENT_LINK}" 2>/dev/null && pwd -P)`,
  'runtime="$runtime_dir/t3"',
  'if [ -z "$runtime_dir" ] || [ ! -x "$runtime" ]; then',
  '  echo "T3 Code has not started its server in WSL yet. Open the app once to set up this command." >&2',
  "  exit 127",
  "fi",
  'exec "$runtime" "$@"',
  "",
].join("\n");

/** Runs inside the distro with `sh -s`; prints `field:value` lines for parseWslCliCommandReport. */
export const buildWslCliCommandScript = (action: WslCliCommandAction) =>
  [
    "set -u",
    `marker=${shellQuote(MARKER)}`,
    'local_bin="$HOME/.local/bin"',
    'home_bin="$HOME/bin"',
    // wsl.exe --exec skips the profile, and a new terminal runs it, so ask the login shell for PATH.
    // Its output goes to a file: a profile that leaves a child running would hold a pipe open.
    // PATH is the line after a marker, so a profile that prints a banner cannot take its place.
    "login_path() {",
    '  shell=$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f7)',
    '  [ -x "${shell:-}" ] || shell=/bin/sh',
    "  out=$(mktemp) || return 0",
    "  if command -v timeout >/dev/null 2>&1; then",
    `    timeout -k 1 10 "$shell" -lc 'echo ${PATH_MARKER}; printenv PATH' </dev/null >"$out" 2>/dev/null`,
    "  else",
    `    "$shell" -lc 'echo ${PATH_MARKER}; printenv PATH' </dev/null >"$out" 2>/dev/null`,
    "  fi",
    `  awk 'found { print; exit } $0 == "${PATH_MARKER}" { found = 1 }' "$out"`,
    '  rm -f "$out"',
    "}",
    "is_ours() {",
    '  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(wc -c <"$1")" -le 16384 ] && grep -qF -- "$marker" "$1"',
    "}",
    "installed_at() {",
    '  for candidate in "$local_bin/t3" "$home_bin/t3"; do',
    '    if is_ours "$candidate"; then printf \'%s\\n\' "$candidate"; return 0; fi',
    "  done",
    "}",
    "on_path() {",
    '  case ":$2:" in *":$1:"*|*":$1/:"*) return 0 ;; esac',
    "  return 1",
    "}",
    // The Windows app's t3 for Git Bash is on the imported Windows PATH and runs the t3 after it.
    "is_git_bash() {",
    `  head -c 256 "$1" 2>/dev/null | grep -qF -- ${shellQuote(GIT_BASH_LAUNCHER_NOTE)}`,
    "}",
    "first_t3() {",
    "  saved_ifs=$IFS",
    "  IFS=:",
    "  set -f",
    "  for entry in $1; do",
    '    if [ -n "$entry" ] && [ -f "$entry/t3" ] && [ -x "$entry/t3" ] && ! is_git_bash "$entry/t3"; then',
    "      IFS=$saved_ifs; set +f; printf '%s\\n' \"${entry%/}/t3\"; return 0",
    "    fi",
    "  done",
    "  IFS=$saved_ifs",
    "  set +f",
    "}",
    "report() {",
    "  path=$(login_path)",
    "  installed=$(installed_at)",
    '  first=$(first_t3 "$path")',
    "  printf 'distro:%s\\n' \"${WSL_DISTRO_NAME:-}\"",
    '  [ -z "$installed" ] || printf \'installed:%s\\n\' "$installed"',
    '  if [ -n "$first" ] && [ "$first" -ef "$installed" ]; then',
    "    printf 'onPath:1\\n'",
    '  elif [ -n "$first" ] && ! is_ours "$first"; then',
    "    printf 'shadowedBy:%s\\n' \"$first\"",
    "  fi",
    "}",
    "fail() {",
    "  report",
    "  printf 'error:%s\\n' \"$1\"",
    "  exit 3",
    "}",
    ...(action === "install"
      ? [
          "path=$(login_path)",
          "target=$(installed_at)",
          'first=$(first_t3 "$path")',
          'if [ -n "$first" ] && [ ! "$first" -ef "$target" ] && ! is_ours "$first"; then',
          '  fail "Another t3 at $first runs first in a new terminal. Remove it, then install again."',
          "fi",
          // Prefer a folder a new terminal already searches; never replace a t3 the app did not write.
          'if [ -z "$target" ]; then',
          '  for dir in "$local_bin" "$home_bin"; do',
          '    if on_path "$dir" "$path" && [ ! -e "$dir/t3" ] && [ ! -L "$dir/t3" ]; then target="$dir/t3"; break; fi',
          "  done",
          "fi",
          'if [ -z "$target" ]; then',
          '  for dir in "$local_bin" "$home_bin"; do',
          '    if [ ! -e "$dir/t3" ] && [ ! -L "$dir/t3" ]; then target="$dir/t3"; break; fi',
          "  done",
          "fi",
          '[ -n "$target" ] || fail "Another t3 command is already in ~/.local/bin and ~/bin."',
          'staging="$target.$$.tmp"',
          'if ! { mkdir -p "${target%/*}" &&',
          `  printf '%s' ${shellQuote(LAUNCHER)} >"$staging" &&`,
          '  chmod 755 "$staging" && mv -f "$staging" "$target"; }; then',
          '  rm -f "$staging"',
          '  fail "Could not write $target."',
          "fi",
        ]
      : action === "uninstall"
        ? [
            'for candidate in "$local_bin/t3" "$home_bin/t3"; do',
            '  if is_ours "$candidate"; then rm -f "$candidate" || fail "Could not remove $candidate."; fi',
            "done",
          ]
        : []),
    "report",
    "",
  ].join("\n");

export const parseWslCliCommandReport = (stdout: string): WslCliCommandReport => {
  const fields = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const separator = line.indexOf(":");
    if (separator > 0)
      fields.set(line.slice(0, separator), line.slice(separator + 1).replace(/\r$/, ""));
  }
  const field = (name: string) => {
    const value = fields.get(name);
    return value === undefined || value.length === 0 ? null : value;
  };
  return {
    distro: field("distro"),
    installedPath: field("installed"),
    onPath: fields.get("onPath") === "1",
    shadowedBy: field("shadowedBy"),
    error: field("error"),
  };
};
