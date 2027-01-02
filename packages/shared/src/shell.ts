// oxlint-disable effecttsgo/node-builtin-import -- PATH probing uses accessSync, detached spawns and win32/posix path rules
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import type * as NodeStream from "node:stream";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import type { ShellEnvironmentPatch } from "@t3tools/contracts/resourceTelemetry";
import * as HostProcess from "./HostProcess.ts";
import * as Context from "effect/Context";
import { routineSpan } from "./observability.ts";
const SHELL_ENV_NAME_PATTERN = /^[A-Za-z0-9_]+$/;
const WINDOWS_PATH_DELIMITER = ";";
const POSIX_PATH_DELIMITER = ":";
const WINDOWS_SHELL_CANDIDATES = ["pwsh.exe", "powershell.exe"] as const;
const WINDOWS_SHELL_PROBE_TIMEOUT_MS = 5000;
// A shell stuck in the kernel survives the kill and holds stdout, so execFile's callback never fires.
const WINDOWS_SHELL_PROBE_DEADLINE = Duration.millis(WINDOWS_SHELL_PROBE_TIMEOUT_MS + 1000);

const LOGIN_SHELL_PROBE_TIMEOUT = Duration.seconds(5);
// execFileSync's default maxBuffer.
const POSIX_PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;

export class PosixProbeTimeoutError extends Schema.TaggedError<PosixProbeTimeoutError>()(
  "PosixProbeTimeoutError",
  { file: Schema.String },
) {
  override get message(): string {
    return `${this.file} timed out.`;
  }
}

class PosixProbeError extends Schema.TaggedError<PosixProbeError>()("PosixProbeError", {
  file: Schema.String,
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.exitCode === undefined
      ? `${this.file} could not be read.`
      : `${this.file} exited with code ${this.exitCode}.`;
  }
}

export type PosixProbe = (
  file: string,
  args: ReadonlyArray<string>,
  timeout: Duration.Duration,
) => Effect.Effect<string, PosixProbeTimeoutError | PosixProbeError>;

/**
 * A probe's timeout starts once this completes. Work that blocks the event loop beside the probe
 * would otherwise use up the timeout of a command that has already finished.
 */
export const PosixProbeTimeoutStart = Context.Reference<Effect.Effect<void>>(
  "@t3tools/shared/shell/PosixProbeTimeoutStart",
  { defaultValue: () => Effect.void },
);

/**
 * Reads a command's stdout without blocking the event loop. Like execFileSync, it waits for stdout
 * to close, which a background job started by a shell profile can delay until the timeout.
 */
export const runPosixProbe: PosixProbe = (file, args, timeout) => {
  const read = Effect.callback<string, PosixProbeError>((resume) => {
    const fail = (fields: { readonly exitCode?: number | null; readonly cause?: unknown }) =>
      resume(Effect.fail(new PosixProbeError({ file, ...fields })));
    let child: NodeChildProcess.ChildProcessByStdio<null, NodeStream.Readable, null>;
    try {
      // Interactive startup loads PATH entries; detaching prevents job control on an
      // inherited controlling TTY from stopping the probe.
      child = NodeChildProcess.spawn(file, args, {
        detached: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch (cause) {
      fail({ cause });
      return;
    }
    const stop = () => {
      // Only the shell: its process group also holds jobs the profile started to outlive it.
      child.kill("SIGKILL");
      // Releases stdout even when one of those jobs still holds the other end.
      child.stdout.destroy();
      child.unref();
    };
    const chunks: Array<Buffer> = [];
    let bytes = 0;
    let ended = false;
    let exitCode: number | null | undefined;
    const settle = () => {
      if (!ended || exitCode === undefined) return;
      if (exitCode === 0) resume(Effect.succeed(Buffer.concat(chunks).toString("utf8")));
      else fail({ exitCode });
    };
    child.once("error", (cause) => fail({ cause }));
    // A failed spawn may have no pipes; its error event follows.
    if (child.pid === undefined) return;
    child.once("exit", (code) => {
      exitCode = code;
      settle();
    });
    child.stdout.once("error", (cause) => {
      stop();
      fail({ cause });
    });
    child.stdout.once("end", () => {
      ended = true;
      settle();
    });
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > POSIX_PROBE_MAX_OUTPUT_BYTES) {
        stop();
        fail({ cause: new Error("The output is too long.") });
        return;
      }
      chunks.push(chunk);
    });
    return Effect.sync(stop);
  });
  const expire = PosixProbeTimeoutStart.pipe(
    Effect.flatten,
    Effect.andThen(Effect.sleep(timeout)),
    Effect.andThen(Effect.fail(new PosixProbeTimeoutError({ file }))),
  );
  return Effect.raceFirst(read, expire);
};

