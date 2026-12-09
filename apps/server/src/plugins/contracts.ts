import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type HomeInitResult,
  type HomeResolution,
  type PluginInstallRecord,
  type PluginSource,
  type RefreshPluginManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as RefreshHome from "../refreshHome/home.mjs";
import { installPlugin, listInstalledPlugins } from "./installer/installer.ts";
import { removeInstalledPlugin } from "./installer/remove.ts";
export { validateManifest } from "./host/manifest.ts";

export interface PluginServerContext {
  readonly pluginId: string;
  readonly dataDir: string;
  readonly sqlitePath: string;
  registerHttpRoute(subPath: string, handler: (req: Request) => Promise<Response> | Response): void;
  onDispose(fn: () => Promise<void> | void): void;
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
