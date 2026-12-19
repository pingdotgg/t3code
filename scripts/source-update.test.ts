// oxlint-disable effecttsgo/node-builtin-import -- These tests run the script against temporary repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterAll, assert, describe, it } from "@effect/vitest";
import type { SourceUpdateMessage } from "@t3tools/shared/sourceUpdate";

const script = NodePath.join(import.meta.dirname, "source-update.ts");
const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-source-update-"));
// The user's own git configuration (signing, hooks) must not reach the fixture repositories.
const env = {
  ...process.env,
  HOME: root,
  GIT_CONFIG_GLOBAL: NodePath.join(root, "gitconfig"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};
NodeFS.writeFileSync(env.GIT_CONFIG_GLOBAL, "");

afterAll(() => {
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8", env, stdio: "pipe" }).trim();

const commit = (cwd: string, file: string, contents: string, subject: string) => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(cwd, file), contents);
  git(cwd, "add", file);
  git(cwd, "commit", "--quiet", "-m", subject);
  return git(cwd, "rev-parse", "HEAD");
};

const run = (args: ReadonlyArray<string>) => {
  const result = NodeChildProcess.spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env,
  });
  const messages = result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as SourceUpdateMessage);
  return { status: result.status, stderr: result.stderr, messages, last: messages.at(-1) };
};

interface Fixture {
  readonly upstream: string;
  readonly checkout: string;
  readonly outputDir: string;
  readonly configPath: string;
  readonly buildCommit: string;
}

function makeFixture(name: string): Fixture {
  const dir = NodePath.join(root, name);
  const remote = NodePath.join(dir, "remote.git");
  const upstream = NodePath.join(dir, "upstream");
  const checkout = NodePath.join(dir, "checkout");
  const outputDir = NodePath.join(dir, "release (local) builds");
  NodeFS.mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--bare", remote);
  git(dir, "init", "--quiet", "--initial-branch=main", upstream);
  commit(upstream, "apps/server/package.json", '{"version":"0.1.13"}\n', "chore: first");
  git(upstream, "remote", "add", "origin", remote);
  git(upstream, "push", "--quiet", "origin", "main");
  git(dir, "clone", "--quiet", "--branch", "main", remote, checkout);
  git(checkout, "checkout", "--quiet", "-b", "local");
  commit(checkout, "needs-review/local.txt", "privacy\n", "feat(local): privacy");
  const buildCommit = commit(checkout, "local.txt", "privacy\n", "feat(local): version").slice(
    0,
    12,
  );
  const configPath = NodePath.join(dir, "source-update.json");
  const stagedApp = NodePath.join(outputDir, "stage", "T3 Code.app");
  NodeFS.writeFileSync(
    configPath,
    JSON.stringify({
      checkout,
      outputDir,
      shell: "/bin/sh",
      build: [
        `mkdir -p "${stagedApp}/Contents"`,
        `printf %s "$T3CODE_DESKTOP_VERSION" > "${stagedApp}/Contents/version"`,
        `ditto -c -k --keepParent "${stagedApp}" {outputDir}/T3-Code-{version}-{arch}.zip`,
      ].join(" && "),
      verify: ["test -f {app}/Contents/version && printf verified > {app}/../verified"],
      reviewPaths: ["needs-review/**"],
    }),
  );
  return { upstream, checkout, outputDir, configPath, buildCommit };
}

