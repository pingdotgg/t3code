import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type HomeInitResult,
  type HomeResolution,
  type ModelSelection,
  type PluginBotBus,
  type PluginBots,
  type PluginConfigValues,
  type PluginInstallRecord,
  type PluginSource,
  type RefreshPluginManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { JsonSchema } from "effect/JsonSchema";
import * as RefreshHome from "../refreshHome/home.mjs";
import { installPlugin, listInstalledPlugins } from "./installer/installer.ts";
import { removeInstalledPlugin } from "./installer/remove.ts";
export { validateManifest } from "./host/manifest.ts";
export type { PluginLifecycle } from "@t3tools/contracts";

export interface PluginServerContext {
  readonly pluginId: string;
  readonly dataDir: string;
  readonly sqlitePath: string;
  readonly config: Readonly<PluginConfigValues>;
  registerHttpRoute(pattern: string, handler: PluginRouteHandler): void;
  onDispose(fn: () => Promise<void> | void): void;
  readonly threads: PluginThreads;
  readonly textGeneration: PluginTextGeneration;
  readonly tools: PluginTools;
  readonly bus: PluginBotBus;
  readonly bots: PluginBots;
}

export type PluginRouteHandler = (
  req: Request,
  match: { params: Readonly<Record<string, string>>; rest?: string },
) => Promise<Response> | Response;

export type PluginWorkspace =
  | { type: "root" }
  | { type: "worktree"; baseRef: string; branch?: string; startFromOrigin?: boolean };

export type PluginTurnRequest = {
  key: string;
  prompt: string;
  model?: ModelSelection;
  outputSchema?: JsonSchema;
};

export type PluginTurn = { threadId: string; turnId: string };

export type PluginTurnResult = {
  ending: "completed" | "failed" | "interrupted";
  reply: string;
  output?: unknown;
  usage?: { inputTokens?: number; outputTokens?: number; usedTokens: number };
  detail?: string;
};

export interface PluginThreads {
  start(
    input: PluginTurnRequest & { projectId: string; title: string; workspace?: PluginWorkspace },
  ): Promise<PluginTurn>;
  send(threadId: string, input: PluginTurnRequest): Promise<PluginTurn>;
  result(turn: PluginTurn, opts?: { signal?: AbortSignal }): Promise<PluginTurnResult>;
  interrupt(turn: PluginTurn): Promise<void>;
}

export interface PluginTextGeneration {
  generate(input: {
    prompt: string;
    projectId?: string;
    model?: ModelSelection;
  }): Promise<{ text: string }>;
}

export type PluginToolDefinition = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  timeoutMs?: number;
  handler: (args: unknown, call: { threadId?: string }) => Promise<string | { json: unknown }>;
};

export interface PluginTools {
  register(tool: PluginToolDefinition): { exposedName: string; dispose(): void };
}

export type ValidateManifestResult =
  | { readonly ok: true; readonly manifest: RefreshPluginManifest }
  | { readonly ok: false; readonly reason: string; readonly incompatible?: true };

export interface RemovePluginResult {
  readonly removed: true;
  readonly dataDirPreserved: string;
}

export function addPlugin(
  source: PluginSource,
  opts: { readonly hostVersion: string; readonly acceptRisk?: boolean },
): Promise<PluginInstallRecord> {
  return Effect.runPromise(installPlugin(source, opts).pipe(Effect.provide(NodeServices.layer)));
}

export function removePlugin(pluginId: string): Promise<RemovePluginResult> {
  return Effect.runPromise(
    removeInstalledPlugin(pluginId).pipe(Effect.provide(NodeServices.layer)),
  );
}

export function listPlugins(): Promise<ReadonlyArray<PluginInstallRecord>> {
  return Effect.runPromise(listInstalledPlugins().pipe(Effect.provide(NodeServices.layer)));
}

export function resolveRefreshHome(
  env: Record<string, string | undefined>,
  cliBaseDir?: string,
): HomeResolution {
  return RefreshHome.resolveRefreshHome(env, cliBaseDir);
}

export function ensureInitializedHome(resolution: HomeResolution): Promise<HomeInitResult> {
  return RefreshHome.ensureInitializedHome(resolution);
}

export {
  verifyUpstreamBaseline,
  type VerifyUpstreamBaselineResult,
} from "./baseline/verifyUpstreamBaseline.ts";
