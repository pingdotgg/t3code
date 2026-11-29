#!/usr/bin/env node
// Builds the catalog plugins_authoring_guide searches: replaceable component slots with their props
// and one real call site, plus the app modules host.modules.load exposes with their exports.
// Usage: node scripts/plugin-catalog.ts [--check]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync } from "oxc-parser";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const WEB_SRC = NodePath.join(ROOT, "apps/web/src");
const OUTPUT = NodePath.join(ROOT, "apps/server/src/plugins/authoringCatalog.json");
const MAX_SIGNATURE = 280;

// Keep in sync with the globs in apps/web/src/plugins/data.ts.
const MODULE_ROOTS = [
  { dir: NodePath.join(WEB_SRC, "state"), prefix: "state/", recursive: true },
  { dir: NodePath.join(WEB_SRC, "hooks"), prefix: "hooks/", recursive: true },
  { dir: NodePath.join(WEB_SRC, "lib"), prefix: "lib/", recursive: true },
  { dir: NodePath.join(ROOT, "packages/shared/src"), prefix: "@t3tools/shared/", recursive: false },
  {
    dir: NodePath.join(ROOT, "packages/client-runtime/src/state"),
    prefix: "@t3tools/client-runtime/state/",
    recursive: false,
  },
];

type Node = { type: string; start: number; end: number; [key: string]: any };

const isTest = (file: string) =>
  /\.(test|browser\.test)\.tsx?$/.test(file) || file.includes("/testUtils/");

function listFiles(dir: string, recursive: boolean, pattern: RegExp): string[] {
  if (!NodeFS.existsSync(dir)) return [];
  return NodeFS.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) return recursive ? listFiles(path, true, pattern) : [];
    return pattern.test(entry.name) && !isTest(path) ? [path] : [];
  });
}

const compact = (text: string) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_SIGNATURE ? `${flat.slice(0, MAX_SIGNATURE - 1)}…` : flat;
};

function parse(file: string) {
  const source = NodeFS.readFileSync(file, "utf8");
  const { program } = parseSync(file, source);
  return { source, body: program.body as Node[] };
}

const declaredName = (statement: Node): string | undefined => {
  const declaration = statement.type.startsWith("Export") ? statement.declaration : statement;
  if (!declaration) return undefined;
  if (declaration.type === "FunctionDeclaration") return declaration.id?.name;
  if (declaration.type === "VariableDeclaration") return declaration.declarations[0]?.id?.name;
  return undefined;
};

/** `(props: X) => …` or `function (props: X)`: the first parameter's source, which carries its type. */
function firstParameter(source: string, node: Node | undefined): string | undefined {
  let target = node;
  while (target?.type === "CallExpression") target = target.arguments.at(-1);
  const params: Node[] | undefined = target?.params;
  if (!params) return undefined;
  return params.length === 0 ? "{}" : compact(source.slice(params[0]!.start, params[0]!.end));
}

function functionSignature(source: string, name: string, fn: Node): string {
  const params = (fn.params as Node[])
    .map((param) => source.slice(param.start, param.end))
    .join(", ");
  const returns = fn.returnType ? source.slice(fn.returnType.start, fn.returnType.end) : "";
  return compact(`${name}(${params})${returns}`);
}

// Components: every definePluginComponent/definePluginFeature slot, its props and one call site.
const webFiles = listFiles(WEB_SRC, true, /\.tsx?$/);
const parsed = new Map(webFiles.map((file) => [file, parse(file)]));
const callSites = new Map<string, Array<{ file: string; site: string }>>();
for (const [file, { source }] of parsed) {
  for (const match of source.matchAll(/<([A-Z][A-Za-z0-9]*)(\s[^<>]*?)?\/?>/g)) {
    const [, name, attributes = ""] = match;
    if (!name) continue;
    const props = [...attributes.matchAll(/\s([a-zA-Z][\w-]*)=/g)].map((attribute) => attribute[1]);
    const sites = callSites.get(name) ?? [];
    if (sites.some((site) => site.file === file)) continue;
    sites.push({
      file,
      site: `${NodePath.relative(WEB_SRC, file)}: <${name}${props.length ? ` ${props.join(" ")}` : ""} />`,
    });
    callSites.set(name, sites);
  }
}