describe("source-update", () => {
  it("reports an up-to-date build, then the branch's new commits", () => {
    const fixture = makeFixture("describe");
    const current = run([
      "describe",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
    ]);
    assert.equal(current.status, 0, current.stderr);
    assert.equal(current.last?.type, "up-to-date");

    const target = commit(fixture.upstream, "new.txt", "new\n", "feat: new thing");
    git(fixture.upstream, "push", "--quiet", "origin", "main");
    const updated = run([
      "describe",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
    ]);
    assert.equal(updated.status, 0, updated.stderr);
    const message = updated.last;
    assert.equal(message?.type, "update");
    if (message?.type !== "update") return;
    assert.equal(message.target, target);
    assert.match(message.version, /^0\.1\.13-source\.\d{8}\.2$/);
    assert.equal(message.releaseNotes, "- feat: new thing");
    assert.equal(message.commitCount, 2);
  });

  // ditto stages the bundle, so the rebuild runs only where the desktop build does.
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Test collection checks the host before starting this macOS-only case.
  it.skipIf(process.platform !== "darwin")(
    "rebases the local branch onto the offered commit, builds, stages and verifies",
    () => {
      const fixture = makeFixture("update");
      const target = commit(fixture.upstream, "new.txt", "new\n", "feat: new thing");
      git(fixture.upstream, "push", "--quiet", "origin", "main");
      const described = run([
        "describe",
        "--config",
        fixture.configPath,
        "--from",
        fixture.buildCommit,
      ]);
      assert.equal(described.last?.type, "update");
      if (described.last?.type !== "update") return;

      const built = run([
        "update",
        "--config",
        fixture.configPath,
        "--from",
        fixture.buildCommit,
        "--target",
        target,
        "--version",
        described.last.version,
        "--arch",
        "arm64",
      ]);
      assert.equal(built.status, 0, built.stderr);
      assert.isTrue(built.messages.some((message) => message.type === "progress"));
      const app = built.last?.type === "built" ? built.last.app : "";
      assert.deepEqual(built.last, { type: "built", app, version: described.last.version });
      assert.equal(NodePath.basename(app), "T3 Code.app");
      assert.equal(NodePath.dirname(NodePath.dirname(app)), fixture.outputDir);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(app, "Contents", "version"), "utf8"),
        described.last.version,
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(NodePath.dirname(app), "verified")));
      assert.equal(git(fixture.checkout, "log", "-1", "--format=%s"), "feat(local): version");
      assert.equal(git(fixture.checkout, "rev-parse", "HEAD~2"), target);
      assert.equal(git(fixture.checkout, "symbolic-ref", "--short", "HEAD"), "local");
    },
  );

  it("stops before building when the incoming commits touch a path that needs review", () => {
    const fixture = makeFixture("review");
    const before = git(fixture.checkout, "rev-parse", "HEAD");
    commit(fixture.upstream, "needs-review/x.txt", "x\n", "chore: tracking");
    // The aggregate diff is empty once a later commit reverts the change; each commit still counts.
    git(fixture.upstream, "rm", "--quiet", "needs-review/x.txt");
    git(fixture.upstream, "commit", "--quiet", "-m", "revert: tracking");
    const target = git(fixture.upstream, "rev-parse", "HEAD");
    git(fixture.upstream, "push", "--quiet", "origin", "main");
    const described = run([
      "describe",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
    ]);
    assert.equal(described.last?.type, "update");
    if (described.last?.type !== "update") return;

    const refused = run([
      "update",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
      "--target",
      target,
      "--version",
      described.last.version,
      "--arch",
      "arm64",
    ]);
    assert.equal(refused.status, 1);
    assert.equal(refused.last?.type, "error");
    if (refused.last?.type !== "error") return;
    assert.include(refused.last.message, "needs-review/x.txt");
    assert.equal(git(fixture.checkout, "rev-parse", "HEAD"), before);
  });

  it("refuses a local branch with merge commits, which a rebase would flatten", () => {
    const fixture = makeFixture("merges");
    git(fixture.checkout, "checkout", "--quiet", "-b", "side");
    commit(fixture.checkout, "side.txt", "side\n", "feat(local): side");
    git(fixture.checkout, "checkout", "--quiet", "local");
    git(fixture.checkout, "merge", "--quiet", "--no-ff", "-m", "merge side", "side");
    const before = git(fixture.checkout, "rev-parse", "HEAD");
    const target = commit(fixture.upstream, "new.txt", "new\n", "feat: new thing");
    git(fixture.upstream, "push", "--quiet", "origin", "main");
    const refused = run([
      "update",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
      "--target",
      target,
      "--version",
      "0.1.13-source.20261204.2",
      "--arch",
      "arm64",
    ]);
    assert.equal(refused.status, 1);
    assert.equal(refused.last?.type, "error");
    if (refused.last?.type !== "error") return;
    assert.include(refused.last.message, "merge commit");
    assert.equal(git(fixture.checkout, "rev-parse", "HEAD"), before);
  });

  it("refuses to update a checkout with uncommitted changes", () => {
    const fixture = makeFixture("dirty");
    const target = commit(fixture.upstream, "new.txt", "new\n", "feat: new thing");
    git(fixture.upstream, "push", "--quiet", "origin", "main");
    NodeFS.writeFileSync(NodePath.join(fixture.checkout, "local.txt"), "edited\n");
    const refused = run([
      "update",
      "--config",
      fixture.configPath,
      "--from",
      fixture.buildCommit,
      "--target",
      target,
      "--version",
      "0.1.13-source.20261204.2",
      "--arch",
      "arm64",
    ]);
    assert.equal(refused.status, 1);
    assert.equal(refused.last?.type, "error");
    if (refused.last?.type !== "error") return;
    assert.include(refused.last.message, "uncommitted changes");
  });

  it("waits for the app to exit, keeps the old bundle and puts the staged one in place", async () => {
    const dir = NodePath.join(root, "install");
    const current = NodePath.join(dir, "Applications", "T3 Code.app");
    const staged = NodePath.join(dir, "release", "app", "T3 Code.app");
    const backupDir = NodePath.join(dir, "release", "backup-1");
    NodeFS.mkdirSync(current, { recursive: true });
    NodeFS.mkdirSync(staged, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(current, "version"), "old");
    NodeFS.writeFileSync(NodePath.join(staged, "version"), "new");
    const app = NodeChildProcess.spawn(process.execPath, ["-e", "setTimeout(() => {}, 700)"], {
      stdio: "ignore",
    });
    // The event loop must keep running so the fake app gets reaped when it exits.
    const installer = NodeChildProcess.spawn(
      process.execPath,
      [
        script,
        "install",
        "--pid",
        String(app.pid),
        "--current",
        current,
        "--staged",
        staged,
        "--backup-dir",
        backupDir,
      ],
      { env, stdio: ["ignore", "pipe", "pipe"] },
    );
    const status = await new Promise<number | null>((resolve) => {
      installer.once("close", resolve);
    });
    assert.equal(status, 0);
    assert.equal(NodeFS.readFileSync(NodePath.join(current, "version"), "utf8"), "new");
    assert.equal(
      NodeFS.readFileSync(NodePath.join(backupDir, "T3 Code.app", "version"), "utf8"),
      "old",
    );
    assert.isFalse(NodeFS.existsSync(staged));
    assert.include(
      NodeFS.readFileSync(NodePath.join(backupDir, "install.log"), "utf8"),
      "installed",
    );
  });
});
