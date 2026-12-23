// oxlint-disable effecttsgo/node-builtin-import -- Effect's realPath keeps the requested letter case.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { isNetworkPath } from "@t3tools/shared/path";

const MAX_FILE_NAME_BYTES = 255;

/** One path segment this OS accepts. A remote environment chose the name, so it is untrusted. */
export function copiedFileName(name: string, platform: NodeJS.Platform): string {
  const windows = platform === "win32";
  const safe = windows
    ? name
        .replace(/[<>:"/\\|?*\p{Cc}]/gu, "_")
        .replace(/^(?=(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$))/i, "_")
    : name.replace(/[/\0]/g, "_");
  const extension = /\.[^.]{1,32}$/.exec(safe)?.[0] ?? "";
  const stem = Array.from(safe.slice(0, safe.length - extension.length));
  while (Buffer.byteLength(stem.join("") + extension) > MAX_FILE_NAME_BYTES) stem.pop();
  const short = stem.join("") + extension;
  // Windows drops trailing dots and spaces when it creates the file.
  const final = windows ? short.replace(/[. ]+$/, "") : short;
  return /^\.{0,2}$/.test(final) ? "file" : final;
}

/**
 * The real path of a regular file on this computer, or null to leave the request to the
 * environment's server. T3's own state (secrets, databases) goes there because it refuses some.
 */
export async function hostFileOutsideState(
  requested: string,
  stateDir: string,
): Promise<string | null> {
  // Resolving a network path makes Windows sign in to its host; the server decides on those.
  if (!NodePath.isAbsolute(requested) || isNetworkPath(requested)) return null;
  try {
    const [file, state] = await Promise.all([
      NodeFSP.realpath(requested),
      NodeFSP.realpath(stateDir),
    ]);
    const isState = file.startsWith(state + NodePath.sep);
    return !isState && (await NodeFSP.stat(file)).isFile() ? file : null;
  } catch {
    return null;
  }
}
