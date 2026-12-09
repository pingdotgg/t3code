import type { HomeInitResult, HomeResolution } from "@t3tools/contracts";
import type * as NodePath from "node:path";

export function resolveRefreshHome(
  env: Readonly<Record<string, string | undefined>>,
  cliBaseDir?: string,
  options?: {
    readonly paths?: Pick<typeof NodePath, "join" | "resolve">;
    readonly cwd?: string;
  },
): HomeResolution;

export function ensureInitializedHome(resolution: HomeResolution): Promise<HomeInitResult>;
export function ensureInitializedHomeSync(resolution: HomeResolution): HomeInitResult;
export function refreshHomeScript(): string;
