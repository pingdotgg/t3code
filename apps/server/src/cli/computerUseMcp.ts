// @effect-diagnostics nodeBuiltinImport:off -- Stdio must not pass through the CLI logger.
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import * as Effect from "effect/Effect";
import { Command } from "effect/cli";

import { socketName } from "../computerUse/LocalStdioTransport.ts";
import { isPrivateSocket, send } from "../computerUse/localSocket.ts";

export function takePairingConfig(env: NodeJS.ProcessEnv) {
  const code = env.Y3_COMPUTER_USE_PAIRING_CODE;
  delete env.Y3_COMPUTER_USE_PAIRING_CODE;
  const path =
    env.Y3_COMPUTER_USE_MCP_SOCKET ??
    NodePath.join(
      env.Y3CODE_HOME?.trim() ||
        env.T3CODE_HOME?.trim() ||
        NodePath.join(NodeOS.homedir(), ".y3code"),
      "userdata",
      socketName,
    );
  return code && /^[A-Za-z0-9_-]{24}$/u.test(code) ? { code, path } : undefined;
}

export async function runStdio(
  config: ReturnType<typeof takePairingConfig>,
  input: NodeStream.Readable,
  output: NodeJS.WritableStream,
  signal?: AbortSignal,
): Promise<boolean> {
  if (!config || signal?.aborted || !(await isPrivateSocket(config.path))) return false;
  if (signal?.aborted || input.readableEnded) return false;
  return new Promise((resolve) => {
    const socket = NodeNet.createConnection({ path: config.path });
    let connected = false;
    const stop = () => socket.destroy();
    // @effect-diagnostics-next-line globalTimers:off -- Timeout belongs to the socket/stdio lifecycle outside the Effect runtime.
    const timeout = setTimeout(stop, 5_000);
    signal?.addEventListener("abort", stop, { once: true });
    input.once("end", stop);
    input.once("error", stop);
    output.once("error", stop);
    socket.once("error", stop);
    socket.once("close", () => {
      clearTimeout(timeout);
      input.unpipe(socket);
      socket.unpipe(output);
      input.removeListener("end", stop);
      input.removeListener("error", stop);
      output.removeListener("error", stop);
      input.pause();
      signal?.removeEventListener("abort", stop);
      resolve(connected);
    });
    socket.once("connect", () => {
      clearTimeout(timeout);
      connected = true;
      send(socket, { type: "pair", code: config.code });
      socket.pipe(output, { end: false });
      input.pipe(socket, { end: false });
    });
  });
}

export function rejectsComputerUseArguments(args: readonly string[]) {
  const command = args.indexOf("computer-use");
  if (command < 0) return false;
  if (command !== 0) return args[command + 1] === "mcp" && args[0]?.startsWith("-") === true;
  const tail = args[1] === "mcp" ? args.slice(2) : args.slice(1);
  return tail.length > 0 && !(tail.length === 1 && (tail[0] === "--help" || tail[0] === "-h"));
}

export const computerUseCommand = Command.make("computer-use").pipe(
  Command.withDescription("Connect an external MCP client to local macOS Computer Use."),
  Command.withSubcommands([
    Command.make("mcp").pipe(
      Command.withDescription(
        "Run a local stdio MCP endpoint. Supply the one-time pairing code via Y3_COMPUTER_USE_PAIRING_CODE.",
      ),
      Command.withHandler(() =>
        Effect.promise(async (signal) => {
          if (
            !(await runStdio(takePairingConfig(process.env), process.stdin, process.stdout, signal))
          ) {
            process.stderr.write(
              "Local Computer Use MCP could not connect. Check the local socket and pairing configuration.\n",
            );
            process.exitCode = 1;
          }
        }),
      ),
    ),
  ]),
);