function canExecuteFile(filePath: string): boolean {
  try {
    NodeFS.accessSync(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export interface CommandAvailabilityOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly extendEnv?: boolean;
}

export type CommandAvailabilityChecker = (
  command: string,
  options?: CommandAvailabilityOptions,
) => Effect.Effect<boolean, never, FileSystem.FileSystem | Path.Path>;

const WINDOWS_SHELL_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;

// Escape dynamic arguments for both cmd.exe and the target's CommandLineToArgvW parsing.
function escapeWindowsShellArg(arg: string): string {
  let escaped = arg.replace(/(\\*)"/g, '$1$1\\"');
  // Double up trailing backslashes so the closing quote is not escaped away.
  escaped = escaped.replace(/(\\*)$/, "$1$1");
  escaped = `"${escaped}"`;
  return escaped.replace(WINDOWS_SHELL_META_CHARS, "^$1");
}

export interface ResolvedSpawnCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
}

export type SpawnExecutableResolver = (
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
) => string | undefined | Promise<string | undefined>;

function isExplicitCommandPath(command: string, platform: NodeJS.Platform): boolean {
  return command.includes("/") || (platform === "win32" && command.includes("\\"));
}

export async function isExecutableFileWithNode(filePath: string): Promise<boolean> {
  try {
    if (!(await NodeFS.promises.stat(filePath)).isFile()) return false;
    await NodeFS.promises.access(filePath, NodeFS.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSpawnExecutableWithNode(
  command: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const path = platform === "win32" ? NodePath.win32 : NodePath.posix;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const candidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );
  const isExecutable = async (candidate: string) => {
    if (platform !== "win32") return isExecutableFileWithNode(candidate);
    try {
      if (!(await NodeFS.promises.stat(candidate)).isFile()) return false;
      return windowsPathExtensions.includes(path.extname(candidate).toUpperCase());
    } catch {
      return false;
    }
  };

  if (isExplicitCommandPath(command, platform)) {
    const prefix = platform === "win32" ? explicitPathPrefix(command) : undefined;
    let listing: Promise<ResolverPathDirectoryListing | undefined> | undefined;
    for (const [index, candidate] of candidates.entries()) {
      if (await isExecutable(candidate)) return candidate;
      if (prefix === undefined || !endsSpellingGroup(candidates, index)) continue;
      listing ??= listResolverPathDirectory(path.dirname(command), path.isAbsolute);
      const listedByLower = (await listing)?.listedByLower;
      for (const listed of listedExplicitSpellings(prefix, candidates, index, listedByLower)) {
        if (await isExecutable(listed)) return listed;
      }
    }
    return undefined;
  }

  const pathValue = readEnvPath(env) ?? "";
  for (const pathEntry of pathValue.split(pathDelimiterForPlatform(platform))) {
    // A raw empty component of a nonempty POSIX PATH is the current directory.
    const emptyComponent = pathEntry === "" && pathValue !== "" && platform !== "win32";
    const normalizedPathEntry = emptyComponent ? "." : normalizePathEntry(pathEntry, platform);
    if (normalizedPathEntry.length === 0) continue;
    const listing =
      platform === "win32"
        ? await listResolverPathDirectory(normalizedPathEntry, path.isAbsolute)
        : undefined;
    for (const candidate of candidateProbeOrder(candidates, listing?.listedByLower)) {
      if (isAbsentFromListing(listing?.names, candidate)) continue;
      const candidatePath = path.join(normalizedPathEntry, candidate);
      // Anchored before the probe: callers may launch it from another cwd or through a wrapper,
      // and the cwd can change while the probe waits.
      let probePath = candidatePath;
      if (emptyComponent) {
        try {
          probePath = path.resolve(candidatePath);
        } catch {
          continue;
        }
      }
      if (await isExecutable(probePath)) {
        const cased = listedCandidateName(listing, candidate);
        return cased === candidate ? probePath : path.join(normalizedPathEntry, cased);
      }
    }
  }
  return undefined;
}

export const SpawnExecutableResolution = Context.Reference<SpawnExecutableResolver>(
  "@t3tools/shared/shell/SpawnExecutableResolution",
  {
    defaultValue: () => resolveSpawnExecutableWithNode,
  },
);

export interface WindowsEnvironmentProbeOptions {
  readonly loadProfile?: boolean;
}

function trimNonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function readUserLoginShell(): string | undefined {
  try {
    return trimNonEmpty(NodeOS.userInfo().shell);
  } catch {
    return undefined;
  }
}

export function listLoginShellCandidates(
  platform: NodeJS.Platform,
  shell: string | undefined,
  userShell = readUserLoginShell(),
): ReadonlyArray<string> {
  const fallbackShell =
    platform === "darwin" ? "/bin/zsh" : platform === "linux" ? "/bin/bash" : undefined;
  const seen = new Set<string>();
  const candidates: string[] = [];

  for (const candidate of [trimNonEmpty(shell), trimNonEmpty(userShell), fallbackShell]) {
    if (!candidate || seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    candidates.push(candidate);
  }

  return candidates;
}

export const readPathFromLaunchctl = (probe: PosixProbe) =>
  probe("/bin/launchctl", ["getenv", "PATH"], Duration.seconds(2)).pipe(
    Effect.map(trimNonEmpty),
    Effect.orElseSucceed(() => undefined),
  );

export function mergePathEntries(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = platform === "win32" ? ";" : ":";
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const pathValue of [preferredPath, inheritedPath]) {
    if (!pathValue) continue;
    for (const entry of pathValue.split(delimiter)) {
      const trimmedEntry = trimPathEntry(entry, platform);
      if (!trimmedEntry || seen.has(trimmedEntry)) {
        continue;
      }
      seen.add(trimmedEntry);
      merged.push(trimmedEntry);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function isDirectory(dirPath: string): boolean {
  try {
    return NodeFS.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

// Last resort when no PATH probe answers: a slow profile trips the login-shell
// timeout, and `launchctl getenv PATH` is unset on recent macOS, which leaves a
// Finder launch on the bare `/usr/bin:/bin:/usr/sbin:/sbin` PATH. Callers append
// these after the inherited PATH so a caller-chosen nvm/mise/fnm binary still wins.
export function listExistingPosixCliDirs(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): ReadonlyArray<string> {
  const home = trimNonEmpty(env.HOME);
  return [
    platform === "darwin" ? "/opt/homebrew/bin" : "/home/linuxbrew/.linuxbrew/bin",
    "/usr/local/bin",
    ...(home ? [`${home}/.local/bin`] : []),
  ].filter(isDirectory);
}

function envCaptureStart(name: string): string {
  return `__T3CODE_ENV_${name}_START__`;
}

function envCaptureEnd(name: string): string {
  return `__T3CODE_ENV_${name}_END__`;
}

const DEBUG_TRAP_SHELLS = new Set(["bash", "zsh", "sh", "ksh", "ksh93"]);
const POSIX_CAPTURE_SYNTAX = {
  assignment: "__T3CODE_PRINTENV=$(",
  orElse: " || ",
  // Bash can export a nameref even when its target is unset. Other shells may
  // reject -R. Escape test so a login profile's alias cannot skip set names.
  unlessUnset: (name: string) => `! \\test -R ${name} 2>/dev/null && \\test -z "\${${name}+x}" || `,
};
const PRINTENV_CAPTURE_SYNTAX = new Map(
  [...DEBUG_TRAP_SHELLS, "dash", "ash"].map((shell) => [shell, POSIX_CAPTURE_SYNTAX] as const),
).set("fish", {
  assignment: "set -l __T3CODE_PRINTENV (",
  orElse: "; or ",
  unlessUnset: (name: string) => `not set -q ${name}; or `,
});
// Network PATH entries must be probed inside the shell's deadline, away from the desktop thread.
const PRINTENV_LOOKUP_COMMAND = `/bin/sh -c 'command -v printenv || { [ -n "$1" ] && PATH="$1" command -v printenv; } || printf %s /usr/bin/printenv' t3`;

export function buildEnvironmentCaptureCommand(
  shell: string,
  names: ReadonlyArray<string>,
): string {
  const executableName = NodePath.basename(shell).toLowerCase();
  const isNushell = executableName.startsWith("nu");
  const syntax = PRINTENV_CAPTURE_SYNTAX.get(executableName);
  const supportsFallback = syntax !== undefined;
  const inheritedPath = resolvePathEnvironmentVariable(process.env)
    .split(POSIX_PATH_DELIMITER)
    .filter(Boolean)
    .map((entry) => NodePath.posix.resolve(entry))
    .join(POSIX_PATH_DELIMITER);
  const escapedPath =
    executableName === "fish"
      ? inheritedPath.replaceAll("\\", "\\\\").replaceAll("'", "\\'")
      : inheritedPath.replaceAll("'", "'\\''");
  const lookupPrintenv = `${PRINTENV_LOOKUP_COMMAND} '${escapedPath}'`;
  const { assignment, orElse, unlessUnset } = syntax ?? POSIX_CAPTURE_SYNTAX;
  const resolvePrintenv = `${assignment}${lookupPrintenv}); `;

  const capture = names
    .map((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      if (isNushell) {
        // Without a configured conversion, Nu expands home paths only in a list PATH.
        const defaultValue =
          name === "PATH"
            ? "if ($env.PATH? | describe | str starts-with 'list') { " +
              "$env.PATH | each {|p| if ($p | str starts-with '~') { " +
              "$p | path expand --no-symlink } else { $p } } | str join (char esep) " +
              "} else { $env.PATH? | default '' }"
            : `$env.${name}? | default ''`;
        const value =
          `if $env.${name}? == null { '' } else if ` +
          `$env.ENV_CONVERSIONS?.${name}?.to_string? != null { ` +
          `$env.${name} | do $env.ENV_CONVERSIONS.${name}.to_string $env.${name} ` +
          `} else { ${defaultValue} }`;
        return [
          `print '${envCaptureStart(name)}'`,
          `print (${value})`,
          `print '${envCaptureEnd(name)}'`,
        ].join("; ");
      }

      // A digit-led name is not a shell variable but can still be exported.
      const guard = /^[0-9]/.test(name) ? "" : unlessUnset(name);
      return [
        `printf '%s\\n' '${envCaptureStart(name)}'`,
        supportsFallback
          ? `${guard}printenv ${name}${orElse}"$__T3CODE_PRINTENV" ${name}${orElse}true`
          : `printenv ${name} || true`,
        `printf '%s\\n' '${envCaptureEnd(name)}'`,
      ].join("; ");
    })
    .join("; ");

  // A DEBUG trap that echoes each command (e.g. into the terminal title) would print the markers.
  // OpenBSD ksh (also its /bin/sh) exits on `trap - DEBUG`, so try it in a subshell first.
  const command = supportsFallback ? resolvePrintenv + capture : capture;
  return DEBUG_TRAP_SHELLS.has(executableName)
    ? `(trap - DEBUG) 2>/dev/null && trap - DEBUG; ${command}`
    : command;
}

// Process first so profile prepends win; User and Machine add dirs missing from the launch snapshot.
export function windowsEnvironmentValueCommand(name: string): string {
  if (name === "PATH") {
    return (
      "$value = (@(" +
      "[Environment]::GetEnvironmentVariable('PATH','Process')," +
      "[Environment]::GetEnvironmentVariable('PATH','Machine')," +
      "[Environment]::GetEnvironmentVariable('PATH','User')" +
      ") | Where-Object { $_ }) -join ';'"
    );
  }
  // A variable saved after this process started is only in the User or Machine registry scope.
  return (
    "$value = @(" +
    `[Environment]::GetEnvironmentVariable('${name}','Process'),` +
    `[Environment]::GetEnvironmentVariable('${name}','User'),` +
    `[Environment]::GetEnvironmentVariable('${name}','Machine')` +
    ") | Where-Object { $_ } | Select-Object -First 1"
  );
}

function buildWindowsEnvironmentCaptureCommand(names: ReadonlyArray<string>): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    // Redirected PowerShell output uses the console code page, which mangles non-ASCII paths.
    "try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}",
    ...names.flatMap((name) => {
      if (!SHELL_ENV_NAME_PATTERN.test(name)) {
        throw new Error(`Unsupported environment variable name: ${name}`);
      }

      return [
        `Write-Output '${envCaptureStart(name)}'`,
        windowsEnvironmentValueCommand(name),
        "if ($null -ne $value -and $value.Length -gt 0) { Write-Output $value }",
        `Write-Output '${envCaptureEnd(name)}'`,
      ];
    }),
  ].join("; ");
}

function extractEnvironmentValue(output: string, name: string): string | undefined {
  const startMarker = envCaptureStart(name);
  const endMarker = envCaptureEnd(name);
  const startIndex = output.indexOf(startMarker);
  if (startIndex === -1) return undefined;

  const valueStartIndex = startIndex + startMarker.length;
  // The end marker is only a framing line; the same text may appear inside the value.
  const endLine = new RegExp(`\\r?\\n${endMarker}(?=\\r?\\n|$)`, "g");
  endLine.lastIndex = valueStartIndex;
  const endMatch = endLine.exec(output);
  if (endMatch === null) return undefined;

  const value = output.slice(valueStartIndex, endMatch.index).replace(/^\r?\n/, "");

  return value.length > 0 ? value : undefined;
}

/** Reads the values `buildEnvironmentCaptureCommand` printed; unset or empty names are omitted. */
export function extractEnvironmentValues(
  output: string,
  names: ReadonlyArray<string>,
): Partial<Record<string, string>> {
  const environment: Partial<Record<string, string>> = {};
  for (const name of names) {
    const value = extractEnvironmentValue(output, name);
    if (value !== undefined) {
      environment[name] = value;
    }
  }
  return environment;
}

export const readEnvironmentFromLoginShell = Effect.fn("shell.readEnvironmentFromLoginShell")(
  function* (
    shell: string,
    names: ReadonlyArray<string>,
    probe: PosixProbe,
    timeout = LOGIN_SHELL_PROBE_TIMEOUT,
  ) {
    const output = yield* probe(
      shell,
      ["-ilc", buildEnvironmentCaptureCommand(shell, names)],
      timeout,
    );
    return extractEnvironmentValues(output, names);
  },
);

export type WindowsShellEnvironmentReader = (
  names: ReadonlyArray<string>,
  options?: WindowsEnvironmentProbeOptions,
) => Effect.Effect<Partial<Record<string, string>>>;

export const WindowsShellEnvironment = Context.Reference<WindowsShellEnvironmentReader>(
  "@t3tools/shared/shell/WindowsShellEnvironment",
  {
    defaultValue: () => readEnvironmentFromWindowsShell,
  },
);

export const CommandAvailability = Context.Reference<CommandAvailabilityChecker>(
  "@t3tools/shared/shell/CommandAvailability",
  {
    defaultValue: () => isCommandAvailable,
  },
);

const execWindowsEnvironmentProbe = (
  file: string,
  args: ReadonlyArray<string>,
  options: { encoding: "utf8"; timeout: number },
) =>
  Effect.callback<Option.Option<string>>((resume) => {
    let child: NodeChildProcess.ChildProcess;
    try {
      child = NodeChildProcess.execFile(
        file,
        args,
        { ...options, windowsHide: true },
        (error, stdout) => {
          resume(Effect.succeed(error ? Option.none() : Option.some(stdout)));
        },
      );
    } catch {
      resume(Effect.succeedNone);
      return;
    }
    return Effect.sync(() => {
      child.kill();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    });
  });

// HKEY_LOCAL_MACHINE then HKEY_CURRENT_USER, as in windowsEnvironmentValueCommand.
const WINDOWS_PATH_REGISTRY_KEYS = [
  [-0x7ffffffe, "SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"],
  [-0x7fffffff, "Environment"],
] as const;
const ERROR_FILE_NOT_FOUND = 2;
const REG_EXPAND_SZ = 2;
const RRF_NOEXPAND = 0x10000000;
const RRF_RT_PATH_STRING = 0x6; // REG_SZ | REG_EXPAND_SZ

type RegistryPathValue = { readonly value: string; readonly expand: boolean };
export type WindowsPathReader = () => Promise<ReadonlyArray<RegistryPathValue>>;
export const WindowsPathRegistry = Context.Reference<WindowsPathReader | undefined>(
  "@t3tools/shared/shell/WindowsPathRegistry",
  { defaultValue: () => undefined },
);

export function makeWindowsPathReader(
  loadKoffi: () => Promise<typeof import("koffi")>,
): WindowsPathReader {
  const read = async () => {
    const koffi = await loadKoffi();
    const getValue = koffi
      .load("advapi32.dll")
      .func("__stdcall", "RegGetValueW", "int32", [
        "intptr_t",
        "str16",
        "str16",
        "uint32",
        "void *",
        "void *",
        "void *",
      ]);
    const result: Array<RegistryPathValue> = [];
    for (const [root, key] of WINDOWS_PATH_REGISTRY_KEYS) {
      const type = Buffer.alloc(4);
      const data = Buffer.alloc(128 * 1024);
      const bytes = Buffer.alloc(4);
      bytes.writeUInt32LE(data.length);
      const code = await new Promise<number>((resolve, reject) => {
        getValue.async(
          root,
          key,
          "Path",
          RRF_NOEXPAND | RRF_RT_PATH_STRING,
          type,
          data,
          bytes,
          (error: Error | null, status: number) => (error ? reject(error) : resolve(status)),
        );
      });
      if (code === ERROR_FILE_NOT_FOUND) continue;
      if (code !== 0) throw new Error("Cannot read the Windows PATH");
      const value = data.subarray(0, bytes.readUInt32LE()).toString("utf16le");
      if (!value.endsWith("\0") || value.indexOf("\0") !== value.length - 1) {
        throw new Error("Unexpected Windows PATH encoding");
      }
      result.push({ value: value.slice(0, -1), expand: type.readUInt32LE() === REG_EXPAND_SZ });
    }
    return result;
  };
  // The timeout can stop waiting, but it cannot cancel a native call. Bound outstanding reads.
  let pending: ReturnType<typeof read> | undefined;
  return () =>
    (pending ??= read().finally(() => {
      pending = undefined;
    }));
}

export const readWindowsRegistryPath = Effect.fn("shell.readWindowsRegistryPath")(function* (
  env: NodeJS.ProcessEnv,
) {
  const read = yield* WindowsPathRegistry;
  if (read === undefined) return undefined;
  const values = yield* Effect.tryPromise({
    try: read,
    catch: () => "RegistryReadFailed" as const,
  }).pipe(
    Effect.timeoutOption(Duration.seconds(1)),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(values)) return undefined;
  // Desktop may already have applied a cached shell environment. Expand with the same fresh
  // launch snapshot the no-profile subprocess receives, including case-insensitive lookup.
  const inherited = new Map(
    Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]),
  );
  const paths = values.value.map(({ value, expand }) => {
    if (!expand) return value;
    // Windows consumes the closing % only for known names. In "100%;%SystemRoot%"
    // the second % still starts a variable.
    const parts = value.split("%");
    let result = parts[0]!;
    for (let i = 1; i < parts.length; i++) {
      const name = parts[i]!;
      const replacement = i + 1 < parts.length ? inherited.get(name.toUpperCase()) : undefined;
      if (replacement === undefined) {
        result += `%${name}`;
      } else {
        i++;
        result += replacement + parts[i]!;
      }
    }
    return result;
  });
  return [readEnvPath(env), ...paths].filter(Boolean).join(WINDOWS_PATH_DELIMITER) || undefined;
});

export const readEnvironmentFromWindowsShell = Effect.fn("shell.readEnvironmentFromWindowsShell")(
  function* (
    names: ReadonlyArray<string>,
    options: WindowsEnvironmentProbeOptions = {},
    execFile: typeof execWindowsEnvironmentProbe = execWindowsEnvironmentProbe,
  ) {
    if (names.length === 0) return {};
    if (!options.loadProfile && names.length === 1 && names[0] === "PATH") {
      const PATH = yield* readWindowsRegistryPath(yield* HostProcess.Environment);
      if (PATH !== undefined) return { PATH };
    }

    const command = buildWindowsEnvironmentCaptureCommand(names);
    const args = [
      "-NoLogo",
      ...(options.loadProfile ? ([] as const) : (["-NoProfile"] as const)),
      "-NonInteractive",
      "-Command",
      command,
    ];
    for (const shell of WINDOWS_SHELL_CANDIDATES) {
      const output = yield* execFile(shell, args, {
        encoding: "utf8",
        timeout: WINDOWS_SHELL_PROBE_TIMEOUT_MS,
      }).pipe(Effect.timeoutOption(WINDOWS_SHELL_PROBE_DEADLINE), Effect.map(Option.flatten));
      if (Option.isNone(output)) continue;

      const environment: Partial<Record<string, string>> = {};
      for (const name of names) {
        const value = extractEnvironmentValue(output.value, name);
        if (value !== undefined) environment[name] = value;
      }
      return environment;
    }

    return {};
  },
);

function trimPathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.trim() : entry;
}

// POSIX PATH entries are literal: whitespace and quotes are part of the directory name.
function normalizePathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.trim().replace(/^"+|"+$/g, "") : entry;
}

function pathDelimiterForPlatform(platform: NodeJS.Platform): string {
  return platform === "win32" ? WINDOWS_PATH_DELIMITER : POSIX_PATH_DELIMITER;
}

function normalizePathEntryForComparison(entry: string, platform: NodeJS.Platform): string {
  const normalized = normalizePathEntry(entry, platform);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function sanitizePathEntry(entry: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? entry.replaceAll('"', "") : entry;
}

export function mergePathValues(
  preferredPath: string | undefined,
  inheritedPath: string | undefined,
  platform: NodeJS.Platform,
): string | undefined {
  const delimiter = pathDelimiterForPlatform(platform);
  const merged: string[] = [];
  const seen = new Set<string>();

  for (const rawValue of [preferredPath, inheritedPath]) {
    if (!rawValue) continue;

    for (const entry of rawValue.split(delimiter)) {
      const sanitized = sanitizePathEntry(trimPathEntry(entry, platform), platform);
      if (sanitized.length === 0) continue;

      const normalized = normalizePathEntryForComparison(sanitized, platform);
      if (normalized.length === 0 || seen.has(normalized)) continue;

      seen.add(normalized);
      merged.push(sanitized);
    }
  }

  return merged.length > 0 ? merged.join(delimiter) : undefined;
}

function readEnvPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.PATH ?? env.Path ?? env.path;
}

function resolvePathEnvironmentVariable(env: NodeJS.ProcessEnv): string {
  return readEnvPath(env) ?? "";
}

function resolveWindowsPathExtensions(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const rawValue =
    env.PATHEXT ??
    Object.entries(env).find(
      ([key, value]) => key.toUpperCase() === "PATHEXT" && value !== undefined,
    )?.[1];
  const fallback = [".COM", ".EXE", ".BAT", ".CMD"];
  if (!rawValue) return fallback;

  const parsed: string[] = [];
  for (const entry of rawValue.split(";")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    parsed.push(trimmed.startsWith(".") ? trimmed.toUpperCase() : `.${trimmed.toUpperCase()}`);
  }
  return parsed.length > 0 ? Array.from(new Set(parsed)) : fallback;
}

function resolveCommandCandidates(
  command: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  extname: (path: string) => string,
): ReadonlyArray<string> {
  if (platform !== "win32") return [command];
  const extension = extname(command);
  const normalizedExtension = extension.toUpperCase();

  if (extension.length > 0 && windowsPathExtensions.includes(normalizedExtension)) {
    const commandWithoutExtension = command.slice(0, -extension.length);
    return Array.from(
      new Set([
        command,
        `${commandWithoutExtension}${normalizedExtension}`,
        `${commandWithoutExtension}${normalizedExtension.toLowerCase()}`,
      ]),
    );
  }

  const candidates: string[] = [];
  for (const candidateExtension of windowsPathExtensions) {
    candidates.push(`${command}${candidateExtension}`);
    candidates.push(`${command}${candidateExtension.toLowerCase()}`);
  }
  return Array.from(new Set(candidates));
}

// Explicit paths bypass the cache for new installs; cached misses can otherwise hide binaries for 30 seconds.
const COMMAND_RESOLUTION_CACHE_TTL_NANOS = 30_000_000_000n;
const COMMAND_RESOLUTION_CACHE_MAX_ENTRIES = 512;
const COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR = String.fromCharCode(0);

interface CommandResolutionCacheEntry {
  readonly resolvedPath: string | null;
  readonly expiresAtNanos: bigint;
}

export const CommandResolutionCache = Context.Reference<Map<string, CommandResolutionCacheEntry>>(
  "@t3tools/shared/shell/CommandResolutionCache",
  {
    defaultValue: () => new Map(),
  },
);

interface DirectoryNameIndex {
  /** Lowercased entry names; undefined when the directory cannot be listed. */
  readonly names: ReadonlySet<string> | undefined;
  /** Entry names as the directory spells them; undefined with `names`. */
  readonly casedNames: ReadonlySet<string> | undefined;
  /** Lowercased entry names to exact spellings matching `LISTED_NAME_PATTERN`. */
  readonly listedByLower: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
}

interface PathDirectoryListing extends DirectoryNameIndex {
  readonly modified: number | null | undefined;
  readonly reusable: boolean;
}

const PATH_DIRECTORY_LISTINGS_MAX_ENTRIES = 1024;
// A directory changed within a coarse filesystem's timestamp step (FAT: 2 s) can change again
// without moving its mtime, so its listing serves the lookups waiting on it but is not kept.
const PATH_DIRECTORY_SETTLE_MS = 2_000;
const NO_DIRECTORY_NAMES: ReadonlySet<string> = new Set();
const NO_LISTED_BY_LOWER: ReadonlyMap<string, ReadonlyArray<string>> = new Map();

// A listing only speaks for names Windows matches by ASCII case folding. It omits 8.3 aliases
// (`~`), Windows trims a trailing dot or space, and other characters fold differently than in JS.
const LISTED_NAME_PATTERN = /^[\w.+ ()-]*[\w+()-]$/;

function buildDirectoryNameIndex(entries: ReadonlyArray<string>): {
  readonly names: ReadonlySet<string>;
  readonly casedNames: ReadonlySet<string>;
  readonly listedByLower: ReadonlyMap<string, ReadonlyArray<string>>;
} {
  const names = new Set<string>();
  const casedNames = new Set<string>();
  const listedByLower = new Map<string, string[]>();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    names.add(lower);
    casedNames.add(entry);
    if (LISTED_NAME_PATTERN.test(entry)) {
      const group = listedByLower.get(lower);
      if (group === undefined) {
        listedByLower.set(lower, [entry]);
      } else {
        group.push(entry);
      }
    }
  }
  return { names, casedNames, listedByLower };
}

function isAbsentFromListing(names: ReadonlySet<string> | undefined, candidate: string): boolean {
  return (
    names !== undefined &&
    LISTED_NAME_PATTERN.test(candidate) &&
    !names.has(candidate.toLowerCase())
  );
}

// A case-folded probe can succeed under a spelling the directory does not hold.
function listedCandidateName(listing: DirectoryNameIndex | undefined, candidate: string): string {
  if (
    !listing?.casedNames ||
    !listing.listedByLower ||
    listing.casedNames.has(candidate) ||
    !LISTED_NAME_PATTERN.test(candidate)
  ) {
    return candidate;
  }
  return listing.listedByLower.get(candidate.toLowerCase())?.[0] ?? candidate;
}

// A case-sensitive directory holds only its own spelling, such as `code.Cmd`. After the generated
// spellings of a name, also probe the listed ones.
function candidateProbeOrder(
  candidates: ReadonlyArray<string>,
  listedByLower: ReadonlyMap<string, ReadonlyArray<string>> | undefined,
): ReadonlyArray<string> {
  if (!listedByLower || listedByLower.size === 0) return candidates;
  let result: string[] | undefined;
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]!;
    const extra = listedSpellings(candidates, index, listedByLower);
    if (extra.length > 0) {
      result ??= candidates.slice(0, index);
      result.push(candidate, ...extra);
    } else if (result !== undefined) {
      result.push(candidate);
    }
  }
  return result ?? candidates;
}

