// @effect-diagnostics nodeBuiltinImport:off -- Inspect production imports without loading the CLI or opening a database.
// @test-input ../apps/server/src/failures/**/*.ts
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import ts from "typescript-legacy";
import { expect, it } from "vite-plus/test";

const directory = NodePath.resolve(import.meta.dirname, "../apps/server/src/failures");

it("keeps local ledger modules offline up to the receipt export", () => {
  const files = NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" }).filter(
    (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
  );
  expect(files).toContain("receipts.ts");
  for (const file of files) {
    const source = NodeFS.readFileSync(NodePath.join(directory, file), "utf8");
    expect(directSenders(file, source), file).toEqual([]);
  }
});

it("rejects direct tracker, similarity and transport calls before they can send evidence", () => {
  for (const code of [
    'import { post as send } from "../ado/client.ts"; send(row.evidence);',
    'const { find } = await import("../similarity.ts"); find(row.facets);',
    'require("node:https").request(url, row);',
    "fetch(url, { body: row.evidence });",
    'globalThis["fetch"](url, { body: JSON.stringify(row) });',
    'adoClient(token)("POST", route, row);',
    "client.similarity(row.evidence);",
    "const { post } = await import(target); post(row);",
    'export { send } from "node:http";',
  ]) {
    expect(directSenders("receipts.ts", code), code).not.toEqual([]);
  }
});

// New transports must stay outside the capture layer. Review new dependencies here so a
// renamed import cannot bypass the check by hiding the name of the sender.
const allowed = new Set([
  "node:crypto",
  "node:fs",
  "node:os",
  "node:path",
  "node:sqlite",
  "node:url",
  "node:util",
  "effect/Clock",
  "effect/Config",
  "effect/DateTime",
  "effect/Effect",
  "effect/Schema",
  "effect/cli",
  "effect/sql/SqlClient",
  "@t3tools/shared/redaction",
  "../../../../.github/scripts/git-history.cjs",
  "../cli/config.ts",
  "../cli/thread.ts",
  "../environment/ServerBuildProvenance.ts",
  "../peer/ThreadIntent.ts",
  "../persistence/ResumableMigration.ts",
  "../provider/CodexEffortRefusal.ts",
]);
const senders = new Set([
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "sendBeacon",
  "adoClient",
  "similarity",
]);

function directSenders(file: string, source: string): string[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const issues = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const target = node.moduleSpecifier;
      if (target && ts.isStringLiteralLike(target)) {
        const name = target.text;
        const local = /^\.\/[\w.-]+\.ts$/u.test(name) && !name.endsWith(".test.ts");
        const revisionProbe = file === "runtimeContext.ts" && name === "node:child_process";
        if (!local && !revisionProbe && !allowed.has(name)) issues.add(name);
      }
    }
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      if (senders.has(node.text) || node.text === "require") issues.add(node.text);
    }
    if (node.kind === ts.SyntaxKind.ImportKeyword || ts.isImportEqualsDeclaration(node)) {
      issues.add("dynamic dependency");
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return [...issues];
}
