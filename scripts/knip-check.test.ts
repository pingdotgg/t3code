// @effect-diagnostics nodeBuiltinImport:off - Runs the real Knip CLI against a disposable on-disk project.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeProcess from "node:process";
import { expect, it } from "vite-plus/test";

const runKnip = (cwd: string, env = NodeProcess.env) => {
  const result = NodeChildProcess.spawnSync(
    NodeProcess.execPath,
    [NodePath.join(import.meta.dirname, "knip-check.ts"), "--cwd", cwd],
    { encoding: "utf8", env },
  );
  return { status: result.status, output: result.stdout + result.stderr };
};

it("agrees with an uncached run after a new file takes over an import or an imported type changes", () => {
  // Keeping the disposable project here gives it the same Effect installation as the scripts.
  const cwd = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".knip-test-"));
  const write = (file: string, content: string) => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(cwd, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);
  };
  const run = () => runKnip(cwd);
  const uncached = () => {
    NodeFS.rmSync(NodePath.join(cwd, "node_modules"), { recursive: true, force: true });
    return run();
  };
  try {
    write("package.json", JSON.stringify({ private: true, workspaces: ["apps/*"] }));
    write(
      "knip.json",
      JSON.stringify({
        // As in knip.jsonc.
        rules: { types: "off", nsTypes: "off" },
        workspaces: { "apps/web": { entry: ["main.ts"], project: ["**/*.ts"] } },
      }),
    );
    write(
      "apps/web/package.json",
      JSON.stringify({ name: "web", type: "module", dependencies: { effect: "*" } }),
    );
    write(
      "apps/web/tsconfig.json",
      JSON.stringify({ compilerOptions: { module: "ESNext", moduleResolution: "Bundler" } }),
    );
    write(
      "apps/web/main.ts",
      `
      import "./entry";
      const kept: import("./shape/index").Shape | undefined = undefined;
      console.log(kept);
    `,
    );
    write("apps/web/entry.ts", `export const Value = null as unknown as import("./shape").Shape;`);
    write(
      "apps/web/shape/index.ts",
      `import * as S from "effect/Schema"; export type Shape = typeof S.String;`,
    );
    const first = run();
    expect(first.status, first.output).toBe(0);
    expect(run()).toEqual(first);

    // "./shape" now resolves here; entry.ts and shape/index.ts are untouched.
    write("apps/web/shape.ts", `export type Shape = { id: number };`);
    const takenOver = run();
    expect(takenOver.status, takenOver.output).toBe(1);
    expect(takenOver.output).toContain("Value");
    expect(takenOver.output).not.toContain("shape.ts");
    expect(takenOver).toEqual(uncached());

    // Only a file that entry.ts imports changes.
    run();
    write(
      "apps/web/shape.ts",
      `import * as S from "effect/Schema"; export type Shape = typeof S.Number;`,
    );
    const schemaAgain = run();
    expect(schemaAgain.status, schemaAgain.output).toBe(0);
    expect(schemaAgain).toEqual(uncached());
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});

