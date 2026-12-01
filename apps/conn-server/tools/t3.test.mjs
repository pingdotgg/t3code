import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("provider comparisons require a clean revision from upstream main", (t) => {
  const checkout = mkdtempSync(join(tmpdir(), "conn-audit-checkout-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH,
    HOME: checkout,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    CONN_T3_CHECKOUT: checkout,
  };
  const git = (...args) => execFileSync("git", args, { cwd: checkout, env });
  const select = () => spawnSync(process.execPath, [join(import.meta.dirname, "t3.mjs")], { env, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "user.name", "Audit fixture");
  git("config", "user.email", "audit@example.test");
  git("remote", "add", "origin", "https://github.com/pingdotgg/t3code.git");
  mkdirSync(join(checkout, "packages/contracts"), { recursive: true });
  const contract = join(checkout, "packages/contracts/package.json");
  writeFileSync(contract, "{}\n");
  git("add", "packages/contracts/package.json");
  git("commit", "--quiet", "-m", "upstream");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.equal(select().status, 0);

  writeFileSync(contract, '{"modified":true}\n');
  assert.match(select().stderr, /tracked changes/i);
  git("commit", "--quiet", "-am", "local commit");
  assert.match(select().stderr, /upstream main/i);
  git("checkout", "--quiet", "--detach", "origin/main");
  git("remote", "set-url", "origin", "https://github.com/nckrtl/conn.git");
  assert.match(select().stderr, /pingdotgg\/t3code/);
});

test("t3.mjs runs as CLI entry point when invoked through a symlinked path", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "conn-audit-symlink-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, "tools-link");
  symlinkSync(import.meta.dirname, link);
  const run = spawnSync(process.execPath, [join(link, "t3.mjs")], {
    env: { PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /CONN_T3_CHECKOUT/);
});
