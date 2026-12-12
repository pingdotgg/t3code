// @effect-diagnostics nodeBuiltinImport:off - This Node subprocess boundary owns child timeouts, cancellation, and the external consent watcher.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { cassSessionCommandOptions } from "../cassSessionConfig.ts";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const allowedInstances = new Set([
  "codex",
  "antigravity",
  "kiro",
  "pi",
  "devin",
  "devin-cloud",
  "acpRegistry_devin",
  "acpRegistry_devin_cloud",
]);
export interface StandaloneArchiveHit {
  agent: string;
  workspace: string;
  sourcePath: string;
  sourceId: string;
  conversationId: number;
  messageIndex: number;
  snippet: string;
}
const standaloneAgents = new Set([
  "codex",
  "antigravity",
  "kiro",
  "pi_agent",
  "pi_durable",
  "devin",
  "devin-cloud",
]);
export interface CassTarget {
  threadId: string;
  projectId: string;
  messageId: string;
  providerInstanceId: string;
}

export function configuredCassArchive(
  config: { dbPath: string; settingsPath: string } | null,
  binary = process.env.T3_CASS_BINARY,
) {
  return binary &&
    NodePath.isAbsolute(binary) &&
    config &&
    NodePath.resolve(config.settingsPath) ===
      NodePath.resolve(NodePath.dirname(config.dbPath), "settings.json")
    ? createCassArchive(binary, config.dbPath, config.settingsPath)
    : undefined;
}

// Keep the archive tied to the SQLite source, not the process's HOME or a global cass index.
export function createCassArchive(binary: string, dbPath: string, settingsPath: string) {
  let indexing: AbortController | undefined;
  let activeModel: string | undefined;
  let nextIndexAt = 0;
  return async (query: string, signal: AbortSignal, standalone?: { workspace: string | null }) => {
    const { env, model } = await cassSessionCommandOptions(settingsPath, dbPath);
    if (model !== activeModel) {
      indexing?.abort();
      indexing = undefined;
      activeModel = model;
      nextIndexAt = 0;
    }
    const dataDir = NodePath.join(`${dbPath}.cass`, model);
    const options = { env: { ...env, CASS_T3_DATABASE: dbPath }, maxBuffer: 4 * 1024 * 1024 };
    const execute = async (args: string[], signal: AbortSignal, timeout: number) => {
      if (model !== "external") return run(binary, args, { ...options, signal, timeout });
      // Subscribe before re-reading consent. Replacing settings.json must also cancel an
      // already-running external index, even if nobody runs another query afterwards.
      const revoked = new AbortController();
      const watcher = NodeFS.watch(NodePath.dirname(settingsPath), (_event, file) => {
        if (!file || file === NodePath.basename(settingsPath)) revoked.abort();
      });
      watcher.on("error", () => revoked.abort());
      try {
        if ((await cassSessionCommandOptions(settingsPath, dbPath)).model !== "external")
          throw new Error("External indexing is disabled");
        return await run(binary, args, {
          ...options,
          signal: AbortSignal.any([signal, revoked.signal]),
          timeout,
        });
      } finally {
        watcher.close();
      }
    };
    if (!indexing && performance.now() >= nextIndexAt) {
      const controller = new AbortController();
      indexing = controller;
      void execute(
        ["index", "--semantic", "--embedder", model, "--data-dir", dataDir, "--json"],
        controller.signal,
        30 * 60_000,
      )
        .catch(() => undefined)
        .finally(() => {
          if (indexing !== controller) return;
          indexing = undefined;
          nextIndexAt = performance.now() + 60_000;
        });
    }
    const archiveHits: StandaloneArchiveHit[] = [];
    let targets: CassTarget[] = [];
    const indexingAtStart = indexing !== undefined;
    try {
      const args = [
        "--no-daemon",
        "--robot",
        ...(standalone
          ? standalone.workspace
            ? ["--workspace", standalone.workspace]
            : []
          : ["--agent", "t3"]),
        "--limit",
        "200",
        "--max-content-length",
        "240",
        "--data-dir",
        dataDir,
        "--",
        query,
      ];
      const { stdout } = await execute(
        ["search", "--mode", "hybrid", "--model", model, ...args],
        signal,
        15_000,
      ).catch((error: unknown) => {
        // The lexical generation can already be published before MiniLM is available.
        if (signal.aborted || !(error instanceof Error) || !("code" in error) || error.code !== 15)
          throw error;
        return execute(["search", "--mode", "lexical", ...args], signal, 15_000);
      });
      const { hits } = JSON.parse(stdout);
      if (Array.isArray(hits))
        targets = hits.flatMap((hit) => {
          if (
            standalone &&
            standaloneAgents.has(hit?.agent) &&
            hit.source_id === "local" &&
            hit.origin_kind === "local" &&
            typeof hit.workspace === "string" &&
            (!standalone.workspace || hit.workspace === standalone.workspace) &&
            typeof hit.source_path === "string" &&
            Number.isSafeInteger(hit.conversation_id) &&
            hit.conversation_id > 0 &&
            Number.isSafeInteger(hit.line_number) &&
            hit.line_number > 0 &&
            typeof hit.snippet === "string"
          ) {
            archiveHits.push({
              agent: hit.agent,
              workspace: hit.workspace,
              sourcePath: hit.source_path,
              sourceId: hit.source_id,
              conversationId: hit.conversation_id,
              messageIndex: hit.line_number,
              snippet: hit.snippet.slice(0, 240),
            });
          }
          const t = hit?.t3;
          return hit?.agent === "t3" &&
            hit.origin_kind === "local" &&
            hit.source_id === "local" &&
            hit.source_path === dbPath &&
            typeof t?.threadId === "string" &&
            typeof t.projectId === "string" &&
            typeof t.messageId === "string" &&
            allowedInstances.has(t.providerInstanceId)
            ? [t as CassTarget]
            : [];
        });
    } catch {
      // A missing model or unavailable archive must not hide native results.
    }
    return { targets, archiveHits, indexing: indexingAtStart };
  };
}
