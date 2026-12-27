/** What an upstream sync could bring back without failing a build. */
// oxlint-disable effecttsgo/node-builtin-import -- reads the checkout itself through git.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import { CABRICODE_TRIAGE_PLAYBOOK } from "../../apps/server/src/triage/triagePrompt.ts";
import { parseInvitationId } from "../../packages/client-runtime/src/relay/cabricodeInvitation.ts";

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

/** `path: line` of every match in `paths`, new files included. git exits 1 without one. */
const grepIn = (paths: ReadonlyArray<string>, pattern: string, exclude: ReadonlyArray<string>) =>
  git(
    [
      "grep",
      "--untracked",
      "-IE",
      pattern,
      "--",
      ...paths,
      ...exclude.map((glob) => `:(exclude,glob)${glob}`),
    ],
    [0, 1],
  ).lines.map((line) => {
    const [path, ...text] = line.split(":");
    return `${path}: ${text.join(":").trim()}`;
  });

const grep = (pattern: string, ...exclude: ReadonlyArray<string>) =>
  grepIn(SOURCES, pattern, exclude);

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

describe("upstream's names", () => {
  // Shared by every client, sent to other servers, or built into what we release.
  const PUBLISHED = [
    "packages/client-runtime/src",
    "apps/server/src/mcp/McpClientOAuth.ts",
    ".github/workflows/release*.yml",
    ".github/scripts/release-version.cjs",
    "scripts/build-desktop-artifact.ts",
  ];
  const COMMENT = /^[^:]+: (\/\/|\/\*|\*|#)/;
  const NAMES = "pingdotgg/t3code|com\\.t3tools|t3\\.codes|\\.t3/|T3 Code|T3 Connect";
  /** Runs a job in upstream's repository only, so never in ours. */
  const UPSTREAM_ONLY = "github.repository == 'pingdotgg/t3code'";

  it("are searched for where the code is", () => {
    for (const path of PUBLISHED) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
  });

  it("are in nothing that users see or that a release is made with", () => {
    const found = grepIn(PUBLISHED, NAMES, ["**/*.test.*"]).filter(
      (line) => !COMMENT.test(line) && new RegExp(NAMES).test(line.replaceAll(UPSTREAM_ONLY, "")),
    );
    expect(found).toEqual([
      // Counts stars for upstream's website, in a job with the guard above.
      expect.stringMatching(/^\.github\/workflows\/release\.yml: "https:\/\/api\.github\.com\//),
      // Parsed off the labels of linked machines, whose servers all write it.
      'packages/client-runtime/src/accessMatrix.ts: const LINKED_MACHINE_PREFIX = "T3 Code · ";',
      // Recognizes documentation links in the errors of servers.
      'packages/client-runtime/src/state/server.ts: const T3_DOCS_PATH_PREFIX = "/pingdotgg/t3code/blob/main/docs/";',
      // Sample threads for previews of the thread list.
      ...Array(4).fill(
        expect.stringMatching(/^packages\/client-runtime\/src\/threadRowPreviewThreads\.ts: /),
      ),
    ]);
  });
});

it("invites with links that every client can read", () => {
  // The cloud makes the link's path, which nothing on the way to the person may rebuild.
  const path = /invitePath: `(\/accept-invitation\?id=)\$\{id\}`/.exec(
    read("apps/cloud/src/admin/AdminService.ts"),
  );
  expect(path, "the path that the cloud answers an invitation with").not.toBeNull();
  // Ids are case-sensitive.
  expect(parseInvitationId(`https://cloud.example.com${path![1]}AbC123xyz`)).toBe("AbC123xyz");
  expect(read("apps/web/src/components/clerk/InviteMember.tsx")).toContain(
    "new URL(created.invitePath, configuredHostedAppUrl() ?? window.location.origin)",
  );
  for (const client of [
    "apps/mobile/src/features/cloud/AccountView.tsx",
    "apps/mobile-nitro/src/features/settings/AccountSignInForm.tsx",
  ]) {
    expect(read(client), client).toMatch(
      /import \{[^}]*\bparseInvitationId\b[^}]*\} from "@t3tools\/client-runtime\/relay"/,
    );
  }
});

describe("the Red Zone", () => {
  /** The last synced commit of upstream's: its newer work is not our change. */
  const baseline = /\*\*Current synced upstream baseline:\*\* `([0-9a-f]{7,40})`/.exec(
    read("FORK.md"),
  )?.[1];

  it("is compared with the baseline that FORK.md and CI name", () => {
    expect(baseline, "FORK.md names no baseline commit").toBeDefined();
    // Never skipped: without the commit nothing below would be checked.
    const { status } = git(["merge-base", "--is-ancestor", baseline!, "HEAD"], [0, 1, 128]);
    expect(
      status,
      `HEAD does not contain the baseline ${baseline}. A shallow clone lacks it: git fetch --unshallow`,
    ).toBe(0);
    const inCi = /UPSTREAM_BASELINE: ([0-9a-f]{40})\n/.exec(read(".github/workflows/ci.yml"))?.[1];
    expect(git(["rev-parse", `${baseline}^{commit}`]).lines).toEqual([inCi]);
  });

  it("holds nothing of ours but the one documented exception", () => {
    const zone = [
      "infra/relay",
      "apps/server/src/orchestration-v2",
      "apps/server/src/persistence/Migrations",
      ":(glob)packages/provider-*/**",
      ":(glob)packages/source-control-*/**",
    ];
    for (const path of zone) expect(git(["ls-files", "--", path]).lines, path).not.toEqual([]);
    const changed = git(["diff", "--name-only", "--no-renames", baseline!, "--", ...zone]).lines;
    const added = git(["ls-files", "--others", "--exclude-standard", "--", ...zone]).lines;
    expect([...changed, ...added]).toEqual(["infra/relay/testkit/story/Runner.ts"]);
  });
});
