// oxlint-disable effecttsgo/node-builtin-import -- Runs before the Effect runtime starts, on raw file descriptors.
import * as NodeFS from "node:fs";
import * as NodeTty from "node:tty";

import * as HostProcess from "@t3tools/shared/HostProcess";

/**
 * Electron's Windows launcher has no stdin; Node substitutes a non-console NUL device.
 * Preserve pipes, files, console input, and runs without console output.
 * Explicit `< NUL` is indistinguishable from missing launcher stdin and also reattaches.
 */
function needsConsoleStdin(input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly stdinMissing: boolean;
  readonly stdoutIsConsole: boolean;
}): boolean {
  return (
    input.platform === "win32" &&
    // Set only by the launcher (DesktopCliShim), never for the desktop backend.
    input.env.T3CODE_DESKTOP_CLI_LAUNCHER === "1" &&
    input.stdinMissing &&
    input.stdoutIsConsole
  );
}

export interface ConsoleStdinStream {
  readonly isTTY?: boolean;
  on(event: "pause", listener: () => void): unknown;
}

export interface ConsoleStdinIo {
  readonly platform: () => NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly fstatSync: (fd: number) => { isCharacterDevice(): boolean };
  readonly openSync: (path: string, flags: string) => number;
  readonly closeSync: (fd: number) => void;
  readonly isatty: (fd: number) => boolean;
  readonly createReadStream: (fd: number) => ConsoleStdinStream;
  readonly setStdin: (stdin: ConsoleStdinStream) => void;
}

const isMissingInput = (fd: number, io: Pick<ConsoleStdinIo, "fstatSync" | "isatty">): boolean => {
  try {
    return io.fstatSync(fd).isCharacterDevice() && !io.isatty(fd);
  } catch {
    return true;
  }
};

/** Call before reading process.stdin. Returns the reopened fd for children, or undefined without changing stdin. */
export function attachConsoleStdin(overrides?: Partial<ConsoleStdinIo>): number | undefined {
  consoleStdinFd = undefined;
  const io: ConsoleStdinIo = {
    platform: overrides?.platform ?? (() => HostProcess.Platform.defaultValue()),
    env: overrides?.env ?? process.env,
    fstatSync: overrides?.fstatSync ?? NodeFS.fstatSync,
    openSync: overrides?.openSync ?? NodeFS.openSync,
    closeSync: overrides?.closeSync ?? NodeFS.closeSync,
    isatty: overrides?.isatty ?? NodeTty.isatty,
    createReadStream: overrides?.createReadStream ?? ((fd) => new NodeTty.ReadStream(fd)),
    setStdin:
      overrides?.setStdin ??
      ((stdin) => {
        Object.defineProperty(process, "stdin", {
          value: stdin,
          configurable: true,
          enumerable: true,
        });
      }),
  };
  const needed = needsConsoleStdin({
    platform: io.platform(),
    env: io.env,
    stdinMissing: isMissingInput(0, io),
    stdoutIsConsole: io.isatty(1),
  });
  // The launcher marker must not propagate to child shells or t3 processes.
  delete io.env.T3CODE_DESKTOP_CLI_LAUNCHER;
  if (!needed) return undefined;
  let fd: number;
  try {
    fd = io.openSync("\\\\.\\CONIN$", "r+");
  } catch {
    return undefined;
  }
  if (!io.isatty(fd)) {
    io.closeSync(fd);
    return undefined;
  }
  const stdin = io.createReadStream(fd);
  // Like Node's built-in stdin, release pending console reads before a child takes over.
  stdin.on("pause", () => {
    const internal = stdin as unknown as {
      _handle?: { reading: boolean; readStop(): void };
      _readableState: { reading: boolean };
    };
    const handle = internal._handle;
    if (!handle) return;
    internal._readableState.reading = false;
    handle.reading = false;
    handle.readStop();
  });
  io.setStdin(stdin);
  consoleStdinFd = fd;
  return fd;
}

let consoleStdinFd: number | undefined;

export const interactiveStdin = (): number | "inherit" => consoleStdinFd ?? "inherit";
