const assert = require("node:assert/strict");
const { test } = require("node:test");

const { decide, readWorkspace } = require("./ci-changes.cjs");

test("routes @t3tools/mobile edits to test_mobile and excludes it from test_packages", () => {
  const packages = readWorkspace();
  const result = decide(["apps/mobile/src/App.tsx"], packages, false);

  assert.equal(result.outputs.test_mobile, true);
  assert.equal(result.outputs.test, true);
  assert.equal(result.outputs.test_packages, "@t3tools/scripts");
  assert.equal(result.outputs.test_web, false);
  assert.equal(result.outputs.test_server, false);
});

test("excludes @t3tools/mobile from test_packages when a shared dependency changes", () => {
  const packages = readWorkspace();
  const result = decide(["packages/contracts/src/keybindings.ts"], packages, false);

  assert.equal(result.outputs.test_mobile, true);
  assert.equal(result.outputs.test_web, true);
  assert.equal(result.outputs.test_server, true);
  assert.equal(result.outputs.test, true);
  assert.ok(!result.outputs.test_packages.split(" ").includes("@t3tools/mobile"));
  assert.ok(!result.outputs.test_packages.split(" ").includes("@t3tools/web"));
  assert.ok(!result.outputs.test_packages.split(" ").includes("t3"));
});

test("enables test_mobile and clears test_packages on full runs", () => {
  const packages = readWorkspace();
  const result = decide(null, packages, true);

  assert.equal(result.outputs.test_mobile, true);
  assert.equal(result.outputs.test_web, true);
  assert.equal(result.outputs.test_server, true);
  assert.equal(result.outputs.test, true);
  assert.equal(result.outputs.test_packages, "");
});

test("keeps test_mobile false for server-only edits", () => {
  const packages = readWorkspace();
  const result = decide(["apps/server/src/keybindings.ts"], packages, false);

  assert.equal(result.outputs.test_server, true);
  assert.equal(result.outputs.test_mobile, false);
  assert.equal(result.outputs.test_web, false);
});