// The listed spellings of a candidate the generated ones miss, once its last generated one is probed.
function listedSpellings(
  candidates: ReadonlyArray<string>,
  index: number,
  listedByLower: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> {
  const candidate = candidates[index]!;
  const folded = candidate.toLowerCase();
  if (candidates[index + 1]?.toLowerCase() === folded) return [];
  if (!LISTED_NAME_PATTERN.test(candidate)) return [];
  const entries = listedByLower.get(folded);
  if (entries === undefined) return [];
  return entries.filter((entry) => !candidates.includes(entry));
}

// An explicit Windows path's candidates share its directory, which may be case-sensitive. The
// directory is listed only once a candidate's generated spellings miss.
function explicitPathPrefix(command: string): string | undefined {
  const name = NodePath.win32.basename(command);
  return name.length > 0 && command.endsWith(name) ? command.slice(0, -name.length) : undefined;
}

function listedExplicitSpellings(
  prefix: string,
  candidates: ReadonlyArray<string>,
  index: number,
  listedByLower: ReadonlyMap<string, ReadonlyArray<string>> | undefined,
): ReadonlyArray<string> {
  if (!listedByLower || listedByLower.size === 0) return [];
  const names = candidates.map((candidate) => candidate.slice(prefix.length));
  return listedSpellings(names, index, listedByLower).map((name) => `${prefix}${name}`);
}

function endsSpellingGroup(candidates: ReadonlyArray<string>, index: number): boolean {
  return candidates[index + 1]?.toLowerCase() !== candidates[index]!.toLowerCase();
}

// The listing must start after the mtime's timestamp step has passed, and a relative entry
// names another directory once the working directory changes.
function isReusableListing(
  directory: string,
  modified: number,
  listedAtMs: number,
  isAbsolute: (path: string) => boolean,
): boolean {
  return isAbsolute(directory) && listedAtMs - modified >= PATH_DIRECTORY_SETTLE_MS;
}

const directoryMtime = (directory: string) =>
  FileSystem.FileSystem.use((fileSystem) => fileSystem.stat(directory)).pipe(
    Effect.map((info) =>
      info.type === "Directory" ? Option.getOrUndefined(info.mtime)?.getTime() : undefined,
    ),
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? null : undefined)),
  );

