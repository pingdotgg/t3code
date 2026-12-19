// oxlint-disable effecttsgo/node-builtin-import -- A private Unix socket for this user's agents, never a public listener.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPaths } from "@t3tools/shared/shell";
import {
  type McpStdioBridgeCommand,
  parseMcpToolExposureMode,
} from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpServer } from "effect/http";

import { runAcpMcpStdioBridge } from "./AcpMcpStdioBridge.ts";
import { httpMcpEndpoint } from "./mcpEndpoint.ts";

/**
 * ACP agents start one stdio process per MCP server per session. Running T3 itself as each of
 * them costs a full runtime (~90 MB under Electron), so agents instead run a Perl pipe (~8 MB)
 * into this socket, and the server relays for them as `acp-mcp-bridge` would.
 */
export class AcpMcpRelay extends Context.Service<
  AcpMcpRelay,
  { readonly stdioBridge: Option.Option<McpStdioBridgeCommand> }
>()("t3/mcp/AcpMcpRelay") {}

// The first line carries what `acp-mcp-bridge` reads from its environment. The pipe exits when
// either side closes, so the server can tell an agent that went away and abandon its calls.
const RELAY_SCRIPT = [
  String.raw`use strict;`,
  String.raw`use IO::Select;`,
  String.raw`use IO::Socket::UNIX;`,
  String.raw`my $t3 = IO::Socket::UNIX->new(Peer => $ARGV[0]) or die "T3 Code MCP relay unavailable: $!\n";`,
  String.raw`binmode($_) for \*STDIN, \*STDOUT, $t3;`,
  String.raw`sub put { my ($to, $data) = @_; while (length $data) { my $n = syswrite($to, $data); exit 1 unless $n; substr($data, 0, $n, ""); } }`,
  String.raw`put($t3, join("\t", map { $ENV{$_} // "" } qw(T3_ACP_MCP_ENDPOINT T3_ACP_MCP_AUTHORIZATION T3_ACP_MCP_TOOL_EXPOSURE)) . "\n");`,
  String.raw`my $select = IO::Select->new(\*STDIN, $t3);`,
  String.raw`while (my @ready = $select->can_read) {`,
  String.raw`for my $from (@ready) {`,
  String.raw`my $n = sysread($from, my $data, 65536);`,
  String.raw`exit 0 unless $n;`,
  String.raw`put($from == $t3 ? \*STDOUT : $t3, $data);`,
  String.raw`}`,
  String.raw`}`,
].join(" ");

class AcpMcpRelayStartError extends Schema.TaggedError<AcpMcpRelayStartError>()(
  "AcpMcpRelayStartError",
  {
    stage: Schema.Literals(["directory", "socket-path", "listen", "probe"]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return "Could not start the private MCP relay socket.";
  }
}

const io = <A>(stage: AcpMcpRelayStartError["stage"], f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new AcpMcpRelayStartError({ stage, cause }) });

const MAX_HEADER_BYTES = 16 * 1024;
// Stay below macOS's 104-byte and Linux's 108-byte sockaddr_un limits, including NUL.
const UNIX_SOCKET_PATH_BYTES = 100;

/** Only this server's own MCP routes: the relay must not become a way to reach anything else. */
export function relayEndpoint(base: string, requested: string): string | undefined {
  if (!URL.canParse(requested)) return undefined;
  const href = new URL(requested).href;
  return href === base || href.startsWith(`${base}/up/`) ? href : undefined;
}

interface RelayConnection {
  readonly header: string;
  readonly input: AsyncIterable<Uint8Array>;
}

async function readHeader(socket: NodeNet.Socket): Promise<RelayConnection | undefined> {
  const chunks = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let pending = Buffer.alloc(0);
  let newline = -1;
  while (newline < 0) {
    const next = await chunks.next();
    if (next.done === true) return undefined;
    pending = Buffer.concat([pending, next.value]);
    newline = pending.indexOf(0x0a);
    if (newline < 0 && pending.length > MAX_HEADER_BYTES) return undefined;
  }
  const rest = pending.subarray(newline + 1);
  return {
    header: pending.subarray(0, newline).toString("utf8"),
    input: (async function* () {
      if (rest.length > 0) yield rest;
      for (let next = await chunks.next(); next.done !== true; next = await chunks.next()) {
        yield next.value;
      }
    })(),
  };
}

