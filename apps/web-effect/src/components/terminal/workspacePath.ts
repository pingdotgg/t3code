import { parseFileUrlHref, splitFilePathPosition } from "@t3tools/shared/fileLinks";
import { isAbsolutePath, isNetworkPath } from "@t3tools/shared/path";
import { resolveTerminalLinkTarget } from "@t3tools/terminal-ghostty/links";

/** A path activated in terminal output as the file panel opens it: workspace-relative inside `cwd`. */
export function workspacePathFor(path: string, cwd: string): string {
  const root = cwd.replace(/\/+$/u, "");
  if (root.length > 0 && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path.replace(/^\.\//u, "");
}

/**
 * apps/web's terminal path target: the host path a link names, and its line. `null` for a
 * target the server must not be asked about: relative to nothing, or a network share, whose
 * stat would leak the Windows user's NTLM credentials to its host.
 */
export function terminalPathTarget(
  text: string,
  cwd: string,
  homeDirectory?: string,
): { readonly path: string; readonly line: number } | null {
  const target = resolveTerminalLinkTarget(text, cwd, undefined, homeDirectory);
  const uri = parseFileUrlHref(target);
  const position = uri
    ? splitFilePathPosition(safeDecode(uri.path), uri.hash)
    : splitFilePathPosition(target);
  const path = position.path;
  if (!(isAbsolutePath(path) || path.startsWith("~/")) || isNetworkPath(path)) return null;
  if (path.length > 512) return null;
  return { path, line: position.line ?? 0 };
}

const safeDecode = (value: string) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};
