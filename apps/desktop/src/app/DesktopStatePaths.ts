import { resolveRefreshHome } from "../../../server/src/refreshHome/home.mjs";

export type JoinPath = (first: string, ...segments: string[]) => string;

export const resolveDesktopHome = (
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string,
) => resolveRefreshHome({ ...env, HOME: homeDirectory });

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly isExplicit: boolean;
}): string {
  const useDevSubdir = input.isDevelopment && !input.isExplicit;
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
