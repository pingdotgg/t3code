// @effect-diagnostics nodeBuiltinImport:off - reads workflow text and runs the sync scripts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
const read = (path: string) => NodeFS.readFileSync(NodePath.join(repoRoot, path), "utf8");

function jobs(text: string): Record<string, string> {
  const body = text.split(/^jobs:\n/m)[1] ?? "";
  const found: Record<string, string> = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const steps = (block: string) => block.split(/^ {4,6}- /m).slice(1);
const codeLines = (text: string) => text.split("\n").filter((line) => !line.trim().startsWith("#"));
const linesMatching = (text: string, pattern: RegExp) =>
  codeLines(text).filter((line) => pattern.test(line));

describe("sync conflict routing", () => {
  const script = (name: string) => NodePath.join(repoRoot, "scripts/fork", name);
  const tempDir = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fork-sync-"));
  const marked = "<<<<<<< HEAD\nfork\n=======\nupstream\n>>>>>>> v1\n";

  it("sends marked conflicts in paths the resolver may not edit to a held PR", () => {
    const dir = tempDir();
    const files: Record<string, string> = {
      ".github/workflows/release-desktop.yml": marked,
      "scripts/fork/open-sync-pr.sh": marked,
      "apps/web/src/a.ts": marked,
      "apps/web/src/logo.png": "binary",
    };
    for (const [path, text] of Object.entries(files)) {
      NodeFS.mkdirSync(NodePath.dirname(NodePath.join(dir, path)), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(dir, path), text);
    }
    const human = NodeChildProcess.execFileSync("bash", [script("needs-human.sh")], {
      cwd: dir,
      input: [...Object.keys(files), "apps/web/src/deleted.ts"].join("\n"),
      encoding: "utf8",
    });
    expect(human.trim().split("\n")).toEqual([
      ".github/workflows/release-desktop.yml",
      "scripts/fork/open-sync-pr.sh",
      "apps/web/src/logo.png",
      "apps/web/src/deleted.ts",
    ]);
  });

  it("opens a held PR without the label the resolver requires, and dispatches the resolver for a labelled one", () => {
    const dir = tempDir();
    const log = NodePath.join(dir, "gh.log");
    NodeFS.writeFileSync(
      NodePath.join(dir, "gh"),
      [
        "#!/usr/bin/env bash",
        `echo "$*" >> "${log}"`,
        'case "$1 $2" in',
        '  "pr create") echo https://github.com/owner/fork/pull/12 ;;',
        '  "pr view") echo 12 ;;',
        "esac",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const run = (reason: string) =>
      NodeChildProcess.execFileSync(
        "bash",
        [script("open-sync-pr.sh"), "fork-sync/v1", "v1", reason],
        {
          input: ".github/workflows/release-desktop.yml",
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH}`,
            GH_TOKEN: "token",
            GITHUB_SERVER_URL: "https://github.com",
            GITHUB_REPOSITORY: "owner/fork",
            GITHUB_RUN_ID: "1",
          },
        },
      );
    run("manual");
    run("conflict");
    const creates = NodeFS.readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("pr create"));
    expect(creates).toHaveLength(2);
    expect(creates[0]).not.toContain("--label");
    expect(creates[1]).toContain("--label fork-sync");
    const dispatches = NodeFS.readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("workflow run"));
    expect(dispatches).toEqual([
      "workflow run fork-sync-resolve.yml --ref main -f pr=12 -f from_sync=true",
    ]);
  });
});

it("binds every job that reads FORK_SYNC_TOKEN or the signing secrets to the fork-release environment", () => {
  const holders = [
    ".github/workflows/fork-sync.yml",
    ".github/workflows/fork-sync-resolve.yml",
    ".github/workflows/release-desktop.yml",
  ].flatMap((path) =>
    Object.entries(jobs(read(path)))
      .filter(([, block]) => /secrets\.(FORK_SYNC_TOKEN|CSC_LINK|CSC_KEY_PASSWORD)\b/.test(block))
      .map(([name, block]) => ({ name: `${path}:${name}`, block })),
  );
  expect(holders.length).toBeGreaterThan(0);
  for (const { name, block } of holders) {
    expect(block, name).toMatch(/^ {4}environment: .*fork-release/m);
  }
});

it("runs scripts/fork in the sync job only from the copy taken from main before the merge", () => {
  const sync = jobs(read(".github/workflows/fork-sync.yml")).sync ?? "";
  expect(linesMatching(sync, /cp -R scripts\/fork "\$RUNNER_TEMP\/fork-scripts"/)).toHaveLength(1);
  expect(linesMatching(sync, /\$RUNNER_TEMP\/fork-scripts\//).length).toBeGreaterThan(1);
  expect(linesMatching(sync, /(^|[\s"'(])scripts\/fork\//)).toEqual([]);
});

it("keeps the sync cron green and idle until FORK_SYNC_TOKEN is set", () => {
  const syncJobs = jobs(read(".github/workflows/fork-sync.yml"));
  expect(syncJobs.ready).toMatch(/if \[ -z "\$FORK_SYNC_TOKEN" \]/);
  expect(syncJobs.ready).toContain("::notice::");
  expect(syncJobs.sync).toMatch(/^ {4}needs: ready$/m);
  expect(syncJobs.sync).toContain("needs.ready.outputs.ready == 'true'");
});

it("makes the Fork check rollup wait on every other fork-checks job", () => {
  const { check, ...others } = jobs(read(".github/workflows/fork-checks.yml"));
  const needs = /^ {4}needs: \[(.*)\]$/m.exec(check ?? "")?.[1]?.split(/,\s*/) ?? [];
  expect(needs.toSorted()).toEqual(Object.keys(others).toSorted());
});

it("fetches upstream tags only into refs/upstream-tags", () => {
  for (const path of [
    ".github/workflows/fork-sync.yml",
    ".github/workflows/fork-sync-resolve.yml",
    ".github/workflows/fork-release.yml",
  ]) {
    const fetches = linesMatching(read(path), /git fetch[^\n]*refs\/tags\//);
    expect(fetches, path).toHaveLength(1);
    expect(fetches[0]).toContain("--no-tags");
    expect(fetches[0]).toContain("'+refs/tags/v*:refs/upstream-tags/v*'");
  }
});

describe("fork-sync.yml", () => {
  const workflow = read(".github/workflows/fork-sync.yml");
  const allFiles = [
    ".github/workflows/fork-sync.yml",
    "scripts/fork/disable-inherited-workflows.sh",
    "scripts/fork/open-sync-pr.sh",
  ].map((path) => ({ path, text: read(path) }));
  const workflowJobs = jobs(workflow);

  it("pushes only to a non-main branch ref", () => {
    const pushes = linesMatching(workflow, /git push/);
    expect(pushes.length).toBeGreaterThan(0);
    for (const line of pushes) {
      expect(line).toMatch(/HEAD:refs\/heads\//);
      expect(line).not.toMatch(/refs\/heads\/main\b/);
    }
  });

  it("never rewrites history or pushes tags", () => {
    for (const { path, text } of allFiles) {
      const code = codeLines(text).join("\n");
      for (const forbidden of [
        /git push[^\n]*(--force|--force-with-lease| -f )/,
        /git rebase/,
        /--squash/,
        /git push[^\n]*(--tags|--follow-tags|--mirror|--all)/,
      ]) {
        expect(code, `${path} matches ${forbidden}`).not.toMatch(forbidden);
      }
    }
  });

  it("moves main only in the promote job, as a non-forced fast-forward", () => {
    expect(workflow.match(/git\/refs\/heads\/main/g)).toHaveLength(1);
    const call = linesMatching(workflowJobs.promote ?? "", /git\/refs\/heads\/main/);
    expect(call).toHaveLength(1);
    expect(call[0]).toMatch(/--method PATCH/);
    expect(call[0]).toMatch(/-F force=false/);
  });

  it("writes no refs/tags ref", () => {
    for (const { path, text } of allFiles) {
      const writes = linesMatching(text, /refs\/tags\//).filter(
        (line) => !/refs\/tags\/v\*:refs\/upstream-tags\//.test(line),
      );
      expect(writes, path).toEqual([]);
    }
  });

  it("calls fork-checks without secrets", () => {
    const callers = Object.values(workflowJobs).filter((block) =>
      /uses: \.\/\.github\/workflows\/fork-checks\.yml/.test(block),
    );
    expect(callers).toHaveLength(1);
    expect(callers[0]).not.toMatch(/^\s+secrets:/m);
    expect(workflow).not.toMatch(/secrets:\s*inherit/);
  });

  it("never installs dependencies in a job that holds FORK_SYNC_TOKEN", () => {
    const holders = Object.values(workflowJobs).filter((block) =>
      block.includes("secrets.FORK_SYNC_TOKEN"),
    );
    expect(holders.length).toBeGreaterThan(0);
    for (const block of holders) {
      expect(block).not.toMatch(/\b(vp install|vp run|pnpm|npm|npx)\b/);
      for (const step of steps(block).filter((s) => s.includes("setup-ci-deps"))) {
        expect(step).toMatch(/install: "false"/);
      }
    }
  });

  it("grants GITHUB_TOKEN no write permission", () => {
    expect(workflow).not.toMatch(/:\s*write\b/);
  });
});

describe("fork-sync-resolve.yml", () => {
  const text = read(".github/workflows/fork-sync-resolve.yml");
  const resolveJobs = jobs(text);
  const runsProjectCode =
    /setup-vp@|setup-ci-deps|eas-local-build|expo-github-action|\b(?:vp|pnpm|npm|npx|eas) /;
  const holders = (secret: string) =>
    Object.entries(resolveJobs)
      .filter(([, block]) => block.includes(secret))
      .map(([name]) => name);

  it("keeps FORK_SYNC_TOKEN to publish and merge, which run no project code", () => {
    expect(holders("secrets.FORK_SYNC_TOKEN").toSorted()).toEqual(["merge", "publish"]);
    for (const name of ["publish", "merge"]) {
      expect(resolveJobs[name]).not.toMatch(runsProjectCode);
    }
  });

  it("uses CLAUDE_CODE_OAUTH_TOKEN in one step of resolve", () => {
    expect(holders("secrets.CLAUDE_CODE_OAUTH_TOKEN")).toEqual(["resolve"]);
    expect(text.match(/secrets\.CLAUDE_CODE_OAUTH_TOKEN/g)).toHaveLength(1);
    const step = steps(resolveJobs.resolve ?? "").find((s) =>
      s.includes("secrets.CLAUDE_CODE_OAUTH_TOKEN"),
    );
    expect(step).toContain("anthropics/claude-code-action@");
  });

  it("never force-pushes", () => {
    expect(text).not.toContain("--force");
    const forcedRefspecs = text
      .split("\n")
      .filter((line) => line.includes("+refs/") && !line.includes("refs/upstream-tags/"));
    expect(forcedRefspecs).toEqual([]);
  });

  it("hides .trusted from git before the claude-code-action step but keeps its action files", () => {
    const agent = text.indexOf("anthropics/claude-code-action@");
    const unlink = text.indexOf("rm -rf .trusted/.git");
    const exclude = text.indexOf("/.trusted/");
    expect(unlink).toBeGreaterThan(-1);
    expect(unlink).toBeLessThan(agent);
    expect(exclude).toBeGreaterThan(-1);
    expect(exclude).toBeLessThan(agent);
    // Post steps of the .trusted actions run after the agent and need their action.yml.
    expect(text).not.toMatch(/rm -rf \.trusted\s*$/m);
  });
});
