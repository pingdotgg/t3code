// oxlint-disable effecttsgo/node-builtin-import -- One stat per copied path, beside Electron's promise APIs.
import * as NodeFSP from "node:fs/promises";
import * as NodeURL from "node:url";

import { clipboard, type WebContents } from "electron";

const URI_LIST = "text/uri-list";

async function readCopiedPaths(): Promise<string[]> {
  if (!(await clipboard.has(URI_LIST))) return [];
  const item = (await clipboard.read()).find(({ types }) => types.includes(URI_LIST));
  if (!item) return [];
  const list = await (await item.getType(URI_LIST)).text();
  return list.split(/\r?\n/).flatMap((uri) => {
    try {
      return [NodeURL.fileURLToPath(uri)];
    } catch {
      // A web link, a comment, or a file on another host.
      return [];
    }
  });
}

const isDirectory = (path: string) =>
  NodeFSP.stat(path).then(
    (stats) => stats.isDirectory(),
    () => false,
  );

// A page takes one debugger at a time.
let filling: Promise<unknown> = Promise.resolve();

/**
 * Puts the copied files in the page's file input `inputId`, and says which of them are folders.
 * Only the browser side can make a `File` that has a path, and the debugger protocol is the one
 * way to ask for it that does not make the page wait for the app that owns the clipboard.
 */
export async function takeClipboardFiles(
  contents: WebContents,
  inputId: string,
): Promise<readonly boolean[]> {
  const files = await readCopiedPaths();
  if (files.length === 0) return [];
  const folders = await Promise.all(files.map(isDirectory));
  const fill = async () => {
    contents.debugger.attach();
    try {
      const { result } = await contents.debugger.sendCommand("Runtime.evaluate", {
        expression: `document.getElementById(${JSON.stringify(inputId)})`,
      });
      await contents.debugger.sendCommand("DOM.setFileInputFiles", {
        files,
        objectId: result.objectId,
      });
    } finally {
      contents.debugger.detach();
    }
  };
  const filled = filling.then(fill);
  filling = filled.catch(() => undefined);
  await filled;
  return folders;
}
