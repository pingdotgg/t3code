// @effect-diagnostics-next-line nodeBuiltinImport:off -- Pack replaces the source loader with embedded files.
import * as NodeFSP from "node:fs/promises";

export function readEntry(pluginId: string, entrypoint: string): Promise<string> {
  return NodeFSP.readFile(
    new URL(`../../../../plugins/${pluginId}/${entrypoint}`, import.meta.url),
    "utf8",
  );
}