/** A call site that renders this component: an importer of its module first, then its own file. */
function usageOf(name: string, definingFile: string): string | undefined {
  const sites = callSites.get(name) ?? [];
  const moduleName = NodePath.basename(definingFile).replace(/\.tsx?$/, "");
  const importer = sites.find(
    ({ file }) =>
      file !== definingFile &&
      new RegExp(`from "[^"]*/${moduleName}"`).test(parsed.get(file)?.source ?? ""),
  );
  return (importer ?? sites.find(({ file }) => file === definingFile))?.site;
}

const components: Array<{
  slot: string;
  name: string;
  module: string;
  props: string;
  usage?: string;
}> = [];
for (const [file, { source, body }] of parsed) {
  const declarations = new Map(
    body.flatMap((statement) => {
      const name = declaredName(statement);
      return name ? [[name, statement]] : [];
    }),
  );
  for (const statement of body) {
    const declaration = statement.type.startsWith("Export") ? statement.declaration : statement;
    const declarator =
      declaration?.type === "VariableDeclaration" ? declaration.declarations[0] : undefined;
    const call = declarator?.init;
    if (
      call?.type !== "CallExpression" ||
      !/^definePlugin(Component|Feature)$/.test(call.callee?.name)
    )
      continue;
    const [slotArgument, original] = call.arguments as Node[];
    if (slotArgument?.type !== "Literal" || typeof slotArgument.value !== "string") continue;
    const name: string = declarator.id.name;
    let originalNode: Node | undefined = original;
    if (original?.type === "Identifier") {
      const originalStatement = declarations.get(original.name);
      const originalDeclaration = originalStatement?.type.startsWith("Export")
        ? originalStatement.declaration
        : originalStatement;
      originalNode =
        originalDeclaration?.type === "VariableDeclaration"
          ? originalDeclaration.declarations[0]?.init
          : originalDeclaration;
    }
    const usage = usageOf(name, file);
    components.push({
      slot: slotArgument.value,
      name,
      module: NodePath.relative(WEB_SRC, file).replace(/\.tsx?$/, ""),
      props: firstParameter(source, originalNode) ?? "unknown",
      ...(usage ? { usage } : {}),
    });
  }
}

// Modules: the value exports host.modules.load returns, with a call signature when it is a function.
const modules = MODULE_ROOTS.flatMap(({ dir, prefix, recursive }) =>
  listFiles(dir, recursive, /\.ts$/).map((file) => {
    const { source, body } = parse(file);
    const exports = body.flatMap((statement) => {
      if (statement.type !== "ExportNamedDeclaration" || !statement.declaration) return [];
      const declaration = statement.declaration;
      if (declaration.type === "FunctionDeclaration" && declaration.id)
        return [
          {
            name: declaration.id.name,
            signature: functionSignature(source, declaration.id.name, declaration),
          },
        ];
      if (declaration.type !== "VariableDeclaration") return [];
      return (declaration.declarations as Node[]).flatMap((declarator) => {
        const name: string | undefined = declarator.id?.name;
        if (!name) return [];
        const init = declarator.init;
        const signature =
          init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression")
            ? functionSignature(source, name, init)
            : declarator.id.typeAnnotation
              ? compact(
                  `${name}${source.slice(declarator.id.typeAnnotation.start, declarator.id.typeAnnotation.end)}`,
                )
              : name;
        return [{ name, signature }];
      });
    });
    return { id: prefix + NodePath.relative(dir, file).replace(/\.ts$/, ""), exports };
  }),
).filter((module) => module.exports.length > 0);

const byKey =
  <T>(key: (value: T) => string) =>
  (a: T, b: T) =>
    key(a).localeCompare(key(b));
const catalog = {
  components: components.toSorted(byKey((component) => component.slot)),
  modules: modules.toSorted(byKey((module) => module.id)),
};
const text = `${JSON.stringify(catalog)}\n`;

if (process.argv.includes("--check")) {
  const current = NodeFS.existsSync(OUTPUT) ? NodeFS.readFileSync(OUTPUT, "utf8") : "";
  if (current !== text) {
    console.error("The plugin authoring catalog is stale. Run `node scripts/plugin-catalog.ts`.");
    process.exit(1);
  }
  console.log("Plugin authoring catalog is current.");
} else {
  NodeFS.writeFileSync(OUTPUT, text);
  console.log(
    `Wrote ${catalog.components.length} components and ${catalog.modules.length} modules (${(text.length / 1024).toFixed(0)} KiB).`,
  );
}
