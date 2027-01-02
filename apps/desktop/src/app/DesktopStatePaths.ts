import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

export function resolveConfiguredT3Home(
  config: {
    readonly t3Home: Option.Option<string>;
    readonly appImagePath: Option.Option<string>;
    readonly desktopLauncherPath: Option.Option<string>;
  },
  host: {
    readonly platform: NodeJS.Platform;
    readonly isPackaged: boolean;
    readonly homeDirectory: string;
  },
  resolve: JoinPath,
): Option.Option<string> {
  if (
    host.platform !== "linux" ||
    !host.isPackaged ||
    Option.isNone(config.appImagePath) ||
    Option.isSome(config.desktopLauncherPath)
  ) {
    return config.t3Home;
  }
  // The packaged backend starts in the user's home, even when the AppImage was launched elsewhere.
  return Option.map(config.t3Home, (home) =>
    home.startsWith("/") ? home : resolve(host.homeDirectory, home.replace(/^~(?:[\\/]|$)/u, "./")),
  );
}

function normalizeConfiguredBaseDir(t3Home: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(t3Home)) {
    return Option.none();
  }
  const trimmed = t3Home.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly joinPath: JoinPath;
  readonly t3Home: Option.Option<string>;
}): string {
  const configured = normalizeConfiguredBaseDir(input.t3Home);
  if (Option.isNone(configured)) return input.joinPath(input.homeDirectory, ".t3");
  const baseDir = configured.value;
  // Same rule as the server's resolveBaseDir, or the two would keep their state in different folders.
  if (baseDir === "~") return input.homeDirectory;
  if (baseDir.startsWith("~/") || baseDir.startsWith("~\\")) {
    return input.joinPath(input.homeDirectory, baseDir.slice(2));
  }
  return baseDir;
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