// Timestamp before reading so concurrent additions change the next mtime check; missing listings fall back to direct probes.
const listPathDirectory = Effect.fnUntraced(function* (
  directory: string,
): Effect.fn.Return<PathDirectoryListing, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const modified = yield* directoryMtime(directory);
  if (modified === null) {
    return {
      modified,
      names: NO_DIRECTORY_NAMES,
      casedNames: NO_DIRECTORY_NAMES,
      listedByLower: NO_LISTED_BY_LOWER,
      reusable: path.isAbsolute(directory),
    };
  }
  if (modified === undefined) {
    return {
      modified,
      names: undefined,
      casedNames: undefined,
      listedByLower: undefined,
      reusable: false,
    };
  }
  const listedAtMs = yield* Clock.currentTimeMillis;
  const entries = yield* FileSystem.FileSystem.use((fileSystem) =>
    fileSystem.readDirectory(directory),
  ).pipe(Effect.orElseSucceed(() => undefined));
  const index = entries === undefined ? undefined : buildDirectoryNameIndex(entries);
  return {
    modified,
    names: index?.names,
    casedNames: index?.casedNames,
    listedByLower: index?.listedByLower,
    reusable:
      entries !== undefined && isReusableListing(directory, modified, listedAtMs, path.isAbsolute),
  };
});

export const makePathDirectoryListings = Cache.makeWith(listPathDirectory, {
  capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
  timeToLive: (exit) =>
    Exit.isSuccess(exit) && exit.value.reusable ? Duration.infinity : Duration.zero,
  requireServicesAt: "lookup",
});

