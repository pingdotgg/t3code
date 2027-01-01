// oxlint-disable effecttsgo/node-builtin-import -- looks at the disk without the code under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { parse as parseToml } from "smol-toml";

import * as CabriCodeHarnessSync from "./CabriCodeHarnessSync.ts";

const testLayer = CabriCodeHarnessSync.layer.pipe(Layer.provideMerge(NodeServices.layer));

const makeSandbox = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cabricode-harness-"))),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const homeDir = NodePath.join(root, "home");
  const baseDir = NodePath.join(root, "cabricode");
  const stateDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(homeDir, { recursive: true });
  NodeFS.mkdirSync(stateDir, { recursive: true });
  return { root, homeDir, baseDir, stateDir, env: {} as Record<string, string | undefined> };
});

describe("CabriCodeHarnessSync", () => {
  it.effect("initializes canonical harness files without clobbering existing ones", () =>
    Effect.gen(function* () {
      const { baseDir } = yield* makeSandbox;
      const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;

      const first = yield* service.init({ baseDir });
      expect(first.created.length).toBe(3);
      expect(NodeFS.existsSync(NodePath.join(first.harnessDir, "AGENTS.md"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(first.harnessDir, "mcp.json"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(first.harnessDir, "skills"))).toBe(true);

      NodeFS.writeFileSync(NodePath.join(first.harnessDir, "AGENTS.md"), "# Custom\n");
      const second = yield* service.init({ baseDir });
      expect(second.created).toEqual([]);
      expect(NodeFS.readFileSync(NodePath.join(first.harnessDir, "AGENTS.md"), "utf8")).toBe(
        "# Custom\n",
      );
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "symlinks AGENTS.md & skills (local + org) and surgically merges MCPs across Claude, Codex, Antigravity, and OpenCode",
    () =>
      Effect.gen(function* () {
        const { homeDir, baseDir, stateDir, env } = yield* makeSandbox;
        const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;

        // Pre-populate installed harness dirs and pre-existing user state that must survive sync.
        NodeFS.mkdirSync(NodePath.join(homeDir, ".claude"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".claude.json"),
          JSON.stringify(
            {
              oauthAccount: { emailAddress: "dev@example.com" },
              mcpServers: {
                manual: { command: "echo", args: ["keep-me"] },
              },
            },
            null,
            2,
          ),
        );

        NodeFS.mkdirSync(NodePath.join(homeDir, ".codex"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".codex", "config.toml"),
          'model = "gpt-5"\n\n[mcp_servers.manual]\ncommand = "echo"\n',
        );

        NodeFS.mkdirSync(NodePath.join(homeDir, ".gemini", "config"), { recursive: true });
        // Simulate Antigravity CLI's 0-byte mcp_config.json.
        NodeFS.writeFileSync(NodePath.join(homeDir, ".gemini", "config", "mcp_config.json"), "");

        NodeFS.mkdirSync(NodePath.join(homeDir, ".config", "opencode"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(homeDir, ".config", "opencode", "opencode.json"),
          JSON.stringify({ theme: "dark" }, null, 2),
        );

        // Initialize canonical sources + local skill + org skill.
        const { harnessDir } = yield* service.init({ baseDir });
        NodeFS.writeFileSync(NodePath.join(harnessDir, "AGENTS.md"), "# Unified rules\n");
        NodeFS.mkdirSync(NodePath.join(harnessDir, "skills", "my-local-skill"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(harnessDir, "skills", "my-local-skill", "SKILL.md"),
          "# Local skill\n",
        );

        NodeFS.mkdirSync(NodePath.join(stateDir, "org-skills", "acme", "org-review"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(stateDir, "org-skills", "acme", "org-review", "SKILL.md"),
          "# Org skill\n",
        );

        NodeFS.writeFileSync(
          NodePath.join(harnessDir, "mcp.json"),
          JSON.stringify(
            {
              mcpServers: {
                github: {
                  command: "npx",
                  args: ["-y", "@modelcontextprotocol/server-github"],
                  env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" },
                },
                docs: {
                  url: "https://docs.example.test/mcp",
                  headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
                },
              },
            },
            null,
            2,
          ),
        );

        const report = yield* service.sync({ baseDir, stateDir, homeDir, env });
        expect(report.harnesses).toEqual(["claude", "codex", "antigravity", "opencode"]);
        expect(report.warnings).toEqual([]);

        // Verify instruction symlinks.
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".claude", "CLAUDE.md"))).toBe(
          NodePath.join(harnessDir, "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".codex", "AGENTS.md"))).toBe(
          NodePath.join(harnessDir, "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".gemini", "GEMINI.md"))).toBe(
          NodePath.join(harnessDir, "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".gemini", "AGENTS.md"))).toBe(
          NodePath.join(harnessDir, "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".gemini", "config", "AGENTS.md"))).toBe(
          NodePath.join(harnessDir, "AGENTS.md"),
        );
        expect(
          NodeFS.readlinkSync(NodePath.join(homeDir, ".config", "opencode", "AGENTS.md")),
        ).toBe(NodePath.join(harnessDir, "AGENTS.md"));

        // Verify skill symlinks (both local and org-synced).
        expect(
          NodeFS.readlinkSync(NodePath.join(homeDir, ".claude", "skills", "my-local-skill")),
        ).toBe(NodePath.join(harnessDir, "skills", "my-local-skill"));
        expect(NodeFS.readlinkSync(NodePath.join(homeDir, ".claude", "skills", "org-review"))).toBe(
          NodePath.join(stateDir, "org-skills", "acme", "org-review"),
        );
        expect(
          NodeFS.readlinkSync(NodePath.join(homeDir, ".gemini", "config", "skills", "org-review")),
        ).toBe(NodePath.join(stateDir, "org-skills", "acme", "org-review"));

        // Verify Claude JSON merge preserved oauthAccount and manual MCP.
        const claudeJson = JSON.parse(
          NodeFS.readFileSync(NodePath.join(homeDir, ".claude.json"), "utf8"),
        ) as Record<string, unknown>;
        expect(claudeJson.oauthAccount).toEqual({ emailAddress: "dev@example.com" });
        expect((claudeJson.mcpServers as Record<string, unknown>).manual).toEqual({
          command: "echo",
          args: ["keep-me"],
        });
        expect((claudeJson.mcpServers as Record<string, unknown>).github).toEqual({
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" },
        });
        expect((claudeJson.mcpServers as Record<string, unknown>).docs).toEqual({
          url: "https://docs.example.test/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        });

        // Verify Codex TOML merge preserved model and manual MCP.
        const codexToml = parseToml(
          NodeFS.readFileSync(NodePath.join(homeDir, ".codex", "config.toml"), "utf8"),
        ) as Record<string, unknown>;
        expect(codexToml.model).toBe("gpt-5");
        const codexMcps = codexToml.mcp_servers as Record<string, unknown>;
        expect(codexMcps.manual).toEqual({ command: "echo" });
        expect(codexMcps.github).toEqual({
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-github"],
          env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" },
        });
        expect(codexMcps.docs).toEqual({
          url: "https://docs.example.test/mcp",
          http_headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        });

        // Verify Antigravity JSON uses serverUrl for remote MCPs.
        const agyJson = JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(homeDir, ".gemini", "config", "mcp_config.json"),
            "utf8",
          ),
        ) as { mcpServers: Record<string, unknown> };
        expect(agyJson.mcpServers.docs).toEqual({
          serverUrl: "https://docs.example.test/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
        });

        // Verify OpenCode JSON uses mcp.<name> local/remote schema while preserving theme.
        const opencodeJson = JSON.parse(
          NodeFS.readFileSync(
            NodePath.join(homeDir, ".config", "opencode", "opencode.json"),
            "utf8",
          ),
        ) as { theme: string; mcp: Record<string, unknown> };
        expect(opencodeJson.theme).toBe("dark");
        expect(opencodeJson.mcp.github).toEqual({
          type: "local",
          command: ["npx", "-y", "@modelcontextprotocol/server-github"],
          environment: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_TOKEN}" },
          enabled: true,
        });
        expect(opencodeJson.mcp.docs).toEqual({
          type: "remote",
          url: "https://docs.example.test/mcp",
          headers: { Authorization: "Bearer ${DOCS_TOKEN}" },
          enabled: true,
        });

        // Removing a managed MCP and skill prunes ONLY managed entries, leaving manual ones intact.
        NodeFS.writeFileSync(
          NodePath.join(harnessDir, "mcp.json"),
          JSON.stringify({ mcpServers: { docs: { url: "https://docs.example.test/mcp" } } }),
        );
        NodeFS.rmSync(NodePath.join(harnessDir, "skills", "my-local-skill"), { recursive: true });

        const pruned = yield* service.sync({ baseDir, stateDir, homeDir, env });
        expect(pruned.removed).toContain(
          NodePath.join(homeDir, ".claude", "skills", "my-local-skill"),
        );

        const claudeAfter = JSON.parse(
          NodeFS.readFileSync(NodePath.join(homeDir, ".claude.json"), "utf8"),
        ) as { mcpServers: Record<string, unknown> };
        expect(claudeAfter.mcpServers.github).toBeUndefined();
        expect(claudeAfter.mcpServers.manual).toEqual({ command: "echo", args: ["keep-me"] });
        expect(claudeAfter.mcpServers.docs).toBeDefined();

        const codexAfter = parseToml(
          NodeFS.readFileSync(NodePath.join(homeDir, ".codex", "config.toml"), "utf8"),
        ) as { mcp_servers: Record<string, unknown> };
        expect(codexAfter.mcp_servers.github).toBeUndefined();
        expect(codexAfter.mcp_servers.manual).toEqual({ command: "echo" });
        expect(codexAfter.mcp_servers.docs).toBeDefined();
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "refuses to clobber existing user files unless --force is passed (and backs up once)",
    () =>
      Effect.gen(function* () {
        const { homeDir, baseDir, stateDir, env } = yield* makeSandbox;
        const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;

        NodeFS.mkdirSync(NodePath.join(homeDir, ".claude"), { recursive: true });
        const claudeMd = NodePath.join(homeDir, ".claude", "CLAUDE.md");
        NodeFS.writeFileSync(claudeMd, "# Hand-written file\n");

        yield* service.init({ baseDir });

        // Default: skip and warn, do not overwrite.
        const first = yield* service.sync({ baseDir, stateDir, homeDir, env });
        expect(first.skipped).toEqual([claudeMd]);
        expect(NodeFS.lstatSync(claudeMd).isSymbolicLink()).toBe(false);
        expect(NodeFS.readFileSync(claudeMd, "utf8")).toBe("# Hand-written file\n");

        // Dry-run with force: still makes zero mutations.
        const dry = yield* service.sync({
          baseDir,
          stateDir,
          homeDir,
          env,
          force: true,
          dryRun: true,
        });
        expect(dry.linked).toEqual([claudeMd]);
        expect(NodeFS.lstatSync(claudeMd).isSymbolicLink()).toBe(false);

        // Force: moves existing file to .cabricode-backup and creates symlink.
        const forced = yield* service.sync({ baseDir, stateDir, homeDir, env, force: true });
        expect(forced.linked).toEqual([claudeMd]);
        expect(NodeFS.lstatSync(claudeMd).isSymbolicLink()).toBe(true);
        expect(NodeFS.readFileSync(`${claudeMd}.cabricode-backup`, "utf8")).toBe(
          "# Hand-written file\n",
        );
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "links project-level .cabricode/AGENTS.md, skills, and mcp.json and updates .git/info/exclude",
    () =>
      Effect.gen(function* () {
        const { root } = yield* makeSandbox;
        const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;

        const projectDir = NodePath.join(root, "repo");
        NodeFS.mkdirSync(NodePath.join(projectDir, ".git", "info"), { recursive: true });
        NodeFS.mkdirSync(NodePath.join(projectDir, ".cabricode", "skills", "deploy"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(projectDir, ".cabricode", "AGENTS.md"),
          "# Repo rules\n",
        );
        NodeFS.writeFileSync(
          NodePath.join(projectDir, ".cabricode", "mcp.json"),
          JSON.stringify({ mcpServers: {} }),
        );
        NodeFS.writeFileSync(
          NodePath.join(projectDir, ".cabricode", "skills", "deploy", "SKILL.md"),
          "# Deploy\n",
        );

        const report = yield* service.linkProject({ projectDir });
        expect(report.sourceAgentsPath).toBe(NodePath.join(projectDir, ".cabricode", "AGENTS.md"));
        expect(report.gitExcludeUpdated).toBe(true);

        expect(NodeFS.readlinkSync(NodePath.join(projectDir, "AGENTS.md"))).toBe(
          NodePath.join(".cabricode", "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(projectDir, "CLAUDE.md"))).toBe(
          NodePath.join(".cabricode", "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(projectDir, "GEMINI.md"))).toBe(
          NodePath.join(".cabricode", "AGENTS.md"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(projectDir, ".mcp.json"))).toBe(
          NodePath.join(".cabricode", "mcp.json"),
        );
        expect(NodeFS.readlinkSync(NodePath.join(projectDir, ".claude", "skills", "deploy"))).toBe(
          NodePath.join("..", "..", ".cabricode", "skills", "deploy"),
        );

        const exclude = NodeFS.readFileSync(
          NodePath.join(projectDir, ".git", "info", "exclude"),
          "utf8",
        );
        expect(exclude).toContain("# cabricode-harness-start");
        expect(exclude).toContain("CLAUDE.md");
        expect(exclude).toContain(".mcp.json");
        expect(exclude).toContain(".claude/skills/deploy");
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect(
    "follows symlinked canonical skills dir and safely replaces a symlinked harness skills dir only with --force",
    () =>
      Effect.gen(function* () {
        const { root, homeDir, baseDir, stateDir, env } = yield* makeSandbox;
        const service = yield* CabriCodeHarnessSync.CabriCodeHarnessSync;

        // External git-backed ~/.agents repo symlinked into <baseDir>/harness.
        const externalSkills = NodePath.join(root, "agents-repo", "skills");
        NodeFS.mkdirSync(NodePath.join(externalSkills, "shared-skill"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(externalSkills, "shared-skill", "SKILL.md"),
          "# Shared\n",
        );

        const harnessDir = NodePath.join(baseDir, "harness");
        NodeFS.mkdirSync(harnessDir, { recursive: true });
        NodeFS.symlinkSync(externalSkills, NodePath.join(harnessDir, "skills"));
        yield* service.init({ baseDir });

        // Harness has a whole-directory symlink pointing directly to externalSkills.
        NodeFS.mkdirSync(NodePath.join(homeDir, ".gemini", "config"), { recursive: true });
        const geminiSkills = NodePath.join(homeDir, ".gemini", "config", "skills");
        NodeFS.symlinkSync(externalSkills, geminiSkills);

        // Without --force: skips instead of writing self-referential links inside externalSkills.
        const skippedReport = yield* service.sync({ baseDir, stateDir, homeDir, env });
        expect(skippedReport.skipped).toContain(geminiSkills);
        expect(NodeFS.lstatSync(geminiSkills).isSymbolicLink()).toBe(true);
        expect(NodeFS.lstatSync(NodePath.join(externalSkills, "shared-skill")).isDirectory()).toBe(
          true,
        );

        // With --force: replaces directory symlink with a real dir containing per-skill links.
        const forced = yield* service.sync({ baseDir, stateDir, homeDir, env, force: true });
        expect(forced.warnings).toEqual([]);
        expect(NodeFS.lstatSync(geminiSkills).isDirectory()).toBe(true);
        expect(NodeFS.lstatSync(geminiSkills).isSymbolicLink()).toBe(false);
        expect(NodeFS.readlinkSync(NodePath.join(geminiSkills, "shared-skill"))).toBe(
          NodePath.join(harnessDir, "skills", "shared-skill"),
        );
        // External git repo remains untouched.
        expect(NodeFS.lstatSync(NodePath.join(externalSkills, "shared-skill")).isDirectory()).toBe(
          true,
        );
      }).pipe(Effect.provide(testLayer)),
  );
});
