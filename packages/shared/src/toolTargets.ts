import type { OrchestrationV2FileChangeDetail } from "@t3tools/contracts/orchestrationV2";
import { parseFileUrlHref } from "./fileLinks.ts";
import { isWindowsDrivePath } from "./path.ts";

// Only call for a path field. A bare file name is indistinguishable from a tool name or query.
export function localToolPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let path = value.trim();
  if (!path || /[\0\r\n]/.test(path)) return undefined;
  if (/^file:\//i.test(path)) {
    const file = parseFileUrlHref(path);
    if (!file || /%2f|%5c/i.test(file.path)) return undefined;
    try {
      path = decodeURIComponent(file.path);
      if (/[\0\r\n]/.test(path) || path !== path.trim()) return undefined;
    } catch {
      return undefined;
    }
  } else if (
    /^[a-z][a-z\d+.-]*:/i.test(path) &&
    (!isWindowsDrivePath(path) || path.startsWith("://", 1))
  ) {
    return undefined;
  }
  return path;
}

// Read only a complete target list. A Move to header belongs to the immediately preceding update.
export function parsePatchTargets(
  patchText: unknown,
): OrchestrationV2FileChangeDetail[] | undefined {
  if (typeof patchText !== "string") return undefined;
  const lines = patchText.trim().split(/\r?\n/);
  if (lines[0] !== "*** Begin Patch" || lines.at(-1) !== "*** End Patch") return undefined;
  const targets: OrchestrationV2FileChangeDetail[] = [];
  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i]!;
    if (!line) continue;
    const header = /^\*\*\* (Add|Delete|Update) File:(.*)$/.exec(line);
    if (!header) {
      if (!targets.length || (!/^(?:[-+ ]|@@)/.test(line) && line !== "*** End of File")) {
        return undefined;
      }
      continue;
    }
    const path = localToolPath(header[2]);
    if (!path) return undefined;
    const next = lines[i + 1]!;
    if (header[1] === "Update" && next.startsWith("*** Move to:")) {
      const destination = localToolPath(next.slice("*** Move to:".length));
      if (!destination) return undefined;
      targets.push({ operation: "move", path: destination, oldPath: path });
      i++;
    } else {
      targets.push({ operation: header[1]!.toLowerCase(), path });
    }
  }
  return targets.length ? targets : undefined;
}
