const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir, type } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("the CI action classifies complete Unicode and multiline Git paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "t3-ci-paths-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (path, contents) => writeFileSync(join(dir, path), contents);
  const gitEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.quotePath",
    GIT_CONFIG_VALUE_0: "true",
  };
  const git = (...args) =>
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=", ...args], {
      cwd: dir,
      env: gitEnv,
      stdio: "pipe",
    });
  for (const folder of [".github/scripts", "apps/web", "apps/server"]) {
    mkdirSync(join(dir, folder), { recursive: true });
  }
  cpSync(join(__dirname, "ci-changes.cjs"), join(dir, ".github/scripts/ci-changes.cjs"));
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
  write("apps/web/package.json", '{"name":"@t3tools/web"}');
  write("apps/server/package.json", '{"name":"t3"}');
  const file = type() === "Windows_NT" ? "apps/web/新しい file.ts" : "apps/web/新しい\nfile.ts";
  write(file, "before\n");
  git("init", "-q");
  git("add", ".");
  const commit = (...args) =>
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      ...args,
    );
  commit("base");
  write(file, "after\n");
  git("add", ".");
  commit("change");
  const action = readFileSync(join(__dirname, "../actions/ci-changes/action.yml"), "utf8");
  const body = action
    .split("      run: |\n")[1]
    .split("\n")
    .map((line) => line.slice(8))
    .join("\n");
  execFileSync("bash", ["-e", "-c", body], {
    cwd: dir,
    env: {
      ...gitEnv,
      EVENT_NAME: "pull_request",
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: join(dir, "out"),
    },
    stdio: "pipe",
  });
  const outputs = readFileSync(join(dir, "out"), "utf8");
  assert.match(outputs, /^test_web=true$/m);
  assert.match(outputs, /^test_server=false$/m);
});
