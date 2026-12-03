import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

// AppImage mounts change each run; the launcher must mount the image itself.
const { logInfo, logWarning } = makeComponentLogger("desktop-cli-shim");

export const MARKER = "Written by T3CodeJP: runs the desktop app's bundled t3 CLI.";

const SERVER_ENTRY = "apps/server/dist/bin.mjs";

const shellWord = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string) => value.replaceAll("%", "%%");
const cmdWord = (value: string) => `"${cmdText(value)}"`;

const MOVED = "T3CodeJP has moved or been removed. Open the app once to update this command.";

export type CliShimTarget =
  | { readonly kind: "appimage"; readonly appImage: string; readonly executableName: string }
  | { readonly kind: "direct"; readonly executable: string; readonly entry: string }
  | { readonly kind: "windows"; readonly executable: string; readonly entry: string };

/** Embed this install's home and executable path so `sudo`, which clears the environment, uses the same install. */
export const renderCliShim = (input: {
  readonly target: CliShimTarget;
  readonly shimPath: string;
  readonly t3Home: string;
}) => {
  const { target } = input;
  if (target.kind === "windows") {
    const utf8 = [target.executable, target.entry, input.shimPath, input.t3Home].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    const restore = utf8 ? ["chcp %t3_codepage% >nul"] : [];
    return [
      "@echo off",
      `rem ${MARKER}`,
      // Delayed expansion would rewrite `!name!` in paths and arguments.
      "setlocal EnableExtensions DisableDelayedExpansion",
      // Ctrl-C skips codepage restoration, so switch to UTF-8 only for non-ASCII install paths.
      ...(utf8
        ? [
            `for /f "tokens=2 delims=:." %%c in ('chcp') do set "t3_codepage=%%c"`,
            "chcp 65001 >nul",
          ]
        : []),
      `set "T3CODE_CLI_PATH=${cmdText(input.shimPath)}"`,
      `if not defined T3CODE_HOME set "T3CODE_HOME=${cmdText(input.t3Home)}"`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      // Electron's Windows executable starts without stdin; this tells the CLI to reopen the console.
      'set "T3CODE_DESKTOP_CLI_LAUNCHER=1"',
      // A goto, not a parenthesized block: "Program Files (x86)" would close the block early.
      `if exist ${cmdWord(target.executable)} goto run`,
      ...restore,
      `echo ${MOVED} 1>&2`,
      "exit /b 127",
      ":run",
      `${cmdWord(target.executable)} ${cmdWord(target.entry)} %*`,
      'set "t3_exit=%ERRORLEVEL%"',
      ...restore,
      "exit /b %t3_exit%",
      "",
    ].join("\r\n");
  }
  const header = [
    "#!/bin/sh",
    `# ${MARKER}`,
    `export T3CODE_CLI_PATH=${shellWord(input.shimPath)}`,
    `home=${shellWord(input.t3Home)}`,
    'export T3CODE_HOME="${T3CODE_HOME:-$home}"',
    "export ELECTRON_RUN_AS_NODE=1",
    `app=${shellWord(target.kind === "appimage" ? target.appImage : target.executable)}`,
    'if [ ! -x "$app" ]; then',
    `  echo "${MOVED}" >&2`,
    "  exit 127",
    "fi",
  ];
  if (target.kind === "direct") {
    return [...header, `exec "$app" ${shellWord(target.entry)} "$@"`, ""].join("\n");
  }
  const run = (root: string) =>
    `"${root}/${target.executableName}" "${root}/resources/app.asar/${SERVER_ENTRY}" "$@"`;
  const launchDecision = '"$work/launch-decision"';
  const claimLaunchDecision = `mkdir ${launchDecision} 2>/dev/null`;
  const childScript =
    "trap 'exit 130' INT TERM HUP; " +
    'work=$2; exec 7<"$work/start"; exec 8>&-; printf "%s\\n" "$$" >"$work/cli" || exit 1; kill -USR1 "$1"; shift 2; IFS= read -r launch <&7 || exit 130; exec 7<&-; [ "$launch" = run ] || exit 130; ' +
    `if ! ${claimLaunchDecision}; then [ ! -d ${launchDecision} ] || exit 130; ` +
    'echo "Could not commit the AppImage CLI launch." >&2; exit 1; fi; exec "$@"';
  return [
    ...header,
    "if ! env --default-signal=INT true 2>/dev/null; then",
    '  echo "The AppImage t3 command requires GNU env with --default-signal=INT support." >&2',
    "  exit 127",
    "fi",
    // Extract-and-run would make the runtime start the app instead of mounting it.
    "unset APPIMAGE_EXTRACT_AND_RUN",
    // Its own session keeps a group signal (Ctrl-C, SSH hangup) from unmounting it under the
    // running server, and ignoring TERM survives a stop sent to every process (systemd's default).
    // Without setsid the extract fallback runs.
    "work=$(mktemp -d) || exit 1",
    "trap '' TERM",
    'setsid "$app" --appimage-mount >"$work/mount" 2>/dev/null &',
    "mounter=$!",
    // It unmounts itself on TERM, which it now ignores, so the trap unmounts it. Lazily, like the
    // runtime: the server's own children may still be exiting.
    `trap '[ -z "$mount" ] || fusermount3 -uz "$mount" 2>/dev/null || fusermount -uz "$mount" 2>/dev/null; kill -HUP "$mounter" 2>/dev/null; rm -rf "$work"' EXIT`,
    "trap 'exit 130' INT TERM HUP",
    "mount=",
    'while kill -0 "$mounter" 2>/dev/null; do',
    '  mount=$(head -n 1 "$work/mount")',
    '  [ -d "$mount" ] && break',
    "  mount=",
    "  sleep 0.05",
    "done",
    // Without FUSE the runtime cannot mount (it prints why and exits); extracting the image still works.
    'if [ -z "$mount" ]; then',
    '  (cd "$work" && "$app" --appimage-extract >/dev/null) || { echo "Could not open $app." >&2; exit 1; }',
    '  mount="$work/squashfs-root"',
    "fi",
    // The runtime sets this when it launches the app; the CLI skips its path-keyed compile cache on it.
    'export APPIMAGE="$app"',
    // The shell outlives the CLI for unmounting and forwards cancellation even before the child execs.
    'mkfifo "$work/start" || exit 1',
    // Keep both ends open so a group signal cannot strand a write after killing the waiting child.
    'exec 8<>"$work/start"',
    "worker=",
    "cli=",
    "pending=",
    "launch=",
    "ready=",
    'release() { if [ -n "$worker" ] && [ -n "$ready" ] && [ -z "$launch" ]; then IFS= read -r cli <"$work/cli" || { exec 8>&-; return; }; printf \'%s\\n\' "${launch:=${pending:-run}}" >&8; exec 8>&-; fi; }',
    "trap 'ready=1; release' USR1",
    // After the token, the first mkdir decides between cancellation and launch before forwarding can race exec.
    "on_signal() {",
    "  pending=$1",
    `  if [ "$launch" = run ] && [ ! -d ${launchDecision} ]; then ${claimLaunchDecision} || :; fi`,
    '  [ -z "$cli" ] || kill -"$1" "$cli" 2>/dev/null',
    "}",
    "trap 'on_signal TERM' TERM",
    "trap 'on_signal HUP' HUP",
    "trap 'on_signal INT' INT",
    // A background child would read /dev/null, so pass stdin on fd 9.
    // With stdin closed, `exec 9<&0` would end the shell; `command` makes it a normal error.
    "{ command exec 9<&0; } 2>/dev/null || exec 9</dev/null",
    '[ -z "$pending" ] || exit 130',
    // Only this supervisor ignores control signals; its single wait records the CLI's actual status.
    "supervise() {",
    "  trap '' INT TERM HUP",
    "  parent=$1; work=$2; shift 2",
    `  env --default-signal=INT,TERM,HUP sh -c ${shellWord(childScript)} _ "$parent" "$work" "$@" <&9 9<&- &`,
    "  child=$!",
    "  exec 8>&- 9<&-",
    "  result=0",
    '  wait "$child" || result=$?',
    '  printf \'%s\\n\' "$result" >"$work/status"',
    "}",
    `supervise "$$" "$work" ${run("$mount")} <&9 &`,
    "worker=$!",
    "exec 9<&-",
    "release",
    // The supervisor exits zero after writing status; a signal-interrupted wait must still finish.
    "while :; do",
    "  worker_status=0",
    '  wait "$worker" || worker_status=$?',
    '  [ "$worker_status" -gt 128 ] || break',
    "done",
    'if ! IFS= read -r status <"$work/status"; then',
    '  [ -z "$pending" ] || [ "$launch" = run ] || exit 130',
    '  echo "Could not collect the AppImage CLI exit status." >&2',
    "  exit 1",
    "fi",
    'case "$status" in',
    "  0|[1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-5]) ;;",
    '  *) echo "Invalid AppImage CLI exit status." >&2; exit 1 ;;',
    "esac",
    '[ -z "$pending" ] || [ "$launch" = run ] || status=130',
    'exit "$status"',
    "",
  ].join("\n");
};

