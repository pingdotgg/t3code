// oxlint-disable effecttsgo/node-builtin-import -- a Vite plugin, which runs outside any Effect runtime
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import type { Plugin, Rolldown } from "vite-plus";

const brotliCompress = NodeUtil.promisify(NodeZlib.brotliCompress);

/**
 * The server can only afford quick compression per request. Files every first visit downloads are
 * compressed once here at Brotli's best level, which takes seconds, and served as they are.
 */
export function prebuiltBrotliPlugin(
  coldLoadChunks: (bundle: Rolldown.OutputBundle) => ReadonlySet<string>,
): Plugin {
  return {
    name: "t3code:prebuilt-brotli",
    apply: "build",
    async writeBundle({ dir }, bundle) {
      if (dir === undefined) return;
      const chunks = coldLoadChunks(bundle);
      const files = new Set(chunks);
      for (const fileName of chunks) {
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") continue;
        for (const css of chunk.viteMetadata?.importedCss ?? []) files.add(css);
      }
      await Promise.all(
        Array.from(files, async (fileName) => {
          const file = NodePath.join(dir, fileName);
          const data = await NodeFSP.readFile(file);
          const encoded = await brotliCompress(data, {
            params: {
              [NodeZlib.constants.BROTLI_PARAM_MODE]: NodeZlib.constants.BROTLI_MODE_TEXT,
              [NodeZlib.constants.BROTLI_PARAM_LGWIN]: 24,
              [NodeZlib.constants.BROTLI_PARAM_SIZE_HINT]: data.byteLength,
            },
          });
          await NodeFSP.writeFile(`${file}.br`, encoded);
        }),
      );
    },
  };
}
