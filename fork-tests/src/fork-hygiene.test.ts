/** What an upstream sync could bring back without failing a build. */
// oxlint-disable effecttsgo/node-builtin-import -- reads the checkout itself through git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CABRICODE_TRIAGE_PLAYBOOK } from "../../apps/server/src/triage/triagePrompt.ts";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");

/** Runs git here, and fails on any status but the allowed ones. */
const git = (args: ReadonlyArray<string>, allowed: ReadonlyArray<number> = [0]) => {
  const { status, stdout, stderr } = NodeChildProcess.spawnSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (!allowed.includes(status ?? -1)) throw new Error(`git ${args.join(" ")}: ${stderr}`);
  return { status, lines: stdout.split("\n").filter(Boolean) };
};

const APPS = ["web", "desktop", "mobile", "mobile-nitro", "cloud", "server"];
const CONFIG = [".env.example", "deploy", "package.json", "pnpm-workspace.yaml"];
const SOURCES = [...CONFIG, ...APPS.map((app) => `apps/${app}`), "packages"];

/** `path: line` of every match in our sources, new files included. git exits 1 without one. */
const grep = (pattern: string, ...exclude: ReadonlyArray<string>) =>
  git(
    [
      "grep",
      "--untracked",
      "-IE",
      pattern,
      "--",
      ...SOURCES,
      ...exclude.map((glob) => `:(exclude,glob)${glob}`),
    ],
    [0, 1],
  ).lines.map((line) => {
    const [path, ...text] = line.split(":");
    return `${path}: ${text.join(":").trim()}`;
  });

const read = (path: string) => NodeFS.readFileSync(NodePath.join(ROOT, path), "utf8");

describe("upstream services", () => {
  it("are searched for where the code is", () => {
    // Guards the two tests below: a renamed directory would make them pass on nothing.
    for (const path of SOURCES) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
    expect(grep("cabricode_tunnel")).not.toEqual([]);
  });

  it("have no Clerk package left", () => {
    expect(grep("@clerk/")).toEqual([]);
  });

  it("are no default of any client, server or build", () => {
    // Any host under t3.codes. Test files name them as sample input.
    expect(grep("[a-z]\\.t3\\.codes|pk_live_", "**/*.test.*")).toEqual([
      // Kept verbatim from upstream; the playbook we send is rewritten, as asserted below.
      "apps/server/src/triage/triagePrompt.ts: - Which surface is the user connecting from: the website (app.t3.codes), the",
      'apps/server/src/triage/triagePrompt.ts: .replaceAll("the website (app.t3.codes)", "the hosted website")',
      // Recognizes a key's prefix; there is no key.
      'packages/shared/src/relayAuth.ts: : publishableKey.startsWith("pk_live_")',
      // Redacts secrets from telemetry.
      expect.stringMatching(/^packages\/shared\/src\/telemetryScrub\.ts: .*\|pk_live_\|/),
    ]);
    expect(CABRICODE_TRIAGE_PLAYBOOK).not.toMatch(/t3\.codes|T3 Code|pingdotgg/);
  });
});

it("credits the source code it is based on", () => {
  expect(read("LICENSE")).toContain("MIT License");
  expect(read("TRADEMARK.md")).toContain("T3 Code");
  expect(read("README.md")).toContain(
    "CabriCode is an unofficial fork based on the MIT-licensed T3 Code source code, not affiliated with or endorsed by T3 Tools, Inc.",
  );
});

const hasUpstream =
  git(["rev-parse", "--verify", "--quiet", "upstream/main^{commit}"], [0, 1]).status === 0;

describe.runIf(hasUpstream)("the Red Zone", () => {
  it("holds nothing of ours but the one documented exception", () => {
    // Compared with the last synced commit: upstream's newer work is not our change.
    const [base] = git(["merge-base", "upstream/main", "HEAD"]).lines;
    const zone = [
      "infra/relay",
      "apps/server/src/orchestration-v2",
      "apps/server/src/persistence/Migrations",
      ":(glob)packages/provider-*/**",
      ":(glob)packages/source-control-*/**",
    ];
    for (const path of zone) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
    const changed = git(["diff", "--name-only", "--no-renames", base!, "--", ...zone]).lines;
    const added = git(["ls-files", "--others", "--exclude-standard", "--", ...zone]).lines;
    expect([...changed, ...added]).toEqual(["infra/relay/testkit/story/Runner.ts"]);
  });
});
