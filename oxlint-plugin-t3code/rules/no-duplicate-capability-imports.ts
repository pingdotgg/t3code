import { defineRule, type ESTree } from "@oxlint/plugins";

interface BannedPackageEntry {
  readonly package: string;
  readonly canonical: string;
  readonly allowedFiles?: ReadonlyArray<string>;
}

interface RuleOptions {
  readonly bannedNamespaceImports?: ReadonlyArray<string>;
  readonly namespaceAllowedFiles?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly bannedPackages?: ReadonlyArray<BannedPackageEntry>;
  readonly extraBannedPackages?: ReadonlyArray<BannedPackageEntry>;
}

const DEFAULT_BANNED_NAMESPACE_IMPORTS: ReadonlyArray<string> = ["lucide-react"];

const DEFAULT_BANNED_PACKAGES: ReadonlyArray<BannedPackageEntry> = [
  { package: "lodash", canonical: "native JS/TS utilities or Effect collections" },
  { package: "lodash-es", canonical: "native JS/TS utilities or Effect collections" },
  { package: "underscore", canonical: "native JS/TS utilities" },
  { package: "ramda", canonical: "native JS/TS utilities or Effect" },
  { package: "moment", canonical: "date-fns or Intl.DateTimeFormat" },
  { package: "moment-timezone", canonical: "date-fns + @date-fns/tz or Intl.DateTimeFormat" },
  { package: "dayjs", canonical: "date-fns" },
  { package: "luxon", canonical: "date-fns" },
  { package: "react-beautiful-dnd", canonical: "@dnd-kit/*" },
  { package: "@hello-pangea/dnd", canonical: "@dnd-kit/*" },
  { package: "react-dnd", canonical: "@dnd-kit/*" },
  { package: "sortablejs", canonical: "@dnd-kit/*" },
  { package: "@atlaskit/pragmatic-drag-and-drop", canonical: "@dnd-kit/*" },
  { package: "diff-match-patch", canonical: "@pierre/diffs" },
  { package: "fast-diff", canonical: "@pierre/diffs" },
  { package: "jsdiff", canonical: "@pierre/diffs" },
  { package: "react-diff-viewer", canonical: "@pierre/diffs" },
  { package: "react-diff-viewer-continued", canonical: "@pierre/diffs" },
  { package: "adm-zip", canonical: "jszip" },
  { package: "fflate", canonical: "jszip" },
  { package: "uzip", canonical: "jszip" },
  { package: "xml2js", canonical: "fast-xml-parser" },
  { package: "xml-js", canonical: "fast-xml-parser" },
  { package: "@xmldom/xmldom", canonical: "fast-xml-parser" },
  { package: "sax", canonical: "fast-xml-parser" },
  { package: "txml", canonical: "fast-xml-parser" },
  { package: "marked", canonical: "pele" },
  { package: "markdown-it", canonical: "pele" },
  { package: "showdown", canonical: "pele" },
  { package: "react-markdown", canonical: "pele" },
  { package: "slate", canonical: "@tiptap/*" },
  { package: "lexical", canonical: "@tiptap/*" },
  { package: "quill", canonical: "@tiptap/*" },
  { package: "draft-js", canonical: "@tiptap/*" },
];

const stripQuery = (specifier: string): string => {
  const queryIndex = specifier.indexOf("?");
  return queryIndex === -1 ? specifier : specifier.slice(0, queryIndex);
};

const matchesPackage = (specifier: string, pkg: string): boolean => {
  const clean = stripQuery(specifier);
  return clean === pkg || clean.startsWith(`${pkg}/`);
};

const normalizePath = (filepath: string): string => filepath.replaceAll("\\", "/");

const isAllowedFile = (
  filename: string,
  allowedFiles: ReadonlyArray<string> | undefined,
): boolean => {
  if (!allowedFiles || allowedFiles.length === 0) return false;
  const normalized = normalizePath(filename);
  return allowedFiles.some((allowed) => {
    const clean = normalizePath(allowed);
    return normalized === clean || normalized.endsWith(`/${clean}`);
  });
};

