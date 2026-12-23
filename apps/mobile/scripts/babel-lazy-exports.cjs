const path = require("node:path");
const { readExports } = require("./babel-direct-barrel-imports.cjs");

const lazyRoot = path.resolve(__dirname, "../../../packages/contracts/src") + path.sep;

/** True when evaluating the expression calls something or reads another binding. */
function runsCode(init) {
  let runs = false;
  const check = (path) => {
    if (path.isFunction() || path.isTSType()) return path.skip();
    if (
      path.isCallExpression() ||
      path.isNewExpression() ||
      path.isTaggedTemplateExpression() ||
      path.isClass() ||
      path.isReferencedIdentifier()
    ) {
      runs = true;
      path.stop();
    }
  };
  if (init.isFunction()) return false;
  if (init.isIdentifier() || init.isCallExpression() || init.isNewExpression() || init.isClass())
    return true;
  init.traverse({ enter: check });
  return runs;
}

/**
 * Builds each top-level schema when something first reads it. A launch reads a few of the
 * thousands of schemas in contracts, and building all of them delays the first frame.
 */
module.exports = function lazyExports({ types: t, template }) {
  const getter = template.statements(`
    var CELL;
    function READ() { return CELL === undefined ? (CELL = INIT) : CELL; }
  `);
  const define = template.statement(
    `Object.defineProperty(exports, NAME, { enumerable: true, get: READ });`,
  );
  const reexport = template.statement(
    `Object.defineProperty(exports, NAME, { enumerable: true, get: function () { return require(SOURCE).LOCAL; } });`,
  );

  function isTypeReference(reference) {
    return reference.findParent((parent) => parent.isTSType()) !== null;
  }

  /** The declaration a statement makes lazy, or undefined when it must run with the module. */
  function readLazyDeclaration(statement) {
    const exported = statement.isExportNamedDeclaration();
    const declaration = exported ? statement.get("declaration") : statement;
    if (declaration.isClassDeclaration() && declaration.node.superClass) {
      return { statement, exported, id: declaration.node.id, getInit: () => declaration.node };
    }
    if (!declaration.isVariableDeclaration({ kind: "const" })) return;
    const declarators = declaration.get("declarations");
    const [declarator] = declarators;
    if (declarators.length > 1 || !declarator.get("id").isIdentifier()) return;
    if (!runsCode(declarator.get("init"))) return;
    const { node } = declarator;
    return { statement, exported, id: node.id, getInit: () => node.init };
  }

  /** `export { a } from "./a.ts"`, also when `a` is imported by its own statement. */
  function readReexports(program, statement) {
    const { node } = statement;
    if (node.exportKind === "type" || node.declaration || node.specifiers.length === 0) return;
    const reexports = [];
    for (const specifier of node.specifiers) {
      if (specifier.exportKind === "type") continue;
      if (specifier.type !== "ExportSpecifier") return;
      const name = specifier.exported.name ?? specifier.exported.value;
      if (node.source) {
        reexports.push([name, node.source.value, specifier.local.name]);
        continue;
      }
      const imported = program.scope.getBinding(specifier.local.name)?.path;
      if (!imported?.isImportSpecifier()) return;
      reexports.push([name, imported.parent.source.value, imported.node.imported.name]);
    }
    return reexports;
  }

  const buildReexport = ([name, source, local]) =>
    reexport({
      NAME: t.stringLiteral(name),
      SOURCE: t.stringLiteral(source),
      LOCAL: t.identifier(local),
    });

  return {
    name: "t3-lazy-exports",
    visitor: {
      Program: {
        enter(program, state) {
          const file = state.filename;
          if (state.file.opts.envName !== "production" || !file?.startsWith(lazyRoot)) return;
          const body = program.get("body");
          const declarations = body.map(readLazyDeclaration).filter(Boolean);
          for (const declaration of declarations) {
            const { name } = declaration.id;
            declaration.read = program.scope.generateUidIdentifier(`read_${name}`);
            for (const reference of program.scope.getBinding(name).referencePaths) {
              if (!reference.isIdentifier() || isTypeReference(reference)) continue;
              if (reference.parentPath.isExportSpecifier()) {
                throw reference.buildCodeFrameError("Export this where it is declared.");
              }
              if (reference.parentPath.isObjectProperty({ shorthand: true })) {
                reference.parent.shorthand = false;
              }
              reference.container[reference.key] = t.callExpression(
                t.identifier(declaration.read.name),
                [],
              );
            }
          }
          for (const { statement, exported, id, getInit, read } of declarations) {
            const statements = getter({
              CELL: program.scope.generateUidIdentifier(id.name),
              READ: read,
              INIT: t.toExpression(getInit()),
            });
            if (exported) statements.push(define({ NAME: t.stringLiteral(id.name), READ: read }));
            statement.replaceWithMultiple(statements);
          }
          const starNames = new Set();
          for (const statement of body) {
            if (statement.isExportAllDeclaration()) {
              const source = statement.node.source.value;
              const names = readExports(path.resolve(path.dirname(file), source));
              statement.replaceWithMultiple(
                [...names.keys()]
                  .filter((name) => !starNames.has(name) && starNames.add(name))
                  .map((name) => buildReexport([name, source, name])),
              );
            } else if (statement.isExportNamedDeclaration()) {
              const reexports = readReexports(program, statement);
              if (reexports) statement.replaceWithMultiple(reexports.map(buildReexport));
            }
          }
          program.unshiftContainer(
            "body",
            template.statement.ast(
              `Object.defineProperty(exports, "__esModule", { value: true });`,
            ),
          );
          program.scope.crawl();
        },
      },
    },
  };
};
