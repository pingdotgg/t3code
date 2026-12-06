const DESKTOP_DEV_REMOTE_DEBUGGING_HOST = "127.0.0.1";
const DESKTOP_DEV_REMOTE_DEBUGGING_PORT_ENV = "T3CODE_DESKTOP_REMOTE_DEBUGGING_PORT";
const EPHEMERAL_REMOTE_DEBUGGING_PORT = 0;
const MAX_TCP_PORT = 65_535;
const CANONICAL_PORT_PATTERN = /^(?:0|[1-9]\d*)$/;
const DISABLED_REMOTE_DEBUGGING_VALUES = new Set(["off", "false", "disabled", "none"]);

export interface DesktopDevRemoteDebuggingCommandLine {
  readonly hasSwitch: (switchName: string) => boolean;
  readonly appendSwitch: (switchName: string, value?: string) => void;
}

const hasNonEmptyValue = (value: string | undefined): boolean =>
  typeof value === "string" && value.trim().length > 0;

export function resolveDevRemoteDebuggingPort(rawValue: string | undefined): number | null {
  if (rawValue === undefined) {
    return EPHEMERAL_REMOTE_DEBUGGING_PORT;
  }

  const trimmed = rawValue.trim();
  if (trimmed.length === 0) {
    return EPHEMERAL_REMOTE_DEBUGGING_PORT;
  }

  if (DISABLED_REMOTE_DEBUGGING_VALUES.has(trimmed.toLowerCase())) {
    return null;
  }

  if (!CANONICAL_PORT_PATTERN.test(trimmed)) {
    return null;
  }

  const port = Number.parseInt(trimmed, 10);
  return port >= EPHEMERAL_REMOTE_DEBUGGING_PORT && port <= MAX_TCP_PORT ? port : null;
}

export function resolveDevRemoteDebuggingArgs(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlyArray<string> {
  if (!hasNonEmptyValue(env.VITE_DEV_SERVER_URL)) {
    return [];
  }

  const port = resolveDevRemoteDebuggingPort(env[DESKTOP_DEV_REMOTE_DEBUGGING_PORT_ENV]);
  if (port === null) {
    return [];
  }

  return [
    `--remote-debugging-address=${DESKTOP_DEV_REMOTE_DEBUGGING_HOST}`,
    `--remote-debugging-port=${port}`,
  ];
}

export function configureDevRemoteDebuggingSwitches(input: {
  readonly isPackaged: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly commandLine: DesktopDevRemoteDebuggingCommandLine;
}): number | null {
  if (input.isPackaged || !hasNonEmptyValue(input.env.VITE_DEV_SERVER_URL)) {
    return null;
  }

  if (input.commandLine.hasSwitch("remote-debugging-port")) {
    return null;
  }

  const port = resolveDevRemoteDebuggingPort(input.env[DESKTOP_DEV_REMOTE_DEBUGGING_PORT_ENV]);
  if (port === null) {
    return null;
  }

  if (!input.commandLine.hasSwitch("remote-debugging-address")) {
    input.commandLine.appendSwitch("remote-debugging-address", DESKTOP_DEV_REMOTE_DEBUGGING_HOST);
  }
  input.commandLine.appendSwitch("remote-debugging-port", String(port));
  return port;
}
