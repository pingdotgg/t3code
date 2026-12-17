// oxlint-disable effecttsgo/node-builtin-import -- Rsbuild plugins run before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { logger, type RsbuildPlugin } from "@rsbuild/core";
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

const URL_QUERY = /[?&]url(?:&|=|$)/;
const PDFJS_WASM_DIR = /[/\\]pdfjs-dist[/\\]wasm[/\\]/;

// Rsbuild's JS rule skips node_modules JS and has no `?url` branch, and `?url` only covers its
// known asset extensions. PDF.js and heic-to JS, speech rule JSON, wasm and .glb need rules.
export function pluginQueryImports(): RsbuildPlugin {
  return {
    name: "t3code:query-imports",
    setup(api) {
      api.modifyBundlerChain((chain, { CHAIN_ID }) => {
        chain.module
          .rule(CHAIN_ID.RULE.JS)
          .oneOf("js-url")
          .before(CHAIN_ID.ONE_OF.JS_MAIN)
          .resourceQuery(URL_QUERY)
          .type("asset/resource");
        chain.module
          .rule("node-modules-js-url")
          .test(/\.[cm]?js$/)
          .include.add(/[\\/]node_modules[\\/]/)
          .end()
          .exclude.add(PDFJS_WASM_DIR)
          .end()
          .resourceQuery(URL_QUERY)
          .type("asset/resource");
        chain.module
          .rule("non-asset-url")
          .test(/\.(?:json|wasm|glb|bcmap|pfb)$|[/\\]pdfjs-dist[/\\]standard_fonts[/\\]/)
          .exclude.add(PDFJS_WASM_DIR)
          .end()
          .resourceQuery(URL_QUERY)
          .type("asset/resource");
        // PDF.js resolves decoder modules and ICC data relative to wasmUrl, so they keep their
        // names in one directory. Merged generator options lose to output.filename.
        chain.module
          .rule("pdfjs-wasm-dir")
          .test(PDFJS_WASM_DIR)
          .resourceQuery(URL_QUERY)
          .type("asset/resource")
          .set("generator", { filename: `assets/pdfjs-${pdfjsPkg.version}/[name][ext]` });
      });
    },
  };
}

// Rspack's import.meta.glob does not walk pnpm's symlinked node_modules/pdfjs-dist, so the
// PDF.js globs come back empty. Point the patterns and the lookup keys at the real directory.
const PDFJS_GLOB_PREFIX = "../../../node_modules/pdfjs-dist/";
export function pluginPdfjsGlobRealPath(root: string): RsbuildPlugin {
  return {
    name: "t3code:pdfjs-glob-real-path",
    setup(api) {
      api.transform(
        { test: /[/\\]src[/\\]components[/\\]files[/\\]pdfDocument\.ts$/ },
        ({ code, resourcePath }) => {
          if (!code.includes(PDFJS_GLOB_PREFIX)) {
            throw new Error("pdfDocument.ts no longer globs pdfjs-dist");
          }
          const realDir = NodeFS.realpathSync(NodePath.join(root, "node_modules/pdfjs-dist"));
          const relative = NodePath.relative(NodePath.dirname(resourcePath), realDir);
          return code.replaceAll(PDFJS_GLOB_PREFIX, `${relative.replaceAll("\\", "/")}/`);
        },
      );
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;
export function pluginWholeCjkFontsOnly(): RsbuildPlugin {
  return {
    name: "t3code:whole-cjk-fonts-only",
    setup(api) {
      api.transform(
        { test: /[/\\]@betteroffice[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/ },
        ({ code }) => {
          const stripped = code.replace(CJK_SLICE_ENTRY, "");
          if (stripped === code) logger.warn("found no CJK font slice entries to drop");
          return stripped;
        },
      );
    },
  };
}
