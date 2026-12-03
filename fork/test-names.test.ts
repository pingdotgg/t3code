// Run: node --test fork/test-names.test.ts
// Every rule of fork/test-names.ts still meets the test it is for (an upstream change that moved a name is seen here, not
// as a test that passes for nothing), and it changes tests alone, never a build.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { GROUPS, NAMES, testNames, testNamesPlugin } from "./test-names.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "..");

for (const [file, groups] of Object.entries(NAMES))
  NodeTest.test(`${file}: each of its names is there`, () => {
    NodeAssert.match(file, /\.test\.[cm]?[jt]sx?$/, "a test file");
    const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    for (const group of groups)
      NodeAssert.notEqual(testNames(text, GROUPS[group]), text, `${file}: no ${group} name in it`);
  });

NodeTest.test("it changes the tests it names, as they are loaded, and nothing else", () => {
  const plugin = testNamesPlugin();
  NodeAssert.equal(plugin.apply, "serve");
  const [file] = Object.keys(NAMES);
  const text = NodeFS.readFileSync(NodePath.join(ROOT, file!), "utf8");
  NodeAssert.ok(plugin.transform(text, NodePath.join("/any/checkout", file!)) !== null);
  NodeAssert.equal(plugin.transform(text, "/any/checkout/apps/server/src/other.test.ts"), null);
  NodeAssert.equal(
    plugin.transform(text, NodePath.join("/any/checkout", file!.replace(".test.", "."))),
    null,
  );
});

NodeTest.test("the configs the tests run under have it", () => {
  for (const config of ["vite.config.ts", "apps/desktop/vite.config.ts"])
    NodeAssert.match(
      NodeFS.readFileSync(NodePath.join(ROOT, config), "utf8"),
      /plugins: \[testNamesPlugin\(\)\]/,
      config,
    );
});