it("reuses Knip's cache until the install layout or a lockfile changes", () => {
  const cwd = NodeFS.mkdtempSync(NodePath.join(import.meta.dirname, ".knip-test-"));
  const workspace = "apps/example";
  const cache = NodePath.join(cwd, "node_modules/.cache/knip-check");
  const stamp = NodePath.join(cache, "fingerprint");
  const cacheEntry = NodePath.join(cache, "old-cache-entry");
  const compilerLog = NodePath.join(cwd, ".installs/compiler.log");
  const write = (file: string, content: string) =>
    NodeFS.writeFileSync(NodePath.join(cwd, file), content);

  const expectInvalidation = (change: () => void) => {
    const before = NodeFS.readFileSync(stamp, "utf8");
    NodeFS.writeFileSync(cacheEntry, "old cache");
    change();
    const cached = runKnip(cwd);
    expect(cached.status, cached.output).toBe(1);
    expect(cached.output).toContain(`${workspace}/unused.ts`);
    expect(NodeFS.readFileSync(stamp, "utf8")).not.toBe(before);
    expect(NodeFS.existsSync(cacheEntry)).toBe(false);
    return cached;
  };

  try {
    NodeChildProcess.execFileSync("git", ["init", "--quiet"], { cwd });
    const workspaceInstall = NodePath.join(cwd, workspace, "node_modules");
    NodeFS.mkdirSync(workspaceInstall, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(cwd, "node_modules/.pnpm"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(cwd, ".installs"));
    write(".gitignore", "node_modules\n.installs/\n!/pnpm-lock.yaml\n");
    write(
      "package.json",
      JSON.stringify({ private: true, type: "module", workspaces: ["apps/*"] }),
    );
    write(`${workspace}/package.json`, JSON.stringify({ name: "example", type: "module" }));
    write(
      "knip.js",
      `import { appendFileSync } from "node:fs";
      export default {
        compilers: {
          fixture(source) {
            appendFileSync(new URL("./.installs/compiler.log", import.meta.url), "compiled\\n");
            return source;
          },
        },
        workspaces: { "${workspace}": { entry: ["main.fixture"], project: ["**/*.{ts,fixture}"] } },
      };`,
    );
    write(`${workspace}/main.fixture`, 'import "./used"; console.log("entry");');
    write(`${workspace}/used.ts`, 'console.log("used");');
    write(`${workspace}/unused.ts`, "export {};");
    write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# a\n");
    write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n");

    const first = runKnip(cwd);
    expect(first.status, first.output).toBe(1);
    expect(first.output).toContain(`${workspace}/unused.ts`);
    expect(NodeFS.readFileSync(compilerLog, "utf8")).toBe("compiled\n");
    const initial = NodeFS.readFileSync(stamp, "utf8");
    NodeFS.writeFileSync(cacheEntry, "reusable cache");
    const [globFile] = NodeFS.globSync("glob-paths-*.cache", { cwd: cache });
    const [analysisFile] = NodeFS.globSync("root--*", { cwd: cache });
    expect(globFile).toBeDefined();
    expect(analysisFile).toBeDefined();
    const globCache = NodePath.join(cache, globFile!);
    const analysisCache = NodePath.join(cache, analysisFile!);
    const oldTimeSeconds = 946684800;
    NodeFS.utimesSync(globCache, oldTimeSeconds, oldTimeSeconds);
    NodeFS.utimesSync(analysisCache, oldTimeSeconds, oldTimeSeconds);

    expect(runKnip(cwd)).toEqual(first);
    expect(NodeFS.readFileSync(compilerLog, "utf8")).toBe("compiled\n");
    expect(NodeFS.statSync(globCache).mtimeMs).toBe(oldTimeSeconds * 1000);
    expect(NodeFS.readFileSync(stamp, "utf8")).toBe(initial);
    expect(NodeFS.readFileSync(cacheEntry, "utf8")).toBe("reusable cache");

    // Knip only flushes the analysis cache when an analysis entry changes.
    write(`${workspace}/used.ts`, 'console.log("changed");');
    expect(runKnip(cwd)).toEqual(first);
    expect(NodeFS.statSync(analysisCache).mtimeMs).toBeGreaterThan(oldTimeSeconds * 1000);
    expect(NodeFS.readFileSync(compilerLog, "utf8")).toBe("compiled\n");
    expect(NodeFS.readFileSync(stamp, "utf8")).toBe(initial);
    expect(NodeFS.readFileSync(cacheEntry, "utf8")).toBe("reusable cache");

    expect(runKnip(cwd, { ...NodeProcess.env, GIT_DIR: "missing-git-dir" })).toEqual(first);
    expect(NodeFS.readFileSync(compilerLog, "utf8")).toBe("compiled\ncompiled\n");

    // Knip validates the gitignore mtime even though the wrapper fingerprints its contents.
    NodeFS.utimesSync(NodePath.join(cwd, ".gitignore"), oldTimeSeconds, oldTimeSeconds);
    expect(runKnip(cwd)).toEqual(first);
    expect(NodeFS.readFileSync(stamp, "utf8")).toBe(initial);
    expect(NodeFS.statSync(globCache).mtimeMs).toBeGreaterThan(oldTimeSeconds * 1000);

    for (const [install, copy] of [
      [NodePath.join(cwd, "node_modules"), NodePath.join(cwd, ".installs/root")],
      [workspaceInstall, NodePath.join(cwd, ".installs/web")],
    ] as const) {
      const linked = expectInvalidation(() => {
        NodeFS.cpSync(install, copy, { recursive: true });
        NodeFS.rmSync(install, { recursive: true });
        NodeFS.symlinkSync(copy, install, "junction");
      });
      expect(linked).toEqual(runKnip(cwd, { ...NodeProcess.env, GIT_DIR: "missing-git-dir" }));

      const restored = expectInvalidation(() => {
        NodeFS.unlinkSync(install);
        NodeFS.renameSync(copy, install);
      });
      expect(restored).toEqual(runKnip(cwd, { ...NodeProcess.env, GIT_DIR: "missing-git-dir" }));
    }

    expectInvalidation(() => NodeFS.rmdirSync(workspaceInstall));
    expectInvalidation(() => NodeFS.mkdirSync(workspaceInstall));
    expect(NodeFS.readFileSync(stamp, "utf8")).toBe(initial);
    expectInvalidation(() => write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n# b\n"));
    expectInvalidation(() =>
      write("node_modules/.pnpm/lock.yaml", "lockfileVersion: '9.0'\n# installed\n"),
    );
  } finally {
    NodeFS.rmSync(cwd, { recursive: true, force: true });
  }
});
