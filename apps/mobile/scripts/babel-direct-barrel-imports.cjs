const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { parseSync } = require("@babel/core");

const packagesRoot = path.resolve(__dirname, "../../../packages");
const effectRoot = path.dirname(require.resolve("effect"));

/** Barrel specifiers whose named imports go straight to the module that declares the name. */
function readBarrels() {
  const barrels = new Map();
  for (const name of fs.readdirSync(packagesRoot)) {
    const manifestPath = path.join(packagesRoot, name, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
      const file = typeof target === "string" ? target : (target.import ?? target.default);
      if (typeof file !== "string" || path.basename(file) !== "index.ts") continue;
      barrels.set(path.posix.join(manifest.name, subpath), path.join(packagesRoot, name, file));
    }
  }
  for (const name of ["", ...fs.readdirSync(effectRoot)]) {
    const file = path.join(effectRoot, name, "index.js");
    if (name !== "internal" && fs.existsSync(file)) {
      barrels.set(path.posix.join("effect", name), file);
    }
  }
  return barrels;
}

/** How `importer` can name `file`, or undefined for a file its package does not export. */
function getSpecifier(importer, file) {
  const inEffect = path.relative(effectRoot, file).split(path.sep);
  if (inEffect[0] !== "..") {
    if (inEffect.includes("internal")) return undefined;
    return `effect/${inEffect.join("/").replace(/\.js$/, "")}`;
  }
  const source = path.relative(path.dirname(importer), file).split(path.sep).join("/");
  return source.startsWith(".") ? source : `./${source}`;
}

function parse(file) {
  return parseSync(fs.readFileSync(file, "utf8"), {
    babelrc: false,
    configFile: false,
    filename: file,
    parserOpts: { plugins: ["typescript"] },
  }).program.body;
}

function declaredNames(declaration) {
  if (declaration.type === "VariableDeclaration") {
    return declaration.declarations.flatMap(({ id }) =>
      id.type === "Identifier"
        ? [id.name]
        : id.type === "ObjectPattern"
          ? id.properties.flatMap((property) =>
              property.value?.type === "Identifier" ? [property.value.name] : [],
            )
          : [],
    );
  }
  return declaration.id ? [declaration.id.name] : [];
}

/** Maps each exported name to its module and its name there. */
function readExports(file, seen = new Set()) {
  const names = new Map();
  if (seen.has(file)) return names;
  seen.add(file);
  for (const node of parse(file)) {
    const source = node.source?.value;
    const target = source?.startsWith(".") ? path.resolve(path.dirname(file), source) : undefined;
    if (node.type === "ExportAllDeclaration") {
      if (!target) continue;
      for (const [name, entry] of readExports(target, seen)) {
        if (!names.has(name)) names.set(name, entry);
      }
    } else if (node.type === "ExportNamedDeclaration") {
      for (const name of node.declaration ? declaredNames(node.declaration) : []) {
        names.set(name, { file, name });
      }
      for (const specifier of node.specifiers) {
        const name = specifier.exported.name ?? specifier.exported.value;
        if (specifier.type === "ExportNamespaceSpecifier") {
          if (target) names.set(name, { file: target, namespace: true });
          continue;
        }
        const origin = target && readExports(target).get(specifier.local.name);
        names.set(name, origin ?? { file, name });
      }
    }
  }
  return names;
}

let barrels;
const exportsByBarrel = new Map();

function getExports(barrel) {
  if (!exportsByBarrel.has(barrel)) exportsByBarrel.set(barrel, readExports(barrel));
  return exportsByBarrel.get(barrel);
}

/** Metro caches a file by its own content, which does not change when a barrel's names move. */
function getBarrelCacheVersion() {
  const hash = crypto.createHash("sha256");
  for (const file of [__filename, path.join(__dirname, "babel-lazy-exports.cjs")]) {
    hash.update(fs.readFileSync(file));
  }
  for (const [specifier, barrel] of readBarrels()) {
    hash.update(specifier);
    for (const [name, entry] of getExports(barrel)) {
      hash.update(`${name}\0${path.relative(packagesRoot, entry.file)}\0${entry.name ?? "*"}\n`);
    }
  }
  return hash.digest("hex");
}

/**
 * A barrel runs every module behind it when one name is read, and the contracts modules build
 * their schemas as they run. Metro has no tree shaking that would remove the barrel. Only release
 * bundles need it: tests mock barrels by name, and a dev server would keep stale paths.
 */
module.exports = function directBarrelImports({ types: t }) {
  return {
    name: "t3-direct-barrel-imports",
    visitor: {
      Program: {
        enter(program, state) {
          const importer = state.filename;
          if (!importer || state.file.opts.envName !== "production") return;
          barrels ??= readBarrels();
          let changed = false;
          for (const statement of program.get("body")) {
            if (!statement.isImportDeclaration() || statement.node.importKind === "type") continue;
            const barrel = barrels.get(statement.node.source.value);
            if (!barrel) continue;
            const names = getExports(barrel);
            const imports = [];
            let direct = true;
            for (const specifier of statement.node.specifiers) {
              const entry =
                specifier.type === "ImportSpecifier"
                  ? names.get(specifier.imported.name ?? specifier.imported.value)
                  : undefined;
              const source = entry && getSpecifier(importer, entry.file);
              if (!source || entry.file === importer) {
                direct = false;
                break;
              }
              const next = entry.namespace
                ? t.importNamespaceSpecifier(specifier.local)
                : t.importSpecifier(specifier.local, t.identifier(entry.name));
              if (!entry.namespace) next.importKind = specifier.importKind;
              imports.push([source, next]);
            }
            if (!direct || imports.length === 0) continue;
            statement.replaceWithMultiple(
              imports.map(([source, specifier]) =>
                t.importDeclaration([specifier], t.stringLiteral(source)),
              ),
            );
            changed = true;
          }
          if (changed) program.scope.crawl();
        },
      },
    },
  };
};
module.exports.getBarrelCacheVersion = getBarrelCacheVersion;
module.exports.readExports = readExports;
