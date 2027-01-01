import { defineRule, type ESTree } from "@oxlint/plugins";

interface RuleOptions {
  readonly packages?: ReadonlyArray<string>;
}

const DEFAULT_HEAVY_PACKAGES: ReadonlyArray<string> = [
  "mermaid",
  "three",
  "pdfjs-dist",
  "emojibase-data",
  "shiki",
  "@pierre/diffs",
  "sql.js",
  "cytoscape",
  "xlsx",
  "@betteroffice/docx",
  "@betteroffice/pptx",
  "@betteroffice/xlsx",
  "@betteroffice/fonts",
  "@betteroffice/fonts-cjk",
  "heic-to",
  "tiff",
  "katex",
  "speech-rule-engine",
  "jszip",
];

const stripQuery = (specifier: string): string => {
  const queryIndex = specifier.indexOf("?");
  return queryIndex === -1 ? specifier : specifier.slice(0, queryIndex);
};

const matchHeavyPackage = (
  specifier: string,
  packages: ReadonlyArray<string>,
): string | undefined => {
  const clean = stripQuery(specifier);
  return packages.find((pkg) => clean === pkg || clean.startsWith(`${pkg}/`));
};

const isTypeOnlyImport = (node: ESTree.ImportDeclaration): boolean => {
  if (node.importKind === "type") return true;
  if (node.specifiers.length === 0) return false;
  return node.specifiers.every(
    (specifier) => specifier.type === "ImportSpecifier" && specifier.importKind === "type",
  );
};

const isTypeOnlyNamedExport = (node: ESTree.ExportNamedDeclaration): boolean => {
  if (node.exportKind === "type") return true;
  if (node.specifiers.length === 0) return false;
  return node.specifiers.every((specifier) => specifier.exportKind === "type");
};

const formatMessage = (pkg: string) =>
  `Avoid static top-level import of heavy package "${pkg}" in an eager boot/shell module; load it behind a dynamic import() boundary or move it into a lazy chunk.`;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow static top-level runtime imports of heavy optional libraries inside eager boot, route, and shell modules.",
    },
    schema: [
      {
        type: "object",
        properties: {
          packages: {
            type: "array",
            items: { type: "string" },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const rawOptions = (context.options[0] ?? {}) as RuleOptions;
    const packages = rawOptions.packages ?? DEFAULT_HEAVY_PACKAGES;

    return {
      ImportDeclaration(node) {
        if (isTypeOnlyImport(node)) return;
        const matched = matchHeavyPackage(node.source.value, packages);
        if (!matched) return;
        context.report({
          node: node.source,
          message: formatMessage(matched),
        });
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        const matched = matchHeavyPackage(node.source.value, packages);
        if (!matched) return;
        context.report({
          node: node.source,
          message: formatMessage(matched),
        });
      },
      ExportNamedDeclaration(node) {
        if (!node.source || isTypeOnlyNamedExport(node)) return;
        const matched = matchHeavyPackage(node.source.value, packages);
        if (!matched) return;
        context.report({
          node: node.source,
          message: formatMessage(matched),
        });
      },
    };
  },
});
