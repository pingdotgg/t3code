import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;
export type ResolvePath = (...segments: string[]) => string;
export type RealPath = (path: string) => string;

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

function climbsAbovePosixBaseDir(relativePath: string): boolean {
  let depth = 0;
  for (const segment of relativePath.split(/\/+/u)) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      depth -= 1;
      if (depth < 0) return true;
    } else {
      depth += 1;
    }
  }
  return false;
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly isPackaged: boolean;
  readonly joinPath: JoinPath;
  readonly resolvePath: ResolvePath;
  readonly realPath: RealPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const configured = normalizeConfiguredBaseDir(input.t3Home);
  if (Option.isNone(configured)) return input.joinPath(input.homeDirectory, ".t3");
  const baseDir = configured.value;
  // Same rule as the server's resolveBaseDir, or the two would keep their state in different folders.
  const expanded =
    baseDir === "~"
      ? input.homeDirectory
      : baseDir.startsWith("~/") || baseDir.startsWith("~\\")
        ? input.joinPath(input.homeDirectory, baseDir.slice(2))
        : baseDir;
  const sep = input.joinPath("a", "b").slice(1, -1);
  // Packaged apps start the backend in homeDirectory; on POSIX, relative paths that climb above a
  // symlinked home resolve against the backend's physical cwd rather than collapsing '..' against
  // the link spelling. Windows preserves junction spelling in cwd.
  let packagedAnchor = input.homeDirectory;
  if (
    input.isPackaged &&
    sep === "/" &&
    expanded === baseDir &&
    !expanded.startsWith("/") &&
    climbsAbovePosixBaseDir(expanded)
  ) {
    try {
      packagedAnchor = input.realPath(input.homeDirectory);
    } catch {
      packagedAnchor = input.homeDirectory;
    }
  }
  const resolved = input.isPackaged
    ? input.resolvePath(packagedAnchor, expanded)
    : input.resolvePath(expanded);
  // Keep a trailing separator when the directory name ends in whitespace so the server's trim() preserves it.
  if (resolved.trimEnd() === resolved) return resolved;
  return `${resolved}${sep}`;
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.t3Home));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
