// oxlint-disable effecttsgo/node-builtin-import -- This Windows launcher adapter bounds child output and hides its console.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  NineRouterStatus,
  type NineRouterAction,
  type NineRouterResult,
} from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";

const vault = process.env.NINEROUTER_VAULT ?? "D:/__CODING/personal/__my-vault";
const launcherBinary =
  process.env.NINEROUTER_VAULT_BIN ??
  NodePath.join(NodeOS.homedir(), ".local", "bin", "ninerouter-vault.exe");
export const logsFolder = NodePath.join(vault, ".fatih-agentic", "9router", "data", "logs");
const execute = NodeUtil.promisify(NodeChildProcess.execFile);
const decodeStatus = Schema.decodeUnknownSync(NineRouterStatus);
const decodeError = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);
const decodeLogs = Schema.decodeUnknownSync(Schema.Struct({ lines: Schema.Array(Schema.String) }));
let busy = false;
let lastError: string | null = null;
let lastMessage: string | null = null;

export interface NineRouterAdapterDeps {
  readonly launcherBinary: string;
  readonly vault: string;
  readonly existsSync: (path: string) => boolean;
  readonly run: (
    file: string,
    args: ReadonlyArray<string>,
    options: {
      readonly cwd: string;
      readonly windowsHide: boolean;
      readonly timeout: number;
      readonly maxBuffer: number;
    },
  ) => Promise<{ readonly stdout: string }>;
}

const defaultDeps: NineRouterAdapterDeps = {
  launcherBinary,
  vault,
  existsSync: (path) => NodeFS.existsSync(path),
  run: (file, args, options) => execute(file, args, options),
};

function actionMessage(payload: unknown) {
  if (typeof payload !== "object" || payload === null) return null;
  const value = payload as Record<string, unknown>;
  if (typeof value.message === "string") return value.message;
  if (value.updated === true && typeof value.version === "string") {
    return `Updated to v${value.version}`;
  }
  return null;
}

async function invoke(
  command: NineRouterAction | "logs",
  deps: NineRouterAdapterDeps = defaultDeps,
): Promise<unknown> {
  const args = [command, "--vault", deps.vault];
  try {
    const { stdout } = await deps.run(deps.launcherBinary, args, {
      cwd: deps.vault,
      windowsHide: true,
      timeout: 180_000,
      maxBuffer: 256 * 1024,
    });
    return JSON.parse(stdout);
  } catch (cause) {
    if (cause instanceof Error && "stderr" in cause && typeof cause.stderr === "string") {
      const failure = decodeError(cause.stderr.trim());
      if (failure._tag === "Some") throw new Error(failure.value.error, { cause });
    }
    throw new Error(`9Router launcher could not complete ${command}.`, { cause });
  }
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "9Router launcher failed.";
}

export async function runNineRouterWithDeps(
  action: NineRouterAction,
  deps: NineRouterAdapterDeps,
): Promise<NineRouterResult> {
  if (!deps.existsSync(deps.launcherBinary)) {
    return { status: null, error: "Vault 9Router launcher is unavailable.", busy: false };
  }
  if (action !== "status" && !busy) {
    busy = true;
    try {
      lastMessage = actionMessage(await invoke(action, deps));
      lastError = null;
    } catch (error) {
      lastMessage = null;
      lastError = message(error);
    } finally {
      busy = false;
    }
  }
  try {
    const status = decodeStatus(await invoke("status", deps));
    return { status, error: lastError, busy, message: lastMessage };
  } catch (error) {
    return { status: null, error: message(error), busy, message: lastMessage };
  }
}

export async function runNineRouter(action: NineRouterAction): Promise<NineRouterResult> {
  return runNineRouterWithDeps(action, defaultDeps);
}

export async function autoStartNineRouter() {
  if (defaultDeps.existsSync(defaultDeps.launcherBinary)) {
    await runNineRouterWithDeps("start", defaultDeps);
  }
}

export async function readNineRouterLogsWithDeps(deps: NineRouterAdapterDeps) {
  return decodeLogs(await invoke("logs", deps)).lines;
}

export async function readNineRouterLogs() {
  return readNineRouterLogsWithDeps(defaultDeps);
}