/** Windows PATH directory listings for the process; each use rechecks the directory's mtime. */
export const PathDirectoryListings = Context.Reference(
  "@t3tools/shared/shell/PathDirectoryListings",
  { defaultValue: () => Effect.runSync(makePathDirectoryListings) },
);

interface ResolverPathDirectoryListing {
  readonly names: ReadonlySet<string>;
  readonly casedNames: ReadonlySet<string>;
  readonly listedByLower: ReadonlyMap<string, ReadonlyArray<string>>;
}

const resolverPathDirectoryListings = new Map<
  string,
  { readonly modified: number; readonly listing: ResolverPathDirectoryListing }
>();

// The spawn resolver's counterpart of `PathDirectoryListings`, under the same rules.
async function listResolverPathDirectory(
  directory: string,
  isAbsolute: (path: string) => boolean,
): Promise<ResolverPathDirectoryListing | undefined> {
  let modified: number;
  try {
    const stats = await NodeFS.promises.stat(directory);
    if (!stats.isDirectory()) return undefined;
    modified = stats.mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? {
          names: NO_DIRECTORY_NAMES,
          casedNames: NO_DIRECTORY_NAMES,
          listedByLower: NO_LISTED_BY_LOWER,
        }
      : undefined;
  }
  const cached = resolverPathDirectoryListings.get(directory);
  if (cached?.modified === modified) return cached.listing;
  resolverPathDirectoryListings.delete(directory);
  // This resolver runs outside Effect, so it has no Clock to read.
  // oxlint-disable-next-line effecttsgo/global-date
  const listedAtMs = Date.now();
  let listing: ResolverPathDirectoryListing;
  try {
    const entries = await NodeFS.promises.readdir(directory);
    listing = buildDirectoryNameIndex(entries);
  } catch {
    return undefined;
  }
  if (isReusableListing(directory, modified, listedAtMs, isAbsolute)) {
    if (resolverPathDirectoryListings.size >= PATH_DIRECTORY_LISTINGS_MAX_ENTRIES) {
      const oldest = resolverPathDirectoryListings.keys().next().value;
      if (oldest !== undefined) resolverPathDirectoryListings.delete(oldest);
    }
    resolverPathDirectoryListings.set(directory, { modified, listing });
  }
  return listing;
}

// An injected resolver or locator may answer differently for the same search, so its
// entries are kept apart from every other resolver's.
let spawnResolverCacheIdCount = 0;
const spawnResolverCacheIds = new WeakMap<SpawnExecutableResolver | XcodeGitLocator, number>();
function spawnResolverCacheId(resolver: SpawnExecutableResolver | XcodeGitLocator): number {
  const known = spawnResolverCacheIds.get(resolver);
  if (known !== undefined) return known;
  const id = spawnResolverCacheIdCount++;
  spawnResolverCacheIds.set(resolver, id);
  return id;
}

function cacheCommandResolution(
  cache: Map<string, CommandResolutionCacheEntry>,
  cacheKey: string,
  resolvedPath: string | null,
  nowNanos: bigint,
): void {
  if (cache.size >= COMMAND_RESOLUTION_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(cacheKey, {
    resolvedPath,
    expiresAtNanos: nowNanos + COMMAND_RESOLUTION_CACHE_TTL_NANOS,
  });
}

const isExecutableFile = Effect.fnUntraced(function* (
  filePath: string,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
): Effect.fn.Return<boolean, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const stat = yield* fileSystem.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null || stat.type !== "File") return false;

  if (platform === "win32") {
    const extension = path.extname(filePath);
    if (extension.length === 0) return false;
    return windowsPathExtensions.includes(extension.toUpperCase());
  }

  return canExecuteFile(filePath);
});

// Keep case variants: Windows can make PATH directories case-sensitive.
function pathEntriesForPlatform(pathValue: string, platform: NodeJS.Platform): string[] {
  const pathEntries: string[] = [];
  const seenPathEntries = new Set<string>();
  for (const entry of pathValue.split(pathDelimiterForPlatform(platform))) {
    // A raw empty component of a nonempty POSIX PATH is the current directory.
    const pathEntry =
      entry === "" && pathValue !== "" && platform !== "win32"
        ? "."
        : normalizePathEntry(entry, platform);
    if (pathEntry.length === 0 || seenPathEntries.has(pathEntry)) continue;

    seenPathEntries.add(pathEntry);
    pathEntries.push(pathEntry);
  }
  return pathEntries;
}

// Relative POSIX PATH entries resolve against the working directory, so caches keyed by them include it.
// null: a relative entry is present but the working directory cannot be read, so nothing is cached.
function pathSearchCwd(pathValue: string, platform: NodeJS.Platform): string | null | undefined {
  if (platform === "win32") return undefined;
  if (
    pathEntriesForPlatform(pathValue, platform).every((entry) => NodePath.posix.isAbsolute(entry))
  ) {
    return undefined;
  }
  try {
    return process.cwd();
  } catch {
    return null;
  }
}

const currentPathListing = Effect.fnUntraced(function* (
  listings: Effect.Success<typeof makePathDirectoryListings>,
  directory: string,
) {
  const listing = yield* Cache.get(listings, directory);
  if (!listing.names || listing.modified === (yield* directoryMtime(directory))) return listing;
  yield* Cache.invalidate(listings, directory);
  return yield* Cache.get(listings, directory);
});

const PLAIN_NAME_PATTERN = /^[ -~]*$/;
// Reading a directory of several thousand names costs more than the probes it saves.
const PATH_SCAN_DIRECTORY_MAX_BYTES = 128 * 1024;

// Lowercased names, or undefined for a directory whose commands must be probed.
const scanPathDirectory = Effect.fnUntraced(
  function* (directory: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const { size } = yield* fileSystem.stat(directory);
    if (size > PATH_SCAN_DIRECTORY_MAX_BYTES) return undefined;
    const entries = yield* fileSystem.readDirectory(directory);
    // On a case-insensitive filesystem a non-ASCII name can fold to an ASCII command in ways JS does not.
    return entries.every((entry) => PLAIN_NAME_PATTERN.test(entry))
      ? new Set(entries.map((entry) => entry.toLowerCase()))
      : undefined;
  },
  // Other failures, such as a directory that is searchable but not readable, prove nothing.
  Effect.catch((error) =>
    Effect.succeed(error.reason._tag === "NotFound" ? NO_DIRECTORY_NAMES : undefined),
  ),
);

const makePathScanIndex = Cache.make({
  lookup: scanPathDirectory,
  capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
  requireServicesAt: "lookup",
});

const PathScanIndex = Context.Reference<Effect.Success<typeof makePathScanIndex> | undefined>(
  "@t3tools/shared/shell/PathScanIndex",
  { defaultValue: () => undefined },
);

// Read install roots afresh on each scan. A searchable but unreadable directory
// still permits opening a known launcher, so only NotFound proves it is empty.
const listInstallDirectory = (directory: string) =>
  FileSystem.FileSystem.use((fs) => fs.readDirectory(directory)).pipe(
    Effect.catch((error) => Effect.succeed(error.reason._tag === "NotFound" ? [] : undefined)),
  );

const makeWindowsScan = Effect.all({
  path: Cache.make({
    lookup: (directory: string) =>
      PathDirectoryListings.use((listings) => currentPathListing(listings, directory)),
    capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
    requireServicesAt: "lookup",
  }),
  installs: Cache.make({
    lookup: listInstallDirectory,
    capacity: PATH_DIRECTORY_LISTINGS_MAX_ENTRIES,
    requireServicesAt: "lookup",
  }),
});

const WindowsScan = Context.Reference<Effect.Success<typeof makeWindowsScan> | undefined>(
  "@t3tools/shared/shell/WindowsScan",
  { defaultValue: () => undefined },
);

export const readInstallDirectory = Effect.fnUntraced(function* (directory: string) {
  const scan = yield* WindowsScan;
  const entries =
    scan && NodePath.win32.isAbsolute(directory)
      ? yield* Cache.get(scan.installs, directory)
      : yield* listInstallDirectory(directory);
  return entries ?? [];
});

export const missingFromInstallScan = Effect.fnUntraced(function* (
  directory: string,
  name: string,
) {
  const scan = yield* WindowsScan;
  if (!scan || !NodePath.win32.isAbsolute(directory)) return false;
  const entries = yield* Cache.get(scan.installs, directory);
  const lower = name.toLowerCase();
  return (
    entries?.every((entry) => PLAIN_NAME_PATTERN.test(entry) && entry.toLowerCase() !== lower) ??
    false
  );
});

/**
 * Share each absolute PATH listing across the commands in one scan. On Windows this
 * checks the directory's mtime once per scan instead of once per editor.
 */
export const withPathScanIndex = Effect.fnUntraced(function* <A, E, R>(
  scan: Effect.Effect<A, E, R>,
  env: NodeJS.ProcessEnv,
) {
  // WSL's PATH includes Windows folders, which are large and slow to list.
  const isWsl = env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined;
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") {
    return yield* scan.pipe(
      Effect.provideService(WindowsScan, yield* makeWindowsScan),
      // A command installed after its directory was listed must be visible on the next scan.
      Effect.provideService(CommandResolutionCache, new Map()),
    );
  }
  if (platform !== "linux" || isWsl) return yield* scan;
  return yield* Effect.provideService(scan, PathScanIndex, yield* makePathScanIndex);
});

