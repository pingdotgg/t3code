import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;
export type ResolvePath = (...segments: string[]) => string;

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly isPackaged: boolean;
  readonly joinPath: JoinPath;
  readonly resolvePath: ResolvePath;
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
  // Packaged apps start the backend in homeDirectory; anchor relative values there to keep existing state in place.
  const resolved = input.isPackaged
    ? input.resolvePath(input.homeDirectory, expanded)
    : input.resolvePath(expanded);
  // Keep a trailing separator when the directory name ends in whitespace so the server's trim() preserves it.
  if (resolved.trimEnd() === resolved) return resolved;
  return `${resolved}${input.joinPath("a", "b").slice(1, -1)}`;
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
