// oxlint-disable effecttsgo/node-builtin-import -- Node-API add-ons need a runtime require.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";

type WindowsHandleMatchesPath = (fd: number, namespacedPath: string) => boolean;

function loadHandlePathMatcher(): WindowsHandleMatchesPath {
  const load = NodeModule.createRequire(NodeSea.isSea() ? process.execPath : import.meta.url);
  const native = load("./windows-media-path.node") as {
    readonly windowsHandleMatchesPath?: WindowsHandleMatchesPath;
  };
  if (typeof native.windowsHandleMatchesPath !== "function") {
    throw new Error("The Windows media path add-on does not export a handle path matcher.");
  }
  return native.windowsHandleMatchesPath;
}

let matchHandlePath: WindowsHandleMatchesPath | undefined;

export function windowsHandleMatchesPath(fd: number, canonicalPath: string): boolean {
  return (matchHandlePath ??= loadHandlePathMatcher())(
    fd,
    NodePath.win32.toNamespacedPath(canonicalPath),
  );
}
