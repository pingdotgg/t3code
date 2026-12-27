import { enableCliCompileCache } from "./cliCompileCache.ts";

// Packaged builds load this graph with require(esm): top-level await anywhere in it breaks them.
// ACP agents spawn `acp-mcp-bridge` per session and `acp-mcp-call` per tool call, so those fast
// paths dispatch before the full CLI module graph (seconds of evaluation) loads.
export async function runCliCommand() {
  const command = process.argv[2];
  if (process.argv.length === 3 && (command === "--version" || command === "-v")) {
    // SSH setup probes the installed version; it needs neither the socket guards nor Effect.
    const { printCliVersion } = await import("./cliVersion.ts");
    printCliVersion();
    return;
  }
  // Install the socket guards before importing code that can open outbound connections.
  // Fast paths such as the Cursor SDK worker never reach runCli, so they need these here too.
  const { extendConnectionAttemptTimeout, ignoreMacosTypeOfServiceEinval } =
    await import("./outboundHttp.ts");
  ignoreMacosTypeOfServiceEinval();
  extendConnectionAttemptTimeout();
  if (command === "__remove-worktree-contents") {
    const { removeWorktreeContents } = await import("./vcs/worktreeContentsWorker.ts");
    removeWorktreeContents(
      process.argv[3]!,
      process.argv[4]!,
      Number(process.argv[5]),
      process.argv[6]!,
    );
  } else if (command === "__remove-rebuildable-folders") {
    const { removeRebuildableFolders } = await import("./vcs/worktreeContentsWorker.ts");
    const { text } = await import("node:stream/consumers");
    // A worktree can hold more folders than fit in a Windows command line.
    removeRebuildableFolders(JSON.parse(await text(process.stdin)) as string[]);
  } else if (command === "__remove-leftover-contents") {
    const { removeLeftoverContents } = await import("./vcs/worktreeContentsWorker.ts");
    try {
      removeLeftoverContents(process.argv[3]!);
    } catch (error) {
      // Storage cleanup reports this as the reason, so the message without a stack.
      process.stderr.write(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  } else if (command === "__document-text") {
    const { extractOfficeText } = await import("./provider/officeText.ts");
    try {
      process.stdout.write(await extractOfficeText(process.argv[3]!, process.argv[4]!));
    } catch (error) {
      if (error instanceof Error && "code" in error && /^E[A-Z0-9]+$/.test(String(error.code))) {
        throw error;
      }
      // Exit 2 identifies document rejections; OS and process failures remain retryable.
      process.exitCode = 2;
    }
  } else if (command === "__service-preflight") {
    // The launcher checks the staged runtime again on the user's restart path.
    enableCliCompileCache();
    const { runServicePreflightCli } = await import("./cli/servicePreflight.ts");
    runServicePreflightCli(process.argv.slice(3));
  } else if (command === "__managed-chatgpt-token") {
    const { runManagedChatGptTokenCli } = await import("./cli/managedChatGptToken.ts");
    await runManagedChatGptTokenCli(process.argv.slice(3));
  } else if (command === "acp-mcp-bridge" || command === "acp-mcp-call") {
    // Spawned per ACP session and per fallback tool call, so reuse the compiled Effect chunks.
    enableCliCompileCache();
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