const serveConnection = Effect.fn("AcpMcpRelay.serveConnection")(function* (
  socket: NodeNet.Socket,
  baseEndpoint: string,
) {
  const connection = yield* Effect.promise(() => readHeader(socket));
  if (connection === undefined) return;
  const [requested = "", authorization = "", exposure] = connection.header.split("\t");
  const endpoint = relayEndpoint(baseEndpoint, requested);
  if (endpoint === undefined || authorization.length === 0) {
    return yield* Effect.logWarning("Refused an MCP relay connection.", {
      reason: endpoint === undefined ? "endpoint" : "authorization",
    });
  }
  const toolExposure = parseMcpToolExposureMode(exposure);
  yield* runAcpMcpStdioBridge({
    endpoint,
    authorization,
    ...(toolExposure === undefined ? {} : { toolExposure }),
    input: connection.input,
    output: { write: (chunk) => socket.writable && socket.write(chunk) },
  });
});

const acquireSocketDirectory = Effect.acquireRelease(
  io("directory", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mcp-"));
    await NodeFSP.chmod(directory, 0o700);
    return directory;
  }),
  (directory) =>
    Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true }).catch(() => {})),
);

/** Compiling the script also loads its modules, so a Perl that cannot run it is never offered. */
const probePerl = (perl: string) =>
  io(
    "probe",
    () =>
      new Promise<void>((resolve, reject) => {
        NodeChildProcess.execFile(perl, ["-c", "-e", RELAY_SCRIPT], { timeout: 10_000 }, (error) =>
          error === null ? resolve() : reject(error),
        );
      }),
  );

/** Listens for relay pipes to `baseEndpoint` and returns the command agents run to reach it. */
export const startRelay = Effect.fn("AcpMcpRelay.start")(function* (
  perl: string,
  baseEndpoint: string,
) {
  yield* probePerl(perl);
  const base = new URL(baseEndpoint).href;
  const socketPath = NodePath.join(yield* acquireSocketDirectory, "s");
  if (Buffer.byteLength(socketPath) > UNIX_SOCKET_PATH_BYTES) {
    return yield* new AcpMcpRelayStartError({ stage: "socket-path" });
  }
  const connections = yield* FiberSet.make<void>();
  const run = yield* FiberSet.runtime(connections)();
  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((socket) => {
    socket.on("error", () => {});
    sockets.add(socket);
    const fiber = run(
      serveConnection(socket, base).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.ensuring(Effect.sync(() => socket.destroy())),
      ),
    );
    // A relay that died with its agent abandons the calls it started.
    socket.once("close", () => {
      sockets.delete(socket);
      fiber.interruptUnsafe();
    });
  });
  server.on("error", () => {});
  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const socket of sockets) socket.destroy();
          server.close(() => resolve());
        }),
    ),
  );
  yield* Effect.callback<void, AcpMcpRelayStartError>((resume) => {
    server.once("error", (cause) =>
      resume(Effect.fail(new AcpMcpRelayStartError({ stage: "listen", cause }))),
    );
    server.listen(socketPath, () => resume(Effect.void));
  });
  yield* io("listen", () => NodeFSP.chmod(socketPath, 0o600));
  return { command: perl, args: ["-e", RELAY_SCRIPT, socketPath] } satisfies McpStdioBridgeCommand;
});

const make = Effect.gen(function* () {
  // Windows agents keep `acp-mcp-bridge`; so does any host without Perl.
  if ((yield* HostProcess.Platform) === "win32")
    return AcpMcpRelay.of({ stdioBridge: Option.none() });
  const [perl] = yield* resolveCommandPaths("perl", { until: () => true }).pipe(
    Effect.orElseSucceed(() => []),
  );
  if (perl === undefined) return AcpMcpRelay.of({ stdioBridge: Option.none() });
  const baseEndpoint = httpMcpEndpoint((yield* HttpServer.HttpServer).address);
  const stdioBridge = yield* startRelay(NodePath.resolve(perl), baseEndpoint).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("ACP agents will run T3 as their MCP bridge.", error),
    ),
    Effect.option,
  );
  return AcpMcpRelay.of({ stdioBridge });
});

export const layer = Layer.effect(AcpMcpRelay, make);