// Called within the traced command resolvers.
const findOnPath = Effect.fnUntraced(function* (
  pathValue: string,
  commandCandidates: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  windowsPathExtensions: ReadonlyArray<string>,
  isLast: (match: string) => boolean,
  // The caller's snapshot, so a cache key and the search it stores agree on the directory.
  cwd: string | null | undefined,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const pathEntries = pathEntriesForPlatform(pathValue, platform);

  // A match through an empty component is anchored: callers may launch it from another cwd or
  // through a wrapper. A literal "." keeps its relative spelling; the first of the two wins, as
  // in the deduplicated walk.
  const anchorsCwd =
    typeof cwd === "string" &&
    pathValue
      .split(pathDelimiterForPlatform(platform))
      .find((entry) => entry === "" || entry === ".") === "";

  // Only Windows multiplies the candidates per directory; elsewhere a listing saves probes only
  // across the lookups of one scan.
  const listings = platform === "win32" ? yield* PathDirectoryListings : undefined;
  const scanIndex = platform === "win32" ? undefined : yield* PathScanIndex;
  const windows = platform === "win32" ? yield* WindowsScan : undefined;
  // Eliminate misses before expanding each PATHEXT spelling in every directory.
  const lookupNames =
    windows && commandCandidates.every((name) => LISTED_NAME_PATTERN.test(name))
      ? [...new Set(commandCandidates.map((name) => name.toLowerCase()))]
      : undefined;
  const matches: string[] = [];
  for (const pathEntry of pathEntries) {
    const listing =
      windows && path.isAbsolute(pathEntry)
        ? yield* Cache.get(windows.path, pathEntry)
        : listings && (yield* currentPathListing(listings, pathEntry));
    // `path.join` normalizes `..`, so list the directory the probe below reads.
    const names =
      scanIndex && path.isAbsolute(pathEntry)
        ? yield* Cache.get(scanIndex, path.join(pathEntry))
        : listing?.names;
    if (lookupNames && names && !lookupNames.some((name) => names.has(name))) continue;
    for (const candidate of candidateProbeOrder(commandCandidates, listing?.listedByLower)) {
      if (isAbsentFromListing(names, candidate)) continue;
      // Probe what is returned: other relative entries stay relative, since the cached cwd
      // spelling goes stale when the directory is renamed.
      const match =
        anchorsCwd && pathEntry === "."
          ? path.join(cwd, candidate)
          : path.join(pathEntry, candidate);
      if (yield* isExecutableFile(match, platform, windowsPathExtensions)) {
        const cased = listedCandidateName(listing, candidate);
        const returned =
          cased === candidate
            ? match
            : anchorsCwd && pathEntry === "."
              ? path.join(cwd, cased)
              : path.join(pathEntry, cased);
        matches.push(returned);
        if (isLast(returned)) return matches;
        break;
      }
    }
  }
  return matches;
});

const resolveCommandPathForPlatform = Effect.fn("shell.resolveCommandPathForPlatform", {
  attributes: routineSpan,
})(function* (
  command: string,
  options: CommandAvailabilityOptions & { readonly platform: NodeJS.Platform },
): Effect.fn.Return<string | null, never, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const platform = options.platform;
  const env = options.env ?? process.env;
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const commandCandidates = resolveCommandCandidates(
    command,
    platform,
    windowsPathExtensions,
    path.extname,
  );

  if (isExplicitCommandPath(command, platform)) {
    const prefix = platform === "win32" ? explicitPathPrefix(command) : undefined;
    let listedByLower: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
    let listed = false;
    for (const [index, candidate] of commandCandidates.entries()) {
      if (yield* isExecutableFile(candidate, platform, windowsPathExtensions)) {
        return candidate;
      }
      if (prefix === undefined || !endsSpellingGroup(commandCandidates, index)) continue;
      if (!listed) {
        listed = true;
        const listings = yield* PathDirectoryListings;
        listedByLower = (yield* currentPathListing(listings, NodePath.win32.dirname(command)))
          .listedByLower;
      }
      for (const spelling of listedExplicitSpellings(
        prefix,
        commandCandidates,
        index,
        listedByLower,
      )) {
        if (yield* isExecutableFile(spelling, platform, windowsPathExtensions)) return spelling;
      }
    }
    return null;
  }

  const pathValue = resolvePathEnvironmentVariable(env);
  if (pathValue.length === 0) {
    return null;
  }

  const cwd = pathSearchCwd(pathValue, platform);
  const cacheKey = [
    platform,
    pathValue,
    windowsPathExtensions.join(";"),
    command,
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cache = yield* CommandResolutionCache;
  const nowNanos = yield* Clock.monotonicTimeNanos;
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    return cached.resolvedPath;
  }

  const [resolvedPath = null] = yield* findOnPath(
    pathValue,
    commandCandidates,
    platform,
    windowsPathExtensions,
    () => true,
    cwd,
  );
  if (cwd !== null) cacheCommandResolution(cache, cacheKey, resolvedPath, nowNanos);
  return resolvedPath;
});

export const resolveCommandPath = Effect.fn("shell.resolveCommandPath", {
  attributes: routineSpan,
})(function* (command: string, options: CommandAvailabilityOptions = {}) {
  return yield* resolveCommandPathForPlatform(command, {
    env: options.env ?? (yield* HostProcess.Environment),
    platform: yield* HostProcess.Platform,
  });
});

// Matches for a bare command in PATH order, up to the first one `until` accepts; not cached.
export const resolveCommandPaths = Effect.fn("shell.resolveCommandPaths", {
  attributes: routineSpan,
})(function* (
  command: string,
  options: CommandAvailabilityOptions & { readonly until: (match: string) => boolean },
) {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = options.env ?? (yield* HostProcess.Environment);
  const windowsPathExtensions = platform === "win32" ? resolveWindowsPathExtensions(env) : [];
  const pathValue = resolvePathEnvironmentVariable(env);
  return yield* findOnPath(
    pathValue,
    resolveCommandCandidates(command, platform, windowsPathExtensions, path.extname),
    platform,
    windowsPathExtensions,
    options.until,
    pathSearchCwd(pathValue, platform),
  );
});

// Git 2.56 x64 uses ucrt64; ARM64 uses clangarm64; older x64/32-bit builds use mingw64/mingw32.
const GIT_FOR_WINDOWS_BUILDS = ["ucrt64", "clangarm64", "mingw64", "mingw32"] as const;

function isFileSync(filePath: string): boolean {
  try {
    return NodeFS.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** Bypass the launcher's extra process and kernel-token leak. Retain it when MSYSTEM is set, or git.exe omits hook/helper PATH entries. */
export function preferGitForWindowsBinary(
  executable: string,
  env: NodeJS.ProcessEnv,
  isFile: (filePath: string) => boolean = isFileSync,
): string {
  if (env.MSYSTEM) return executable;
  const path = NodePath.win32;
  if (path.basename(executable).toLowerCase() !== "git.exe") return executable;
  const launcherDirectory = path.dirname(executable);
  const launcherFolder = path.basename(launcherDirectory).toLowerCase();
  if (launcherFolder !== "cmd" && launcherFolder !== "bin") return executable;
  const installRoot = path.dirname(launcherDirectory);
  for (const build of GIT_FOR_WINDOWS_BUILDS) {
    const candidate = path.join(installRoot, build, "bin", "git.exe");
    if (isFile(candidate)) return candidate;
  }
  return executable;
}

/** Git for Windows' bash beside a git.exe from its install, never WSL's System32 bash.exe. */
export function gitForWindowsBash(
  gitExecutable: string,
  isFile: (filePath: string) => boolean = isFileSync,
): string | undefined {
  const path = NodePath.win32;
  if (path.basename(gitExecutable).toLowerCase() !== "git.exe") return undefined;
  // git.exe lives in <root>\cmd, <root>\bin, or <root>\<build>\bin.
  const launcherRoot = path.dirname(path.dirname(gitExecutable));
  return [launcherRoot, path.dirname(launcherRoot)]
    .map((root) => path.join(root, "bin", "bash.exe"))
    .find(isFile);
}

// npm cmd-shim format for native executables.
const NPM_EXECUTABLE_SHIM_PREFIX = [
  "@ECHO off",
  "GOTO start",
  ":find_dp0",
  "SET dp0=%~dp0",
  "EXIT /b",
  ":start",
  "SETLOCAL",
  "CALL :find_dp0",
];
const NPM_EXECUTABLE_SHIM_RUN = /^"%dp0%\\([^"%]+\.exe)" +%\*$/;

