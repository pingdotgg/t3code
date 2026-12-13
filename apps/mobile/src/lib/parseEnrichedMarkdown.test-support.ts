import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export interface EnrichedMarkdownAstNode {
  type: string;
  content?: string;
  attributes?: Record<string, string>;
  children?: EnrichedMarkdownAstNode[];
}

const require = NodeModule.createRequire(import.meta.url);
// Upstream v1.2+ restricts package exports to the public entry; tests resolve the web WASM parser from package root.
const parserModuleUrl = NodeURL.pathToFileURL(
  NodePath.join(
    NodePath.dirname(require.resolve("react-native-enriched-markdown/package.json")),
    "lib/module/web/parseMarkdown.js",
  ),
).href;

let parserModulePromise: Promise<{
  parseMarkdown: (
    markdown: string,
    flags?: Record<string, boolean>,
  ) => Promise<EnrichedMarkdownAstNode>;
}> | null = null;

export async function parseEnrichedMarkdown(
  markdown: string,
  flags?: Record<string, boolean>,
): Promise<EnrichedMarkdownAstNode> {
  parserModulePromise ??= import(parserModuleUrl);
  return (await parserModulePromise).parseMarkdown(markdown, flags);
}