export const launcherPath = (environment: DesktopEnvironment.DesktopEnvironment["Service"]) =>
  environment.path.join(
    environment.baseDir,
    "bin",
    environment.platform === "win32" ? "t3.cmd" : "t3",
  );

export const install = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged) return Option.none<string>();
  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const windows = environment.platform === "win32";
  const shimPath = launcherPath(environment);
  const entry = path.join(environment.serverRoot, SERVER_ENTRY);
  const target: CliShimTarget = windows
    ? { kind: "windows", executable: process.execPath, entry }
    : Option.match(environment.appImagePath, {
        onSome: (appImage) => ({
          kind: "appimage" as const,
          appImage,
          executableName: path.basename(process.execPath),
        }),
        onNone: () => ({ kind: "direct" as const, executable: process.execPath, entry }),
      });
  const content = renderCliShim({ target, shimPath, t3Home: environment.baseDir });

  return yield* Effect.gen(function* () {
    const existing = yield* fs.readFileString(shimPath).pipe(Effect.option);
    if (Option.isSome(existing) && !existing.value.includes(MARKER)) {
      yield* logWarning("leaving a t3 launcher the app did not write", { shimPath });
      return Option.none<string>();
    }
    if (Option.getOrUndefined(existing) !== content) {
      yield* fs.makeDirectory(path.dirname(shimPath), { recursive: true });
      // Unique per call: backend startup and the first-launch command install can race here.
      const staging = `${shimPath}.${process.pid}.${yield* Random.nextIntBetween(0, 0xffffff)}.tmp`;
      yield* fs.writeFileString(staging, content, { mode: 0o755 });
      yield* fs.rename(staging, shimPath);
      yield* logInfo("installed t3 launcher", { shimPath });
    }
    return Option.some(shimPath);
  }).pipe(
    Effect.catchCause((cause) =>
      logWarning("could not install t3 launcher", { shimPath, cause: Cause.pretty(cause) }).pipe(
        Effect.as(Option.none<string>()),
      ),
    ),
    Effect.withSpan("desktop.cliShim.install"),
  );
});