function readFileSyncOrUndefined(filePath: string): string | undefined {
  try {
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

/** Resolve shims that only launch native executables so direct spawning keeps them in libuv's kill-on-close job. */
export function npmShimExecutable(
  shimPath: string,
  readFile: (filePath: string) => string | undefined = readFileSyncOrUndefined,
  isFile: (filePath: string) => boolean = isFileSync,
): string | undefined {
  const path = NodePath.win32;
  if (path.extname(shimPath).toLowerCase() !== ".cmd") return undefined;
  // Match exactly because preserved SET whitespace can select a different file.
  const lines = readFile(shimPath)
    ?.split(/\r?\n/)
    .filter((line) => line.length > 0);
  if (lines?.length !== NPM_EXECUTABLE_SHIM_PREFIX.length + 1) return undefined;
  if (NPM_EXECUTABLE_SHIM_PREFIX.some((expected, index) => lines[index] !== expected)) {
    return undefined;
  }
  const target = NPM_EXECUTABLE_SHIM_RUN.exec(lines.at(-1)!)?.[1];
  if (target === undefined) return undefined;
  const executable = path.join(path.dirname(shimPath), target);
  return isFile(executable) ? executable : undefined;
}

export type XcodeGitLocator = (env: NodeJS.ProcessEnv) => string | undefined;

// Honors DEVELOPER_DIR and the selected tools, as the shim does. Unlike `xcrun --find`, it does
// not open Apple's install dialog when no developer tools are installed.
function locateXcodeGitWithXcodeSelect(env: NodeJS.ProcessEnv): string | undefined {
  try {
    const developerDir = NodeChildProcess.execFileSync("/usr/bin/xcode-select", ["-p"], {
      encoding: "utf8",
      env,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return NodePath.isAbsolute(developerDir)
      ? NodePath.join(developerDir, "usr/bin/git")
      : undefined;
  } catch {
    return undefined;
  }
}

export const XcodeGitLocation = Context.Reference<XcodeGitLocator>(
  "@t3tools/shared/shell/XcodeGitLocation",
  { defaultValue: () => locateXcodeGitWithXcodeSelect },
);

const MACOS_GIT_SHIM = "/usr/bin/git";
// macOS keeps /var/empty empty, so spawning this fails as a missing git does. The shim would open
// Apple's install dialog instead.
const MACOS_MISSING_GIT = "/var/empty/git";

/**
 * Skip the xcrun shim's per-spawn lookup only when git resolves to /usr/bin/git.
 * User-selected git on PATH still wins and children keep PATH. A shim with no git behind it
 * counts as a missing git.
 */
const resolveMacosGit = Effect.fnUntraced(function* (
  env: NodeJS.ProcessEnv,
  resolveExecutable: SpawnExecutableResolver,
) {
  const locateXcodeGit = yield* XcodeGitLocation;
  const cache = yield* CommandResolutionCache;
  const pathValue = resolvePathEnvironmentVariable(env);
  const nowNanos = yield* Clock.currentTimeNanos;
  // Read after the clock, so the lookup below starts in the directory the key names.
  const cwd = pathSearchCwd(pathValue, "darwin");
  const cacheKey = [
    "xcode-git",
    String(spawnResolverCacheId(resolveExecutable)),
    String(spawnResolverCacheId(locateXcodeGit)),
    pathValue,
    env.DEVELOPER_DIR ?? "",
    ...(cwd === undefined ? [] : [cwd]),
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const cached = cwd === null ? undefined : cache.get(cacheKey);
  // An Xcode update or removal deletes the binary; look again instead of failing the spawn.
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    const cachedPath = cached.resolvedPath;
    if (
      cachedPath === null ||
      cachedPath === MACOS_MISSING_GIT ||
      (yield* Effect.promise(async () => resolveExecutable(cachedPath, "darwin", env))) !==
        undefined
    ) {
      return cachedPath ?? "git";
    }
  }
  const pathGit = yield* Effect.promise(async () => resolveExecutable("git", "darwin", env));
  const located = pathGit === MACOS_GIT_SHIM ? locateXcodeGit(env) : undefined;
  const realGit =
    located !== undefined &&
    (yield* Effect.promise(async () => resolveExecutable(located, "darwin", env))) !== undefined
      ? located
      : pathGit === MACOS_GIT_SHIM
        ? MACOS_MISSING_GIT
        : // A match anchored to the cwd came through an empty PATH entry, which a child would search
          // again from its own cwd; launch the file that was checked instead of bare `git`.
          typeof cwd === "string" && pathGit === NodePath.posix.join(cwd, "git")
          ? pathGit
          : null;
  // The lookups above await and the cwd can move meanwhile; cache only what the key's cwd found.
  if (cwd !== null && pathSearchCwd(pathValue, "darwin") === cwd) {
    cacheCommandResolution(cache, cacheKey, realGit, nowNanos);
  }
  return realGit ?? "git";
});

export interface SpawnCommandOptions extends CommandAvailabilityOptions {
  /** Bypass npm cmd-shims; see npmShimExecutable for process-lifetime semantics. */
  readonly bypassNpmShim?: boolean;
}

// In the list below, a name from this table matches one argument, `...` repeats the
// name before it, and any other word matches itself.
const GIT_ARGUMENTS = new Map([
  // Anything but an option.
  ["*", /^(?!-)/],
  // A ref name. `^`, `~`, `:`, `..` and a short hash can make git read objects.
  ["<ref>", /^(?!-|.*\.\.|[\da-f]+$)[^~^:]+$/i],
  // Only fields git fills from the ref or config. `upstream:track` and `contents` read objects.
  [
    "--format=<ref-fields>",
    /^--format=(?:%\((?:refname|objectname|upstream|worktreepath)(?::(?:short|remotename|remoteref|l?strip=\d))?\)|%00|[ \t])+$/,
  ],
]);

// These forms read refs or config only, so git starts no hook, helper, pager,
// editor or lazy fetch for them.
const CONSOLE_FREE_GIT_READS = [
  "rev-parse --git-path index",
  "rev-parse --git-common-dir",
  "rev-parse --show-toplevel",
  "rev-parse --git-common-dir --show-toplevel",
  "rev-parse --path-format=absolute --git-path index --git-common-dir --show-toplevel",
  "rev-parse --symbolic-full-name <ref>",
  "rev-parse --symbolic-full-name <ref> refs/remotes/origin/HEAD",
  "rev-parse --verify --quiet --symbolic-full-name <ref>",
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}",
  "symbolic-ref --quiet HEAD",
  "symbolic-ref *",
  "for-each-ref --format=<ref-fields> * ...",
  "for-each-ref --count=1 --format=<ref-fields> * ...",
  "remote",
  "remote -v",
  "remote get-url *",
  "remote get-url -- *",
  "config --get *",
  "config --get-all *",
  "config --get-regexp *",
  "config -z --get-all *",
  "config -z --get-regexp *",
  "config --null --get-regexp *",
  "var GIT_CONFIG_GLOBAL",
  "var GIT_CONFIG_SYSTEM",
].map((form) => form.split(" "));

function matchesGitRead(form: ReadonlyArray<string>, args: ReadonlyArray<string>): boolean {
  const repeats = form.at(-1) === "...";
  const parts = repeats ? form.slice(0, -1) : form;
  if (repeats ? args.length < parts.length : args.length !== parts.length) return false;
  return args.every((arg, i) => {
    const part = parts[Math.min(i, parts.length - 1)]!;
    return GIT_ARGUMENTS.get(part)?.test(arg) ?? part === arg;
  });
}

export function runsGitWithoutConsole(
  platform: NodeJS.Platform,
  executable: string,
  args: ReadonlyArray<string>,
): boolean {
  if (platform !== "win32") return false;
  const { basename, dirname } = NodePath.win32;
  const bin = dirname(executable);
  const build = basename(dirname(bin)).toLowerCase();
  if (basename(executable).toLowerCase() !== "git.exe" || basename(bin).toLowerCase() !== "bin") {
    return false;
  }
  if (!GIT_FOR_WINDOWS_BUILDS.some((candidate) => candidate === build)) return false;
  // These only choose the repository.
  let rest = args;
  if (rest[0] === "-C") rest = rest.slice(2);
  if (rest[0] === "--git-dir") rest = rest.slice(2);
  else if (rest[0] === "--git-dir=.") rest = rest.slice(1);
  return CONSOLE_FREE_GIT_READS.some((form) => matchesGitRead(form, rest));
}

export const resolveSpawnCommand = Effect.fnUntraced(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnCommandOptions = {},
): Effect.fn.Return<ResolvedSpawnCommand> {
  const platform = yield* HostProcess.Platform;
  const isMacosGit = platform === "darwin" && command === "git";
  if (platform !== "win32" && !isMacosGit) {
    return { command, args: [...args], shell: false };
  }

  const hostEnvironment = yield* HostProcess.Environment;
  const env =
    options.env === undefined
      ? hostEnvironment
      : options.extendEnv
        ? { ...hostEnvironment, ...options.env }
        : options.env;
  const resolveExecutable = yield* SpawnExecutableResolution;
  if (isMacosGit) {
    return {
      command: yield* resolveMacosGit(env, resolveExecutable),
      args: [...args],
      shell: false,
    };
  }
  // Cache successful PATH lookups. Explicit paths and misses stay uncached so
  // newly installed executables are discoverable immediately.
  const explicitPath = isExplicitCommandPath(command, platform);
  const cache = yield* CommandResolutionCache;
  const cacheKey = [
    "spawn",
    String(spawnResolverCacheId(resolveExecutable)),
    platform,
    resolvePathEnvironmentVariable(env),
    resolveWindowsPathExtensions(env).join(";"),
    env.MSYSTEM ? "msystem" : "",
    command,
  ].join(COMMAND_RESOLUTION_CACHE_KEY_SEPARATOR);
  const nowNanos = yield* Clock.currentTimeNanos;
  const cached = explicitPath ? undefined : cache.get(cacheKey);
  let resolvedExecutable: string | null;
  if (cached !== undefined && cached.expiresAtNanos > nowNanos) {
    resolvedExecutable = cached.resolvedPath;
  } else {
    const found = yield* Effect.promise(async () => resolveExecutable(command, platform, env));
    resolvedExecutable = found === undefined ? null : preferGitForWindowsBinary(found, env);
    if (!explicitPath && resolvedExecutable !== null) {
      cacheCommandResolution(cache, cacheKey, resolvedExecutable, nowNanos);
    }
  }
  const resolvedCommand = resolvedExecutable ?? command;
  const extension = NodePath.win32.extname(resolvedCommand).toLowerCase();
  // Windows cannot execute a script entry such as an npm package's bin .js; node must run it.
  if (extension === ".js" || extension === ".mjs" || extension === ".cjs") {
    const node = yield* Effect.promise(async () => resolveExecutable("node", platform, env));
    return { command: node ?? "node", args: [resolvedCommand, ...args], shell: false };
  }
  if (extension !== ".cmd" && extension !== ".bat") {
    return { command: resolvedCommand, args: [...args], shell: false };
  }
  const shimExecutable = options.bypassNpmShim ? npmShimExecutable(resolvedCommand) : undefined;
  if (shimExecutable !== undefined) {
    return { command: shimExecutable, args: [...args], shell: false };
  }

  // Build the escaped command line without separate args to avoid Node DEP0190 with shell:true.
  return {
    command: [resolvedCommand, ...args].map(escapeWindowsShellArg).join(" "),
    args: [],
    shell: true,
  };
});

export const isCommandAvailable = Effect.fn("shell.isCommandAvailable")(function* (
  command: string,
  options: CommandAvailabilityOptions = {},
) {
  return (yield* resolveCommandPath(command, options)) !== null;
});

function resolveKnownWindowsCliDirs(env: NodeJS.ProcessEnv): ReadonlyArray<string> {
  const appData = env.APPDATA?.trim();
  const localAppData = env.LOCALAPPDATA?.trim();
  const userProfile = env.USERPROFILE?.trim();

  return [
    ...(appData ? [`${appData}\\npm`] : []),
    ...(localAppData ? [`${localAppData}\\Programs\\nodejs`, `${localAppData}\\Volta\\bin`] : []),
    ...(localAppData ? [`${localAppData}\\pnpm`] : []),
    ...(userProfile
      ? [`${userProfile}\\.local\\bin`, `${userProfile}\\.bun\\bin`, `${userProfile}\\scoop\\shims`]
      : []),
  ];
}

/** Keep one case-insensitive spelling for a Windows environment variable in copied records. */
export function setWindowsEnvVariable(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string | null,
): void {
  const upper = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upper) {
      delete env[key];
    }
  }
  if (value !== null) env[name] = value;
}

