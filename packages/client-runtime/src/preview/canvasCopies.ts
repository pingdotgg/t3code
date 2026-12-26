import { type CanvasVisual, pageFilePath } from "@t3tools/client-runtime/preview/canvas-rows";

/** How many names a copy tries before it gives up. */
const COPY_NAME_TRIES = 30;

/**
 * The names a copy of a file may take, in order: `-v2`, `-v3` and on after its name, or the next
 * version when it is a version already. Numbered names such as `banner-01` stay as they are.
 */
export function copyPaths(path: string, count = COPY_NAME_TRIES): ReadonlyArray<string> {
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const folder = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  const version = /^(.*)-v(\d+)$/i.exec(base);
  const stem = version ? version[1]! : base;
  const first = version ? Number(version[2]) + 1 : 2;
  return Array.from(
    { length: count },
    (_, index) => `${folder}${stem}-v${first + index}${extension}`,
  );
}

/**
 * A file's path from a project's folder, its parts joined by `/`, or null when it is not inside
 * it. Windows paths count too, their drive and folders in any case.
 */
export function projectRelativePath(path: string, root: string): string | null {
  const folder = root.replaceAll("\\", "/").replace(/\/+$/, "");
  const file = path.replaceAll("\\", "/");
  const windows = /^[a-z]:\//i.test(folder);
  const inside = windows
    ? file.toLowerCase().startsWith(`${folder.toLowerCase()}/`)
    : file.startsWith(`${folder}/`);
  if (!inside) return null;
  const relative = file.slice(folder.length + 1);
  // A path that steps back out of the folder is not in it, however it starts.
  return relative.split("/").some((part) => part === "" || part === "." || part === "..")
    ? null
    : relative;
}

/** The page file a frame can be duplicated from: one inside the project. */
export function duplicablePath(visual: CanvasVisual, workspaceRoot: string | null): string | null {
  const path = pageFilePath(visual);
  if (path === null || workspaceRoot === null) return null;
  return projectRelativePath(path, workspaceRoot) === null ? null : path;
}
