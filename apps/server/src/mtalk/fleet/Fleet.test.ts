// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local git clone test fixture.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local git clone test fixture.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Local git clone test fixture.
import * as NodePath from "node:path";

import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { FleetIndexDb, buildSafeFtsQuery, normalizeRepoIdentifier } from "./FleetIndexDb.ts";
import { summarizeToolTurnItem } from "./FleetIndexer.ts";
import { parseReposJsonText, resolveCloneDestination } from "./FleetService.ts";

describe("mTalk FleetIndexDb & Mirror Sync", () => {
  it("indexes titles, messages, tool calls, and archived/settled threads with safe FTS5 queries", () => {
    const db = new FleetIndexDb(":memory:");
    try {
      const localEnv = EnvironmentId.make("env-local-mac");
      const thread1 = ThreadId.make("thread-live-1");
      const thread2 = ThreadId.make("thread-archived-2");
      const proj1 = ProjectId.make("proj-1");

      db.ingestFeed({
        environmentId: localEnv,
        label: "Studio Mac",
        isLocal: true,
        syncedAt: "2026-12-03T01:00:00.000Z",
        nextCursor: "2026-12-03T01:00:00.000Z",
        threads: [
          {
            threadId: thread1,
            projectId: proj1,
            projectTitle: "mtalk",
            repository: "acme/mtalk",
            title: "Refactor audio pipeline",
            branch: "feat/audio",
            archived: false,
            settled: false,
            createdAt: "2026-12-03T00:00:00.000Z",
            updatedAt: "2026-12-03T00:55:00.000Z",
          },
          {
            threadId: thread2,
            projectId: proj1,
            projectTitle: "mtalk",
            repository: "acme/mtalk",
            title: "Legacy SQLite migration cleanup",
            branch: "main",
            archived: true,
            settled: true,
            createdAt: "2026-11-20T00:00:00.000Z",
            updatedAt: "2026-11-21T00:00:00.000Z",
          },
        ],
        items: [
          {
            itemId: "msg:1",
            threadId: thread1,
            source: "user",
            text: "Please optimize the Opus encoder latency for low-bandwidth calls.",
            createdAt: "2026-12-03T00:10:00.000Z",
            updatedAt: "2026-12-03T00:10:00.000Z",
          },
          {
            itemId: "tool:1",
            threadId: thread1,
            source: "tool",
            text: "command_execution · cargo test --package opus_codec --release",
            createdAt: "2026-12-03T00:20:00.000Z",
            updatedAt: "2026-12-03T00:20:00.000Z",
          },
          {
            itemId: "msg:2",
            threadId: thread2,
            source: "assistant",
            text: "Removed stale WAL checkpoint triggers in archived cleanup.",
            createdAt: "2026-11-21T00:00:00.000Z",
            updatedAt: "2026-11-21T00:00:00.000Z",
          },
        ],
        repos: [
          {
            repository: "acme/mtalk",
            remoteUrl: "https://github.com/acme/mtalk.git",
            title: "mtalk",
            defaultBranch: "main",
            dir: null,
            path: null,
            skip: false,
            projectId: proj1,
            workspaceRoot: "/Users/dev/Documents/mtalk",
          },
        ],
      });

      // Tool-call command search hits thread1 with source="tool"
      const toolHits = db.search({ query: "opus_codec" }, localEnv);
      expect(toolHits).toHaveLength(1);
      expect(toolHits[0]?.threadId).toBe(thread1);
      expect(toolHits[0]?.source).toBe("tool");
      expect(toolHits[0]?.snippet).toContain("opus_codec");

      // Archived & settled thread is searchable by default, excluded when includeArchived=false
      const archivedHits = db.search({ query: "checkpoint triggers" }, localEnv);
      expect(archivedHits).toHaveLength(1);
      expect(archivedHits[0]?.threadId).toBe(thread2);
      expect(archivedHits[0]?.archived).toBe(true);
      expect(archivedHits[0]?.settled).toBe(true);

      const withoutArchived = db.search(
        { query: "checkpoint triggers", includeArchived: false },
        localEnv,
      );
      expect(withoutArchived).toHaveLength(0);

      // Special punctuation in queries never crashes FTS5
      expect(buildSafeFtsQuery('foo:bar "baz" (qux)*')).toBe('"foobar"* AND "baz"* AND "qux"*');
      expect(() => db.search({ query: 'foo:bar "baz" (qux)*' }, localEnv)).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("mirrors a spoke peer, serves cached snippets when the spoke sleeps, and catches up incrementally without duplicates", () => {
    const mirrorDb = new FleetIndexDb(":memory:");
    const spokeDb = new FleetIndexDb(":memory:");
    try {
      const mirrorEnv = EnvironmentId.make("env-mirror");
      const spokeEnv = EnvironmentId.make("env-spoke");
      const spokeThread = ThreadId.make("thread-spoke-42");
      const spokeProj = ProjectId.make("proj-spoke");

      // Spoke indexes its local thread + repo
      spokeDb.ingestFeed({
        environmentId: spokeEnv,
        label: "Always-On Mini",
        isLocal: true,
        syncedAt: "2026-12-03T01:00:00.000Z",
        nextCursor: "2026-12-03T01:00:00.000Z",
        threads: [
          {
            threadId: spokeThread,
            projectId: spokeProj,
            projectTitle: "billing-service",
            repository: "acme/billing-service",
            title: "Fix Stripe idempotency retry",
            branch: "fix/idempotency",
            archived: false,
            settled: false,
            createdAt: "2026-12-03T00:30:00.000Z",
            updatedAt: "2026-12-03T00:50:00.000Z",
          },
        ],
        items: [
          {
            itemId: "msg:spoke-1",
            threadId: spokeThread,
            source: "assistant",
            text: "Added deterministic idempotency key hashing for webhook replays.",
            createdAt: "2026-12-03T00:45:00.000Z",
            updatedAt: "2026-12-03T00:45:00.000Z",
          },
        ],
        repos: [
          {
            repository: "acme/billing-service",
            remoteUrl: "https://github.com/acme/billing-service.git",
            title: "billing-service",
            defaultBranch: "main",
            dir: null,
            path: null,
            skip: false,
            projectId: spokeProj,
            workspaceRoot: "/Users/dev/Dev/billing-service",
          },
        ],
      });

      // 1. Mirror pulls initial delta from spoke
      const feed1 = spokeDb.exportLocalFeed({
        localEnvironmentId: spokeEnv,
        localLabel: "Always-On Mini",
        since: null,
        limit: 500,
        generatedAt: "2026-12-03T01:05:00.000Z",
      });
      mirrorDb.ingestFeed({
        environmentId: spokeEnv,
        label: feed1.label,
        isLocal: false,
        syncedAt: "2026-12-03T01:05:00.000Z",
        nextCursor: feed1.nextCursor,
        threads: feed1.threads,
        items: feed1.items,
        repos: feed1.repos,
      });

      // Mirror sees spoke's repo in Fleet Repo Catalog
      const catalog = mirrorDb.listRepos();
      expect(catalog.map((r) => r.repository)).toContain("acme/billing-service");
      expect(catalog[0]?.presentOn[0]?.machineLabel).toBe("Always-On Mini");

      // 2. Spoke goes to sleep (unreachable)
      mirrorDb.markPeerUnreachable(spokeEnv, "Always-On Mini", "ECONNREFUSED");

      const asleepHits = mirrorDb.search({ query: "idempotency webhook" }, mirrorEnv);
      expect(asleepHits).toHaveLength(1);
      expect(asleepHits[0]?.machineLabel).toBe("Always-On Mini");
      expect(asleepHits[0]?.reachable).toBe(false);
      expect(asleepHits[0]?.lastSyncedAt).toBe("2026-12-03T01:05:00.000Z");
      expect(asleepHits[0]?.snippet).toContain("idempotency key hashing");

      // 3. Spoke wakes up with a new message, mirror pulls incremental delta
      spokeDb.ingestFeed({
        environmentId: spokeEnv,
        label: "Always-On Mini",
        isLocal: true,
        syncedAt: "2026-12-03T02:00:00.000Z",
        nextCursor: "2026-12-03T02:00:00.000Z",
        threads: [],
        items: [
          {
            itemId: "msg:spoke-2",
            threadId: spokeThread,
            source: "user",
            text: "Verified Prometheus alert threshold after deploy.",
            createdAt: "2026-12-03T01:55:00.000Z",
            updatedAt: "2026-12-03T01:55:00.000Z",
          },
        ],
        repos: [],
      });

      const cursor = mirrorDb.getPeerCursor(spokeEnv);
      const feed2 = spokeDb.exportLocalFeed({
        localEnvironmentId: spokeEnv,
        localLabel: "Always-On Mini",
        since: cursor,
        limit: 500,
        generatedAt: "2026-12-03T02:05:00.000Z",
      });
      expect(feed2.items).toHaveLength(1);
      expect(feed2.items[0]?.itemId).toBe("msg:spoke-2");

      mirrorDb.ingestFeed({
        environmentId: spokeEnv,
        label: feed2.label,
        isLocal: false,
        syncedAt: "2026-12-03T02:05:00.000Z",
        nextCursor: feed2.nextCursor,
        threads: feed2.threads,
        items: feed2.items,
        repos: feed2.repos,
      });

      const awakeHits = mirrorDb.search({ query: "Prometheus alert" }, mirrorEnv);
      expect(awakeHits).toHaveLength(1);
      expect(awakeHits[0]?.reachable).toBe(true);
      expect(awakeHits[0]?.lastSyncedAt).toBe("2026-12-03T02:05:00.000Z");

      // Verify zero duplicate items
      const status = mirrorDb.getStatus(mirrorEnv, "Laptop");
      const spokePeer = status.peers.find((p) => p.environmentId === spokeEnv);
      expect(spokePeer?.threadCount).toBe(1);
      expect(spokePeer?.itemCount).toBe(2);
    } finally {
      mirrorDb.close();
      spokeDb.close();
    }
  });

  it("parses repos.json format, normalizes repo identifiers, and resolves clone paths", () => {
    expect(normalizeRepoIdentifier("git@github.com:Acme/My-Repo.git")).toBe("acme/my-repo");
    expect(normalizeRepoIdentifier("https://github.com/Acme/My-Repo.git")).toBe("acme/my-repo");
    expect(normalizeRepoIdentifier("Acme/My-Repo")).toBe("acme/my-repo");

    const parsed = parseReposJsonText(
      JSON.stringify({
        roots: { laptop: "~/Documents", mini: "~/Dev" },
        repos: [
          { repo: "acme/core-api" },
          { repo: "acme/dotfiles", path: "~/.dotfiles" },
          { repo: "acme/frontend", dir: "web-app" },
          { repo: "acme/archived-repo", skip: true },
        ],
      }),
    );
    expect(parsed.roots.mini).toBe("~/Dev");
    expect(parsed.repos).toHaveLength(4);
    expect(parsed.repos[1]?.path).toBe("~/.dotfiles");
    expect(parsed.repos[2]?.dir).toBe("web-app");
    expect(parsed.repos[3]?.skip).toBe(true);

    // Also supports object-map `repos` format (`{ "owner/repo": { path?, dir?, skip? } }`)
    const parsedMap = parseReposJsonText(
      JSON.stringify({
        roots: { mini: "~/Dev" },
        repos: {
          "Acme/Core-Api": {},
          "Acme/Dotfiles": { path: "~/.dotfiles" },
        },
      }),
    );
    expect(parsedMap.repos).toHaveLength(2);
    expect(parsedMap.repos[0]?.repository).toBe("acme/core-api");
    expect(parsedMap.repos[1]?.path).toBe("~/.dotfiles");

    const destDefault = resolveCloneDestination({
      repository: "acme/core-api",
      config: {
        mirrorRole: "mirror",
        maxMirrorBytes: 50_000_000,
        defaultCloneRoot: "~/Dev",
        syncIntervalSeconds: 60,
        repoOverrides: [],
      },
    });
    expect(destDefault).toBe(NodePath.join(NodeOS.homedir(), "Dev", "core-api"));

    const destCustomPath = resolveCloneDestination({
      repository: "acme/dotfiles",
      catalogPath: "~/.dotfiles",
      config: {
        mirrorRole: "mirror",
        maxMirrorBytes: 50_000_000,
        defaultCloneRoot: "~/Dev",
        syncIntervalSeconds: 60,
        repoOverrides: [],
      },
    });
    expect(destCustomPath).toBe(NodePath.join(NodeOS.homedir(), ".dotfiles"));
  });

  it("summarizes tool turn items cleanly", () => {
    const cmdSummary = summarizeToolTurnItem(
      "command_execution",
      JSON.stringify({
        title: "Run tests",
        input: { command: "pnpm test src/fleet.test.ts" },
      }),
    );
    expect(cmdSummary).toContain("command_execution");
    expect(cmdSummary).toContain("pnpm test src/fleet.test.ts");

    const fileSummary = summarizeToolTurnItem(
      "file_change",
      JSON.stringify({
        files: [{ path: "apps/server/src/mtalk/fleet/FleetService.ts" }],
      }),
    );
    expect(fileSummary).toContain("FleetService.ts");
  });

  it("clones a local git repository cleanly into the resolved root", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-fleet-clone-"));
    try {
      const originBare = NodePath.join(tmpRoot, "origin.git");
      const seedDir = NodePath.join(tmpRoot, "seed");
      const targetDir = NodePath.join(tmpRoot, "clones", "demo-repo");

      NodeChildProcess.execFileSync("git", ["init", "--bare", originBare], { stdio: "ignore" });
      NodeChildProcess.execFileSync("git", ["init", seedDir], { stdio: "ignore" });
      NodeFS.writeFileSync(NodePath.join(seedDir, "README.md"), "# Demo\n", "utf8");
      NodeChildProcess.execFileSync("git", [
        "-C",
        seedDir,
        "config",
        "user.email",
        "test@example.com",
      ]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "config", "user.name", "Test"]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "add", "README.md"]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "commit", "-m", "init"], {
        stdio: "ignore",
      });
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "remote", "add", "origin", originBare]);
      NodeChildProcess.execFileSync("git", ["-C", seedDir, "push", "origin", "HEAD:main"], {
        stdio: "ignore",
      });

      NodeFS.mkdirSync(NodePath.dirname(targetDir), { recursive: true });
      NodeChildProcess.execFileSync("git", ["clone", originBare, targetDir], { stdio: "ignore" });
      expect(NodeFS.existsSync(NodePath.join(targetDir, ".git"))).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(targetDir, "README.md"), "utf8")).toBe("# Demo\n");
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
