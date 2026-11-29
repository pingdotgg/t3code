#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot generator and CI check; synchronous Node APIs keep it small.
// Builds the catalog plugins_authoring_guide searches: replaceable component slots with their props
// and one real call site, plus the app modules host.modules.load exposes with their exports. Also
// writes the module ids host.modules.ids() returns without loading the modules.
// Usage: node scripts/plugin-catalog.ts [--check]
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { parseSync } from "oxc-parser";
import { format } from "vite-plus/fmt";

const ROOT = NodePath.resolve(import.meta.dirname, "..");
const WEB_SRC = NodePath.join(ROOT, "apps/web/src");
const PLUGINS_SRC = NodePath.join(WEB_SRC, "plugins");
const OUTPUT = NodePath.join(ROOT, "apps/server/src/plugins/authoringCatalog.json");
const IDS_OUTPUT = NodePath.join(PLUGINS_SRC, "appModuleIds.json");
const MAX_SIGNATURE = 200;
const MAX_USAGE = 200;

// The ids appModules.ts gives its globbed files.
const MODULE_PREFIXES = [
  { dir: NodePath.join(ROOT, "packages/shared/src/"), prefix: "@t3tools/shared/" },
  { dir: NodePath.join(ROOT, "packages/client-runtime/src/"), prefix: "@t3tools/client-runtime/" },
  { dir: `${WEB_SRC}/`, prefix: "" },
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

const truncate = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/** One line without comments: agents need the types, and the source is a module path away. */
const compact = (text: string) =>
  truncate(
    text
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|\s)\/\/[^\n]*/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    MAX_SIGNATURE,
  );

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

/** `(props: X) => …` or `function ({ a }: X)`: the first parameter's type, else its source. */
function firstParameter(source: string, node: Node | undefined): string | undefined {
  let target = node;
  while (target?.type === "CallExpression") target = target.arguments.at(-1);
  const params: Node[] | undefined = target?.params;
  if (!params) return undefined;
  if (params.length === 0) return "{}";
  const param = params[0]!.type === "AssignmentPattern" ? params[0]!.left : params[0]!;
  const shown: Node = param.typeAnnotation?.typeAnnotation ?? param;
  return compact(source.slice(shown.start, shown.end));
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
  if (importer) return truncate(importer.site, MAX_USAGE);
  // In its own module the path is the catalog key already.
  const own = sites.find(({ file }) => file === definingFile)?.site;
  return own && truncate(own.slice(own.indexOf(": ") + 2), MAX_USAGE);
}

// By module, then by component name for its `component:<module>/<Name>` slot or by the full slot.
// Slots start lowercase, so a capitalized key is always a name.
const components: Record<string, Record<string, [props: string, usage?: string]>> = {};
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
    const slot = slotArgument.value;
    if (/^[A-Z]/.test(slot)) throw new Error(`Slot "${slot}" must start lowercase.`);
    const module = NodePath.relative(WEB_SRC, file).replace(/\.tsx?$/, "");
    const usage = usageOf(name, file);
    const props = firstParameter(source, originalNode) ?? "unknown";
    (components[module] ??= {})[slot === `component:${module}/${name}` ? name : slot] = usage
      ? [props, usage]
      : [props];
  }
}

// Modules: the files appModules.ts globs, each with its value exports. A signature starts with the
// export's name and is only the name when the export is not a function.
const globPatterns = [
  ...(
    NodeFS.readFileSync(NodePath.join(PLUGINS_SRC, "appModules.ts"), "utf8").match(
      /import\.meta\.glob[^(]*\(\s*\[([\s\S]*?)\]/,
    )?.[1] ?? ""
  ).matchAll(/"([^"]+)"/g),
].map((match) => match[1]!);
if (globPatterns.length === 0)
  throw new Error("Found no import.meta.glob patterns in appModules.ts.");
const moduleFiles = NodeFS.globSync(
  globPatterns.filter((pattern) => !pattern.startsWith("!")),
  {
    cwd: PLUGINS_SRC,
    exclude: globPatterns
      .filter((pattern) => pattern.startsWith("!"))
      .map((pattern) => pattern.slice(1)),
  },
).map((file) => NodePath.resolve(PLUGINS_SRC, file));

function moduleId(file: string) {
  const { dir, prefix } = MODULE_PREFIXES.find(({ dir }) => file.startsWith(dir))!;
  return prefix + file.slice(dir.length).replace(/\.ts$/, "");
}

function exportSignatures(file: string): string[] {
  const { source, body } = parse(file);
  return body.flatMap((statement) => {
    if (statement.type !== "ExportNamedDeclaration" || !statement.declaration) return [];
    const declaration = statement.declaration;
    if (declaration.type === "FunctionDeclaration" && declaration.id)
      return [functionSignature(source, declaration.id.name, declaration)];
    if (declaration.type !== "VariableDeclaration") return [];
    return (declaration.declarations as Node[]).flatMap((declarator) => {
      const name: string | undefined = declarator.id?.name;
      if (!name) return [];
      const init = declarator.init;
      if (init && (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression"))
        return [functionSignature(source, name, init)];
      const annotation: Node | undefined = declarator.id.typeAnnotation;
      return [
        annotation ? compact(`${name}${source.slice(annotation.start, annotation.end)}`) : name,
      ];
    });
  });
}

const modules = moduleFiles
  .map((file) => [moduleId(file), exportSignatures(file)] as const)
  .toSorted(([a], [b]) => a.localeCompare(b));
const sortedEntries = <T>(record: Record<string, T>) =>
  Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)));
const catalog = {
  components: sortedEntries(
    Object.fromEntries(
      Object.entries(components).map(([module, slots]) => [module, sortedEntries(slots)]),
    ),
  ),
  modules: Object.fromEntries(modules.filter(([, signatures]) => signatures.length > 0)),
};
const componentCount = Object.values(components).reduce(
  (total, slots) => total + Object.keys(slots).length,
  0,
);

// Written as the pre-commit formatter leaves them, so --check passes on the committed files.
async function formatted(path: string, value: unknown) {
  const result = await format(NodePath.basename(path), JSON.stringify(value));
  if (result.errors.length > 0) throw new Error(`Could not format ${path}.`);
  return result.code;
}
const outputs = [
  [OUTPUT, await formatted(OUTPUT, catalog)],
  [
    IDS_OUTPUT,
    await formatted(
      IDS_OUTPUT,
      modules.map(([id]) => id),
    ),
  ],
] as const;

if (process.argv.includes("--check")) {
  const stale = outputs.filter(
    ([path, text]) => !NodeFS.existsSync(path) || NodeFS.readFileSync(path, "utf8") !== text,
  );
  if (stale.length > 0) {
    const paths = stale.map(([path]) => NodePath.relative(ROOT, path)).join(", ");
    console.error(`Stale: ${paths}. Run \`vp run plugins:catalog\`.`);
    process.exit(1);
  }
  console.log("Plugin authoring catalog is current.");
} else {
  for (const [path, text] of outputs) NodeFS.writeFileSync(path, text);
  console.log(
    `Wrote ${componentCount} components and ${modules.length} modules (${(outputs[0][1].length / 1024).toFixed(0)} KiB).`,
  );
}