/** Keep one PATH spelling in copied Windows environment records. */
export function setWindowsPath(env: NodeJS.ProcessEnv, value: string | null): void {
  setWindowsEnvVariable(env, "PATH", value);
}

function mergeWindowsEnv(
  currentEnv: NodeJS.ProcessEnv,
  patch: Partial<Record<string, string>>,
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...currentEnv };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "PATH") {
      setWindowsPath(nextEnv, value);
    } else {
      nextEnv[key] = value;
    }
  }
  return nextEnv;
}

export const resolveWindowsEnvironment = Effect.fn("shell.resolveWindowsEnvironment")(function* (
  env: NodeJS.ProcessEnv,
): Effect.fn.Return<Partial<NodeJS.ProcessEnv>, never, FileSystem.FileSystem | Path.Path> {
  const readEnvironment = yield* WindowsShellEnvironment;
  const commandAvailable = yield* CommandAvailability;
  const inheritedPath = readEnvPath(env);
  const shellPath = (yield* readEnvironment(["PATH"], { loadProfile: false })).PATH;
  const mergedPath = mergePathValues(shellPath, inheritedPath, "win32");
  const knownCliPath = resolveKnownWindowsCliDirs(env).join(WINDOWS_PATH_DELIMITER);
  const baselinePath = mergePathValues(mergedPath, knownCliPath, "win32");
  const baselinePatch: Partial<NodeJS.ProcessEnv> = baselinePath ? { PATH: baselinePath } : {};
  const baselineEnv = mergeWindowsEnv(env, baselinePatch);

  if (yield* commandAvailable("node", { env: baselineEnv })) {
    return baselinePatch;
  }

  const profiledEnvironment = yield* readEnvironment(["PATH", "FNM_DIR", "FNM_MULTISHELL_PATH"], {
    loadProfile: true,
  });
  const profiledPath = mergePathValues(profiledEnvironment.PATH, baselinePath, "win32");
  const profiledPatch: Partial<NodeJS.ProcessEnv> = {
    ...(profiledPath ? { PATH: profiledPath } : {}),
    ...(profiledEnvironment.FNM_DIR ? { FNM_DIR: profiledEnvironment.FNM_DIR } : {}),
    ...(profiledEnvironment.FNM_MULTISHELL_PATH
      ? { FNM_MULTISHELL_PATH: profiledEnvironment.FNM_MULTISHELL_PATH }
      : {}),
  };
  return Object.keys(profiledPatch).length > 0
    ? { ...baselinePatch, ...profiledPatch }
    : baselinePatch;
});

export function applyShellEnvironment(
  env: NodeJS.ProcessEnv,
  patch: ShellEnvironmentPatch,
  platform: NodeJS.Platform,
): void {
  const hasWindowsNoProxy =
    platform === "win32" && (patch.NO_PROXY !== undefined || patch.no_proxy !== undefined);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined || (hasWindowsNoProxy && (key === "NO_PROXY" || key === "no_proxy")))
      continue;
    if (key === "PATH" && platform === "win32") setWindowsPath(env, value);
    else if (value === null) delete env[key];
    else env[key] = value;
  }
  if (hasWindowsNoProxy) {
    setWindowsEnvVariable(env, "NO_PROXY", patch.no_proxy ?? patch.NO_PROXY ?? null);
  }
}

interface PathSetupInput {
  readonly directory: string;
  readonly home: string;
  readonly shell: string | undefined;
  readonly platform: NodeJS.Platform;
  /** `XDG_CONFIG_HOME`, where fish reads its startup file when set. */
  readonly configHome?: string | undefined;
  /** `ZDOTDIR`, where zsh reads `.zshrc` when set. */
  readonly zdotdir?: string | undefined;
}

/**
 * The startup file (`~/...`, or absolute under `configHome`) and line that put `directory` last on
 * PATH for new zsh, bash, or fish terminals, so it never shadows another `t3`. Undefined on Windows (writing PATH there would flatten the registry's
 * `%VAR%` entries), for other shells, macOS bash, or unsafe paths.
 */
export function pathSetup(
  input: PathSetupInput,
): { readonly file: string; readonly line: string } | undefined {
  // A relative folder on PATH would follow the working directory into any checkout.
  if (input.platform === "win32" || !input.directory.startsWith("/")) return undefined;
  const underHome = input.directory.startsWith(`${input.home}/`);
  const rest = underHome ? input.directory.slice(input.home.length) : input.directory;
  if (!/^[\w./-]+$/.test(rest)) return undefined;
  const directory = underHome ? `$HOME${rest}` : rest;
  const shell = input.shell?.split("/").pop();
  // A set folder the shell reads from replaces the default; one unsafe to write means no setup,
  // since the default file would never be read.
  const readFrom = (value: string | undefined, fallback: string) =>
    !value ? fallback : value.startsWith("/") && /^[\w./-]+$/.test(value) ? value : undefined;
  if (shell === "fish") {
    const configHome = readFrom(input.configHome, "~/.config");
    if (configHome === undefined) return undefined;
    // --path changes $PATH itself; fish_user_paths would go ahead of the system folders.
    return {
      file: `${configHome}/fish/config.fish`,
      line: `fish_add_path --append --path ${directory}`,
    };
  }
  // macOS bash reads only the first of .bash_profile, .bash_login, and .profile; no file is safe.
  const zdotdir = readFrom(input.zdotdir, "~");
  const file =
    shell === "zsh"
      ? zdotdir && `${zdotdir}/.zshrc`
      : shell === "bash" && input.platform !== "darwin"
        ? "~/.bashrc"
        : undefined;
  return file === undefined ? undefined : { file, line: `export PATH="$PATH:${directory}"` };
}

/** A command to paste that does what {@link pathSetup} describes. */
export function pathSetupCommand(input: PathSetupInput): string | undefined {
  const setup = pathSetup(input);
  if (!setup) return undefined;
  // The leading newline keeps the line out of a final comment with no newline after it.
  const append = `printf '\\n%s\\n' '${setup.line}' >> ${setup.file}`;
  // fish's config folder may not exist yet; `&&` works in fish 3 too.
  return setup.file.endsWith(".fish")
    ? `mkdir -p ${setup.file.slice(0, setup.file.lastIndexOf("/"))} && ${append}`
    : append;
}
