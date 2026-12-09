import { enableCliCompileCache } from "./cliCompileCache.ts";

interface DesktopBootstrapArgs {
  readonly bootstrapFd: number;
  readonly devUrl: URL | undefined;
}

function parseDesktopBootstrapArgs(args: ReadonlyArray<string>): DesktopBootstrapArgs | null {
  let bootstrapFd: number | undefined;
  let devUrl: URL | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--bootstrap-fd" || arg.startsWith("--bootstrap-fd=")) {
      if (bootstrapFd !== undefined) return null;
      const rawValue =
        arg === "--bootstrap-fd" ? args[++index] : arg.slice("--bootstrap-fd=".length);
      if (rawValue === undefined || !/^\d+$/.test(rawValue)) return null;
      const parsed = Number.parseInt(rawValue, 10);
      if (!Number.isSafeInteger(parsed)) return null;
      bootstrapFd = parsed;
      continue;
    }
    if (arg === "--dev-url" || arg.startsWith("--dev-url=")) {
      if (devUrl !== undefined) return null;
      const rawValue = arg === "--dev-url" ? args[++index] : arg.slice("--dev-url=".length);
      if (rawValue === undefined) return null;
      try {
        devUrl = new URL(rawValue);
      } catch {
        return null;
      }
      continue;
    }
    return null;
  }
  return bootstrapFd === undefined ? null : { bootstrapFd, devUrl };
}

const SERVER_INJECTED_MALLOC_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
  ["MALLOC_ARENA_MAX", "2"],
  ["MALLOC_TRIM_THRESHOLD_", "131072"],
  ["MALLOC_MMAP_THRESHOLD_", "131072"],
];

// Desktop injects glibc malloc tuning into the backend process environment on Linux.
// Glibc reads these once during process init, so clearing only the T3-injected defaults from
// process.env keeps the server's tuning while preventing terminals and agent subprocesses
// from inheriting MALLOC_ARENA_MAX=2 and preserving any user-provided keys.
function stripServerInjectedMallocEnv(): void {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pre-Effect startup strips Desktop-injected Linux glibc tuning before spawning children.
  if (process.platform !== "linux") return;
  const rawMarker = process.env.T3CODE_STRIP_INJECTED_MALLOC_ENV;
  if (rawMarker !== undefined) {
    delete process.env.T3CODE_STRIP_INJECTED_MALLOC_ENV;
  }
  if (!rawMarker) return;
  const stripAll = rawMarker === "1";
  const listedKeys = stripAll
    ? null
    : new Set(
        rawMarker
          .split(",")
          .map((key) => key.trim())
          .filter((key) => key.length > 0),
      );
  for (const [key, defaultValue] of SERVER_INJECTED_MALLOC_DEFAULTS) {
    if ((stripAll || listedKeys?.has(key)) && process.env[key] === defaultValue) {
      delete process.env[key];
    }
  }
}

// Packaged builds load this graph with require(esm): top-level await anywhere in it breaks them.
// ACP agents spawn `acp-mcp-bridge` per session and `acp-mcp-call` per tool call, so those fast
// paths dispatch before the full CLI module graph (seconds of evaluation) loads.
export async function runCliCommand() {
  stripServerInjectedMallocEnv();
  const command = process.argv[2];
  if (process.argv.length === 3 && (command === "--version" || command === "-v")) {
    // SSH setup probes the installed version; it needs neither the socket guards nor Effect.
    const { printCliVersion } = await import("./cliVersion.ts");
    printCliVersion();
    return;
  }
  // Install the socket guards before importing code that can open outbound connections.
  // Fast paths such as the Cursor SDK worker never reach runCli, so they need these here too.
  const {
    extendConnectionAttemptTimeout,
    ignoreMacosTypeOfServiceEinval,
    keepOutboundFetchOnHttp1,
  } = await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  const desktopBootstrap = parseDesktopBootstrapArgs(process.argv.slice(2));
  if (desktopBootstrap !== null) {
    // Desktop spawns the backend with `--bootstrap-fd`: bypass binCli.ts and its ~28 CLI subcommands.
    enableCliCompileCache();
    keepOutboundFetchOnHttp1();
    const importStart = performance.now();
    const [
      NodeRuntime,
      NodeCrypto,
      NodeServices,
      NetService,
      Effect,
      Layer,
      Option,
      { runDesktopBootstrapServer },
    ] = await Promise.all([
      import("@effect/platform-node/NodeRuntime"),
      import("@effect/platform-node/NodeCrypto"),
      import("@effect/platform-node/NodeServices"),
      import("@t3tools/shared/Net"),
      import("effect/Effect"),
      import("effect/Layer"),
      import("effect/Option"),
      import("./desktopBootstrap.ts"),
    ]);
    if (process.env.T3CODE_STARTUP_PROFILE_DIR) {
      performance.measure("server.import.desktopBootstrap", { start: importStart });
    }
    runDesktopBootstrapServer({
      bootstrapFd: desktopBootstrap.bootstrapFd,
      devUrl:
        desktopBootstrap.devUrl === undefined
          ? Option.none()
          : Option.some(desktopBootstrap.devUrl),
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer)),
      NodeRuntime.runMain,
    );
    return;
  }
  if (command === "__document-text") {
    const { extractDocumentText } = await import("./provider/documentTextWorker.ts");
    try {
      process.stdout.write(await extractDocumentText(process.argv[3]!, process.argv[4]!));
    } catch (error) {
      if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
        throw error;
      }
      // Exit 2 identifies document rejections; OS and process failures remain retryable.
      process.exitCode = 2;
    }
  } else if (command === "__managed-chatgpt-token") {
    const { runManagedChatGptTokenCli } = await import("./cli/managedChatGptToken.ts");
    await runManagedChatGptTokenCli(process.argv.slice(3));
  } else if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    const { runAcpMcpCliFastPath } = await import("./mcp/AcpMcpStdioBridge.ts");
    await runAcpMcpCliFastPath(command, process.argv.slice(3));
  } else if (command === "__shell-open") {
    const { runWindowsShellOpenWorker } = await import("./process/windowsShellOpenWorker.ts");
    runWindowsShellOpenWorker();
  } else if (command === "__peer-name-lookup") {
    const { runPeerNameLookupWorker } = await import("./peer/peerNameLookupWorker.ts");
    runPeerNameLookupWorker();
  } else if (command === "__speech-worker") {
    const mode = process.argv[3];
    if (mode === "synthesis") {
      const { runLocalSynthesisWorker } = await import("./speech/localSynthesisWorker.ts");
      await runLocalSynthesisWorker();
      return;
    }
    if (mode !== "discover" && mode !== "model") throw new Error("Unknown speech worker mode.");
    const { runNativeSpeechWorker } = await import("./speech/native.ts");
    await runNativeSpeechWorker(mode, process.argv[4]);
  } else if (command === "__cursor-sdk-worker") {
    const [NodeServices, { runCursorSdkWorker }] = await Promise.all([
      import("@effect/platform-node/NodeServices"),
      import("@t3tools/provider-cursor/server/worker"),
    ]);
    await runCursorSdkWorker(NodeServices.layer);
  } else {
    enableCliCompileCache();
    // Windows desktop launches without stdin; attach before reading, except on fast paths using pipes.
    const { attachConsoleStdin } = await import("./cli/consoleStdin.ts");
    attachConsoleStdin();
    const importStart = performance.now();
    const { runCli } = await import("./binCli.ts");
    if (process.env.T3CODE_STARTUP_PROFILE_DIR) {
      performance.measure("server.import.binCli", { start: importStart });
    }
    runCli();
  }
}
