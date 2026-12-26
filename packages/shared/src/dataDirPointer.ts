// oxlint-disable effecttsgo/node-builtin-import -- sync pointer lookup runs before Effect runtime in desktop and CLI startup
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export const DATA_DIR_POINTER_FILE = "data-dir.json";

export type DataDirSource = "flag" | "env" | "pointer" | "default";

export interface SavedDataDirPointer {
  readonly baseDir: string;
  readonly updatedAt: string;
}

export function dataDirPointerPath(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".t3", DATA_DIR_POINTER_FILE);
}

/** Reads the persisted custom baseDir from `~/.t3/data-dir.json`, or null if unset/invalid. */
export function readSavedDataDirPointer(homeDirectory: string): string | null {
  const pointerPath = dataDirPointerPath(homeDirectory);
  try {
    const raw = NodeFS.readFileSync(pointerPath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const candidate = (parsed as { readonly baseDir?: unknown }).baseDir;
    if (typeof candidate !== "string") return null;
    const trimmed = candidate.trim();
    if (trimmed.length === 0 || !NodePath.isAbsolute(trimmed)) return null;
    return NodePath.resolve(trimmed);
  } catch {
    return null;
  }
}

export function writeSavedDataDirPointer(
  homeDirectory: string,
  baseDir: string | null,
  // oxlint-disable-next-line effecttsgo/global-date -- synchronous helper used outside Effect runtime
  nowIso = new Date().toISOString(),
): string | null {
  const defaultBaseDir = NodePath.resolve(NodePath.join(homeDirectory, ".t3"));
  const pointerPath = dataDirPointerPath(homeDirectory);
  const normalized =
    baseDir !== null && baseDir.trim().length > 0 ? NodePath.resolve(baseDir.trim()) : null;

  if (normalized === null || normalized === defaultBaseDir) {
    try {
      NodeFS.rmSync(pointerPath, { force: true });
    } catch {
      // Ignore if already absent.
    }
    return null;
  }

  NodeFS.mkdirSync(NodePath.dirname(pointerPath), { recursive: true, mode: 0o700 });
  const payload: SavedDataDirPointer = {
    baseDir: normalized,
    updatedAt: nowIso,
  };
  const tmpPath = `${pointerPath}.${process.pid}.tmp`;
  NodeFS.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  NodeFS.renameSync(tmpPath, pointerPath);
  return normalized;
}

export function resolveEffectiveBaseDir(input: {
  readonly homeDirectory: string;
  readonly explicitBaseDir?: string | null | undefined;
  readonly envT3Home?: string | null | undefined;
}): {
  readonly baseDir: string;
  readonly source: DataDirSource;
  readonly defaultBaseDir: string;
  readonly pointerBaseDir: string | null;
} {
  const defaultBaseDir = NodePath.resolve(NodePath.join(input.homeDirectory, ".t3"));
  const pointerBaseDir = readSavedDataDirPointer(input.homeDirectory);

  const explicit = input.explicitBaseDir?.trim();
  if (explicit && explicit.length > 0) {
    return {
      baseDir: NodePath.resolve(
        explicit === "~"
          ? input.homeDirectory
          : explicit.startsWith("~/") || explicit.startsWith("~\\")
            ? NodePath.join(input.homeDirectory, explicit.slice(2))
            : explicit,
      ),
      source: "flag",
      defaultBaseDir,
      pointerBaseDir,
    };
  }

  const envHome = input.envT3Home?.trim();
  if (envHome && envHome.length > 0) {
    return {
      baseDir: NodePath.resolve(
        envHome === "~"
          ? input.homeDirectory
          : envHome.startsWith("~/") || envHome.startsWith("~\\")
            ? NodePath.join(input.homeDirectory, envHome.slice(2))
            : envHome,
      ),
      source: "env",
      defaultBaseDir,
      pointerBaseDir,
    };
  }

  if (pointerBaseDir !== null && pointerBaseDir !== defaultBaseDir) {
    return {
      baseDir: pointerBaseDir,
      source: "pointer",
      defaultBaseDir,
      pointerBaseDir,
    };
  }

  return {
    baseDir: defaultBaseDir,
    source: "default",
    defaultBaseDir,
    pointerBaseDir,
  };
}