const getStringLiteral = (node: ESTree.Node | null | undefined): string | null => {
  if (!node || node.type !== "Literal" || typeof node.value !== "string") return null;
  return node.value;
};

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow banned, superseded, or duplicate-capability library imports and non-tree-shaken barrel/namespace imports.",
    },
    schema: [
      {
        type: "object",
        properties: {
          bannedNamespaceImports: {
            type: "array",
            items: { type: "string" },
          },
          namespaceAllowedFiles: {
            type: "object",
            additionalProperties: {
              type: "array",
              items: { type: "string" },
            },
          },
          bannedPackages: {
            type: "array",
            items: {
              type: "object",
              properties: {
                package: { type: "string" },
                canonical: { type: "string" },
                allowedFiles: { type: "array", items: { type: "string" } },
              },
              required: ["package", "canonical"],
              additionalProperties: false,
            },
          },
          extraBannedPackages: {
            type: "array",
            items: {
              type: "object",
              properties: {
                package: { type: "string" },
                canonical: { type: "string" },
                allowedFiles: { type: "array", items: { type: "string" } },
              },
              required: ["package", "canonical"],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const rawOptions = (context.options[0] ?? {}) as RuleOptions;
    const bannedNamespaceImports =
      rawOptions.bannedNamespaceImports ?? DEFAULT_BANNED_NAMESPACE_IMPORTS;
    const namespaceAllowedFiles = rawOptions.namespaceAllowedFiles ?? {};
    const bannedPackages = [
      ...(rawOptions.bannedPackages ?? DEFAULT_BANNED_PACKAGES),
      ...(rawOptions.extraBannedPackages ?? []),
    ];

    const findBannedPackage = (source: string): BannedPackageEntry | undefined =>
      bannedPackages.find((entry) => matchesPackage(source, entry.package));

    const checkBannedPackage = (node: ESTree.Node, source: string) => {
      const entry = findBannedPackage(source);
      if (!entry) return;
      if (isAllowedFile(context.filename, entry.allowedFiles)) return;
      context.report({
        node,
        message: `Avoid importing "${entry.package}" (superseded or duplicate capability). Use ${entry.canonical} instead.`,
      });
    };

    const checkNamespacePackage = (node: ESTree.Node, source: string, label: string) => {
      const clean = stripQuery(source);
      if (!bannedNamespaceImports.includes(clean)) return;
      if (isAllowedFile(context.filename, namespaceAllowedFiles[clean])) return;
      context.report({
        node,
        message: `Avoid ${label} from "${clean}"; it pulls the entire package into the bundle and defeats tree-shaking. Import explicit named symbols instead.`,
      });
    };

    return {
      ImportDeclaration(node) {
        const source = node.source.value;
        checkBannedPackage(node.source, source);
        if (node.importKind === "type") return;
        for (const specifier of node.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            checkNamespacePackage(specifier, source, "namespace imports (`import * as ...`)");
          } else if (specifier.type === "ImportDefaultSpecifier") {
            checkNamespacePackage(specifier, source, "default barrel imports");
          }
        }
      },
      ExportAllDeclaration(node) {
        const source = node.source.value;
        checkBannedPackage(node.source, source);
        if (node.exportKind === "type") return;
        checkNamespacePackage(node, source, "wildcard re-exports (`export * from ...`)");
      },
      ExportNamedDeclaration(node) {
        if (!node.source) return;
        checkBannedPackage(node.source, node.source.value);
      },
      ImportExpression(node) {
        const source = getStringLiteral(node.source);
        if (source === null) return;
        checkBannedPackage(node.source, source);
        checkNamespacePackage(node.source, source, "dynamic barrel imports");
      },
    };
  },
});
