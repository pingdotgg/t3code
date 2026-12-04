import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  discoverClaudeSkills as discoverSkills,
  hasClaudeAuthenticationOverride,
} from "./ClaudeSkills.ts";
import { planClaudeSkillDispatch } from "./ClaudeSkillDispatch.ts";

// Windows makes the managed directory fixture-controlled without reading host policy or skills.
const discoverClaudeSkills = (
  ...[config, cwd, environment = {}]: Parameters<typeof discoverSkills>
) =>
  discoverSkills(config, cwd, environment).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
  );

const writeSkill = Effect.fn(function* (
  skillsDir: string,
  directoryName: string,
  contents: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillDir = path.join(skillsDir, directoryName);
  yield* fs.makeDirectory(skillDir, { recursive: true });
  yield* fs.writeFileString(path.join(skillDir, "SKILL.md"), contents);
});

it.layer(NodeServices.layer)("discoverClaudeSkills", (it) => {
  it.effect("discovers the signed-in account's synced org skills under anthropic-skills", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const org = "11111111-1111-4111-8111-111111111111";
      const account = "22222222-2222-4222-8222-222222222222";
      const synced = path.join(configDir, "skills", "synced");
      yield* writeSkill(
        path.join(synced, `${org}_${account}`),
        "pdf",
        "---\ndescription: PDFs.\n---\n",
      );
      yield* writeSkill(
        path.join(synced, `33333333-3333-4333-8333-333333333333_${account}`),
        "other-org",
        "# Other org",
      );
      yield* fs.writeFileString(
        path.join(configDir, ".claude.json"),
        JSON.stringify({
          oauthAccount: { organizationUuid: org.toUpperCase(), accountUuid: account },
        }),
      );

      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);
      yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${account}`), "");
      yield* writeSkill(path.join(synced, `${org}_${account}`), "pdf.v2", "# Unsupported name");
      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(skills, [
        {
          name: "anthropic-skills:pdf",
          path: path.join(synced, `${org}_${account}`, "pdf", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "PDFs.",
        },
      ]);
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"syncClaudeAiSkills":false}',
      );
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }), []);
      yield* fs.writeFileString(path.join(configDir, "settings.json"), "{}");
      const tokenAccount = "55555555-5555-4555-8555-555555555555";
      yield* writeSkill(path.join(synced, `${org}_${tokenAccount}`), "token-skill", "# Token");
      yield* fs.writeFileString(path.join(synced, `.bucket-${org}_${tokenAccount}`), "");
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          CLAUDE_CODE_OAUTH_TOKEN: "token",
          CLAUDE_CODE_ACCOUNT_UUID: tokenAccount,
        })).map((skill) => skill.name),
        ["anthropic-skills:token-skill"],
      );
    }),
  );

  it.effect("picks the session org's synced bucket and reserves its namespace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const storedOrg = "11111111-1111-4111-8111-111111111111";
      const sessionOrg = "44444444-4444-4444-8444-444444444444";
      const account = "22222222-2222-4222-8222-222222222222";
      const synced = path.join(configDir, "skills", "synced");
      const bucket = path.join(synced, `${sessionOrg}_${account}`);
      yield* writeSkill(path.join(synced, `${storedOrg}_${account}`), "stored-org", "# Stored");
      yield* writeSkill(bucket, "pdf", "---\ndescription: Synced PDFs.\n---\n");
      yield* fs.writeFileString(path.join(synced, `.bucket-${sessionOrg}_${account}`), "");
      yield* writeSkill(bucket, "docs", "# Docs");
      yield* writeSkill(bucket, "xlsx", "# Sheets");
      const local = path.join(configDir, "skills");
      yield* writeSkill(local, "anthropic-skills", "---\ndescription: Local docs.\n---\n");
      yield* writeSkill(local, "notes", "---\nname: anthropic-skills:notes\n---\n");
      const plugin = path.join(configDir, "plugins", "cache", "shop", "anthropic-skills");
      yield* writeSkill(
        path.join(plugin, "skills"),
        "pdf",
        "---\ndescription: Plugin PDFs.\n---\n",
      );
      yield* writeSkill(path.join(plugin, "skills"), "zip", "# Zip");
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"name":"anthropic-skills"}',
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: { "anthropic-skills@shop": [{ scope: "user", installPath: plugin }] },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          enabledPlugins: { "anthropic-skills@shop": true },
          skillOverrides: { "anthropic-skills:docs": "off", xlsx: "off", zip: "off" },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, ".claude.json"),
        JSON.stringify({ oauthAccount: { organizationUuid: storedOrg, accountUuid: account } }),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
        CLAUDE_CODE_ORGANIZATION_UUID: sessionOrg,
      });
      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled, skill.description ?? null]),
        [
          ["anthropic-skills:docs", false, null],
          ["anthropic-skills:pdf", true, "Synced PDFs."],
          ["anthropic-skills:xlsx", false, null],
          ["anthropic-skills:zip", true, null],
        ],
      );
    }),
  );

  it.effect("discovers enabled plugin skills with manifest names and ignores skill overrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const plugin = path.join(configDir, "plugins", "cache", "shop", "plugin", "1.0.0");
      const disabled = path.join(configDir, "plugins", "disabled");
      yield* writeSkill(path.join(disabled, "skills"), "hidden", "# Hidden");
      yield* writeSkill(path.join(plugin, "skills"), "plain", "# Plain");
      yield* writeSkill(
        path.join(plugin, "engineering"),
        "review",
        "---\nname: review-alias\ndescription: Review changes.\ndisable-model-invocation: true\nuser-invocable: false\n---\n",
      );
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"name":"manifest-plugin","skills":["./engineering/review"]}',
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "plugin@shop": [{ scope: "user", installPath: plugin }],
            "disabled@shop": [{ scope: "user", installPath: disabled }],
            "unconfigured@shop": [{ scope: "user", installPath: disabled }],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"disabled@shop":false,"uninstalled@shop":true,"other@shop":["^1.0.0"]},"skillOverrides":{"manifest-plugin:plain":"off"}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(skills, [
        {
          name: "manifest-plugin:plain",
          path: path.join(plugin, "skills", "plain", "SKILL.md"),
          enabled: true,
          scope: "user",
        },
        {
          name: "manifest-plugin:review-alias",
          path: path.join(plugin, "engineering", "review", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Review changes.",
          userInvocationOnly: true,
          userInvocable: false,
        },
      ]);
    }),
  );

  it.effect("loads only the skills a non-strict marketplace entry declares", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const marketplace = path.join(tempDir, "marketplace");
      const marketplaceJson = JSON.stringify({
        name: "shared-root",
        plugins: [
          { name: "collection-a", source: "./", strict: false, skills: ["./skills/skill-one"] },
          { name: "collection-b", source: "./", strict: false, skills: ["./skills/skill-two"] },
        ],
      });
      // `claude plugin install` copies the whole repository into each plugin's cache folder.
      const installs = ["collection-a", "collection-b"].map((name) =>
        path.join(configDir, "plugins", "cache", "shared-root", name, "abc123"),
      );
      for (const root of [marketplace, ...installs]) {
        yield* writeSkill(path.join(root, "skills"), "skill-one", "# One");
        yield* writeSkill(path.join(root, "skills"), "skill-two", "# Two");
        yield* fs.makeDirectory(path.join(root, ".claude-plugin"), { recursive: true });
        yield* fs.writeFileString(
          path.join(root, ".claude-plugin", "marketplace.json"),
          marketplaceJson,
        );
      }
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "known_marketplaces.json"),
        JSON.stringify({
          "shared-root": {
            source: { source: "directory", path: marketplace },
            installLocation: marketplace,
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          version: 2,
          plugins: {
            "collection-a@shared-root": [{ scope: "user", installPath: installs[0] }],
            "collection-b@shared-root": [{ scope: "user", installPath: installs[1] }],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"collection-a@shared-root":true,"collection-b@shared-root":true}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["collection-a:skill-one", "collection-b:skill-two"],
      );
    }),
  );

  it.effect("merges plugin enablement and selects installs in native registry order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const nestedWorkspace = path.join(workspace, "packages", "app");
      const aliasedWorkspace = path.join(tempDir, "aliased-workspace");
      const userInstall = path.join(configDir, "plugins", "user");
      const projectInstall = path.join(configDir, "plugins", "project");
      const localInstall = path.join(configDir, "plugins", "local");
      const managedInstall = path.join(configDir, "plugins", "managed");
      yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
      yield* fs.makeDirectory(nestedWorkspace, { recursive: true });
      yield* fs.symlink(workspace, aliasedWorkspace);
      for (const install of [userInstall, projectInstall, localInstall, managedInstall]) {
        yield* writeSkill(path.join(install, "skills"), "review", "# Review");
      }
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "plugin@shop": [
              { scope: "project", projectPath: aliasedWorkspace, installPath: localInstall },
              { scope: "project", projectPath: workspace, installPath: projectInstall },
              { scope: "user", installPath: userInstall },
              { scope: "managed", installPath: managedInstall },
            ],
            "local@shop": [
              { scope: "local", projectPath: workspace, installPath: localInstall },
              { scope: "project", projectPath: workspace, installPath: projectInstall },
              { scope: "managed", installPath: path.join(configDir, "plugins", "missing") },
              { scope: "managed", installPath: managedInstall },
              { scope: "user", installPath: userInstall },
            ],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":false}}',
      );
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        '{"enabledPlugins":{"plugin@shop":false,"local@shop":true,"other@shop":["^1.0.0"]}}',
      );
      const projectSettings = yield* discoverClaudeSkills({ homePath: configDir }, workspace);
      assert.deepEqual(
        projectSettings.map((skill) => [skill.name, skill.scope, skill.path]),
        [["local:review", "project", path.join(localInstall, "skills", "review", "SKILL.md")]],
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, nestedWorkspace)).map((skill) => [
          skill.name,
          skill.scope,
          skill.path,
        ]),
        [["plugin:review", "project", path.join(projectInstall, "skills", "review", "SKILL.md")]],
      );
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":false},"skillOverrides":{"invalid":"bogus"}}',
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, workspace),
        projectSettings,
      );
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      const localSettings = yield* discoverClaudeSkills({ homePath: configDir }, workspace);
      assert.deepEqual(
        localSettings.map((skill) => [skill.name, skill.scope, skill.path]),
        [
          ["local:review", "project", path.join(localInstall, "skills", "review", "SKILL.md")],
          ["plugin:review", "project", path.join(projectInstall, "skills", "review", "SKILL.md")],
        ],
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, nestedWorkspace),
        localSettings,
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, aliasedWorkspace),
        localSettings,
      );
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"enabledPlugins":{"local@shop":["^1.0.0"]}}',
      );
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, workspace), []);
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true,"local@shop":true}}',
      );
      const separateRepository = path.join(workspace, "separate");
      yield* fs.makeDirectory(path.join(separateRepository, ".git"), { recursive: true });
      for (const cwd of [undefined, path.join(tempDir, "elsewhere"), separateRepository]) {
        const elsewhere = yield* discoverClaudeSkills({ homePath: configDir }, cwd);
        assert.deepEqual(
          elsewhere.map((skill) => [skill.name, skill.scope, skill.path]),
          [
            ["local:review", "user", path.join(managedInstall, "skills", "review", "SKILL.md")],
            ["plugin:review", "user", path.join(userInstall, "skills", "review", "SKILL.md")],
          ],
        );
      }
      const worktree = path.join(tempDir, "worktree");
      const worktreeGitDirectory = path.join(workspace, ".git", "worktrees", "fixture");
      yield* fs.makeDirectory(worktree);
      yield* fs.makeDirectory(worktreeGitDirectory, { recursive: true });
      yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDirectory}\n`);
      yield* fs.writeFileString(path.join(worktreeGitDirectory, "commondir"), "../..\n");
      yield* fs.writeFileString(
        path.join(worktreeGitDirectory, "gitdir"),
        path.join(worktree, ".git"),
      );
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, worktree),
        localSettings,
      );
      const linkedWorktree = path.join(tempDir, "linked-worktree");
      yield* fs.symlink(worktree, linkedWorktree);
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, linkedWorktree),
        localSettings,
      );
    }),
  );

  it.effect("finds a project plugin from a worktree whose name ends in Unicode whitespace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" }),
      );
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const projectInstall = path.join(configDir, "plugins", "project");
      yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
      yield* writeSkill(path.join(projectInstall, "skills"), "review", "# Review");
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "plugin@shop": [
              { scope: "project", projectPath: workspace, installPath: projectInstall },
            ],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true}}',
      );
      // Git keeps Unicode whitespace such as U+3000 at the end of a worktree's name.
      const worktree = path.join(tempDir, "feature\u3000");
      const worktreeGitDirectory = path.join(workspace, ".git", "worktrees", "feature\u3000");
      yield* fs.makeDirectory(worktree);
      yield* fs.makeDirectory(worktreeGitDirectory, { recursive: true });
      yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDirectory}\n`);
      yield* fs.writeFileString(path.join(worktreeGitDirectory, "commondir"), "../..\n");
      yield* fs.writeFileString(
        path.join(worktreeGitDirectory, "gitdir"),
        `${path.join(worktree, ".git")}\n`,
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, worktree);
      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.scope, skill.path]),
        [["plugin:review", "project", path.join(projectInstall, "skills", "review", "SKILL.md")]],
      );
    }),
  );

  it.effect("resolves each install record's project repository once per discovery", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Real path: macOS temp dirs sit behind a /var -> /private/var symlink.
      const tempDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" }),
      );
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const otherProject = path.join(tempDir, "other", "packages", "app");
      const sameRepoProject = path.join(workspace, "packages", "app");
      yield* fs.makeDirectory(path.join(workspace, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(tempDir, "other", ".git"), { recursive: true });
      yield* fs.makeDirectory(otherProject, { recursive: true });
      yield* fs.makeDirectory(sameRepoProject, { recursive: true });
      const elsewhereInstall = path.join(configDir, "plugins", "elsewhere");
      const sameRepoInstall = path.join(configDir, "plugins", "same-repo");
      yield* writeSkill(path.join(elsewhereInstall, "skills"), "elsewhere", "# Elsewhere");
      yield* writeSkill(path.join(sameRepoInstall, "skills"), "same-repo", "# Same repo");
      const records = Array.from({ length: 4 }, () => ({
        scope: "project",
        projectPath: otherProject,
        installPath: elsewhereInstall,
      }));
      const plugins = ["a@shop", "b@shop", "c@shop"];
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            ...Object.fromEntries(plugins.map((key) => [key, records])),
            "d@shop": [
              { scope: "project", projectPath: sameRepoProject, installPath: sameRepoInstall },
            ],
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          enabledPlugins: Object.fromEntries([...plugins, "d@shop"].map((key) => [key, true])),
        }),
      );

      const probed: Array<string> = [];
      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          exists: (target) => {
            probed.push(target);
            return fs.exists(target);
          },
        }),
      );
      assert.strictEqual(
        probed.filter((target) => target === path.join(otherProject, ".git")).length,
        1,
      );
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["d:same-repo"],
      );
    }),
  );

  it.effect("publishes and dispatches canonical plugin folder names regardless of aliases", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const plugin = path.join(configDir, "plugins", "installed");
      yield* writeSkill(path.join(plugin, "skills"), "review", "---\nname: review-alias\n---\n");
      yield* writeSkill(path.join(plugin, "skills"), "alias", "---\nname: dot.alias\n---\n");
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "plugin@shop": [{ scope: "user", installPath: plugin }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        planClaudeSkillDispatch(
          "$plugin:alias focus on auth",
          new Map(skills.map((skill) => [skill.name, skill])),
        ),
        {
          leadingText: undefined,
          commandText: "/plugin:alias focus on auth",
        },
      );
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["plugin:alias", "plugin:review"],
      );
    }),
  );

  it.effect("uses the native cache root, root-skill fallback and manifest path boundaries", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(workspace, "config");
      const pluginsDir = path.join(workspace, "plugin-cache");
      const plugin = path.join(pluginsDir, "installed");
      const outside = path.join(workspace, "outside");
      yield* writeSkill(pluginsDir, "installed", "---\nname: plugin:root.alias\n---\n");
      yield* fs.makeDirectory(configDir);
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"plugin@shop":true}}',
      );
      yield* fs.writeFileString(
        path.join(pluginsDir, "installed_plugins.json"),
        JSON.stringify({ plugins: { "plugin@shop": [{ scope: "user", installPath: plugin }] } }),
      );
      const environment = { CLAUDE_CODE_PLUGIN_CACHE_DIR: "plugin-cache" };
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, workspace, environment)).map(
          (skill) => skill.name,
        ),
        ["plugin:root-alias"],
      );

      yield* writeSkill(path.join(plugin, "skills"), "plain", "# Plain");
      yield* writeSkill(plugin, "custom", "---\nname: custom.review\n---\n");
      yield* writeSkill(outside, "escaped", "# Outside");
      yield* fs.symlink(outside, path.join(plugin, "escape"));
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"));
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"skills":["./custom","./escape","../../outside"]}',
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, workspace, environment)).map(
          (skill) => skill.name,
        ),
        ["plugin:custom-review", "plugin:plain"],
      );
    }),
  );

  it.effect("discovers skills from the current account's claude.ai synced plugins", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const synced = path.join(configDir, "plugins", "synced");
      const organization = "11111111-2222-4333-8444-555555555555";
      const writeBucket = Effect.fn(function* (account: string, skillSuffix = "") {
        const bucket = path.join(synced, `${organization}_${account}`);
        const plugins = [
          {
            pluginId: "plugin_01pstack",
            name: "pstack",
            directory: "pstack",
            skill: "poteto-mode",
          },
          {
            pluginId: "plugin_01design",
            name: "0f6a7c9e-1111-4222-8333-444444444444",
            generation: 2,
            directory: "0f6a7c9e-1111-4222-8333-444444444444~g2",
            prefix: "design",
            skill: "design-critique",
          },
        ];
        for (const plugin of plugins) {
          const pluginDir = path.join(bucket, plugin.directory);
          yield* writeSkill(path.join(pluginDir, "skills"), plugin.skill + skillSuffix, "# Synced");
          yield* fs.makeDirectory(path.join(pluginDir, ".claude-plugin"));
          yield* fs.writeFileString(
            path.join(pluginDir, ".claude-plugin", "plugin.json"),
            JSON.stringify({ name: plugin.prefix ?? plugin.name }),
          );
        }
        yield* fs.writeFileString(
          path.join(bucket, "manifest.json"),
          JSON.stringify({
            lastUpdated: 1761990000000,
            plugins: plugins.map(({ pluginId, name, generation }) => ({
              pluginId,
              name,
              ...(generation ? { generation } : {}),
            })),
          }),
        );
        yield* fs.writeFileString(path.join(synced, `.bucket-${organization}_${account}`), "");
        return bucket;
      });
      const bucket = yield* writeBucket("66666666-7777-4888-9999-aaaaaaaaaaaa");
      yield* writeBucket("77777777-8888-4999-aaaa-bbbbbbbbbbbb", "-other-account");
      yield* fs.writeFileString(
        path.join(configDir, ".claude.json"),
        JSON.stringify({
          oauthAccount: {
            organizationUuid: organization,
            accountUuid: "66666666-7777-4888-9999-aaaaaaaaaaaa",
          },
        }),
      );

      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {})).map((skill) => [
          skill.name,
          skill.path,
        ]),
        [
          [
            "design:design-critique",
            path.join(
              bucket,
              "0f6a7c9e-1111-4222-8333-444444444444~g2",
              "skills",
              "design-critique",
              "SKILL.md",
            ),
          ],
          ["pstack:poteto-mode", path.join(bucket, "pstack", "skills", "poteto-mode", "SKILL.md")],
        ],
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          CLAUDE_CODE_PLUGIN_CACHE_DIR: path.join(configDir, "relocated-cache"),
        })).map((skill) => skill.name),
        ["design:design-critique", "pstack:poteto-mode"],
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          CLAUDE_CODE_OAUTH_TOKEN: "token",
          CLAUDE_CODE_ACCOUNT_UUID: "77777777-8888-4999-aaaa-bbbbbbbbbbbb",
        })).map((skill) => skill.name),
        ["design:design-critique-other-account", "pstack:poteto-mode-other-account"],
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"pstack@synced":false}}',
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {})).map(
          (skill) => skill.name,
        ),
        ["design:design-critique"],
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"syncClaudeAiPlugins":false}',
      );
      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, undefined, {}), []);
    }),
  );

  it.effect("gives a synced namespace to an installed plugin, then the first synced row", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const configDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const bucketName = "11111111-2222-4333-8444-555555555555_unbound";
      const synced = path.join(configDir, "plugins", "synced");
      const bucket = path.join(synced, bucketName);
      for (const [directory, prefix, skill] of [
        ["pstack", "pstack", "poteto-mode"],
        ["pstack-copy", "pstack", "copied"],
        ["tools", "tools", "synced-tool"],
        ["a_b", undefined, "renamed"],
        ["PSTACK", "PSTACK", "shouted"],
      ] as const) {
        yield* writeSkill(path.join(bucket, directory, "skills"), skill, "# Synced");
        if (prefix === undefined) continue;
        yield* fs.makeDirectory(path.join(bucket, directory, ".claude-plugin"));
        yield* fs.writeFileString(
          path.join(bucket, directory, ".claude-plugin", "plugin.json"),
          JSON.stringify({ name: prefix }),
        );
      }
      yield* fs.writeFileString(
        path.join(bucket, "manifest.json"),
        JSON.stringify({
          plugins: ["pstack", "pstack-copy", "tools", "a:b. ", "PSTACK", "no-id"].map(
            (name, index) => (name === "no-id" ? { name } : { pluginId: `plugin_0${index}`, name }),
          ),
        }),
      );
      yield* fs.writeFileString(path.join(synced, `.bucket-${bucketName}`), "");
      const installed = path.join(configDir, "plugins", "cache", "shop", "tools");
      yield* writeSkill(path.join(installed, "skills"), "installed-tool", "# Installed");
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({
          plugins: {
            "tools@shop": [{ scope: "user", installPath: installed }],
            "pstack@shop": [{ scope: "user", installPath: path.join(configDir, "missing") }],
          },
        }),
      );
      const names = (enabled: boolean) =>
        Effect.gen(function* () {
          yield* fs.writeFileString(
            path.join(configDir, "settings.json"),
            JSON.stringify({ enabledPlugins: { "tools@shop": enabled, "pstack@shop": true } }),
          );
          const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
            CLAUDE_CODE_ORGANIZATION_UUID: "11111111-2222-4333-8444-555555555555",
            CLAUDE_CODE_ACCOUNT_UUID: "not-a-uuid",
          });
          return skills.map((skill) => skill.name);
        });

      assert.deepEqual(yield* names(true), [
        "a_b:renamed",
        "pstack:poteto-mode",
        "tools:installed-tool",
      ]);
      assert.deepEqual(yield* names(false), [
        "a_b:renamed",
        "pstack:poteto-mode",
        "tools:synced-tool",
      ]);
      yield* writeSkill(path.join(bucket, "no-id", "skills"), "unlisted", "# Synced");
      assert.notInclude(
        (yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          CLAUDE_CODE_ORGANIZATION_UUID: "11111111-2222-4333-8444-555555555555",
        })).map((skill) => skill.name),
        "no-id:unlisted",
      );
    }),
  );

  it.effect("hides synced plugins from local settings but not shared project settings", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const bucketName =
        "11111111-2222-4333-8444-555555555555_66666666-7777-4888-9999-aaaaaaaaaaaa";
      const synced = path.join(configDir, "plugins", "synced");
      yield* writeSkill(path.join(synced, bucketName, "pstack", "skills"), "poteto-mode", "# S");
      yield* fs.writeFileString(
        path.join(synced, bucketName, "manifest.json"),
        '{"plugins":[{"pluginId":"plugin_01pstack","name":"pstack"}]}',
      );
      yield* fs.writeFileString(path.join(synced, `.bucket-${bucketName}`), "");
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        '{"syncClaudeAiPlugins":false}',
      );
      const environment = {
        CLAUDE_CODE_ORGANIZATION_UUID: "11111111-2222-4333-8444-555555555555",
        CLAUDE_CODE_ACCOUNT_UUID: "66666666-7777-4888-9999-AAAAAAAAAAAA",
      };
      const names = Effect.map(
        discoverClaudeSkills({ homePath: configDir }, workspace, environment),
        (skills) => skills.map((skill) => skill.name),
      );
      assert.deepEqual(yield* names, ["pstack:poteto-mode"]);
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{"syncClaudeAiPlugins":false}',
      );
      assert.deepEqual(yield* names, []);
    }),
  );

  it.effect("discovers inline plugins from CLAUDE_CODE_PLUGIN_DIRS over installed namesakes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(workspace, "config");
      const named = path.join(workspace, "named");
      const unnamed = path.join(workspace, "unnamed");
      const inherited = path.join(workspace, "inherited");
      const muted = path.join(workspace, "muted");
      const installed = path.join(workspace, "installed-acme");
      yield* fs.makeDirectory(path.join(named, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(named, ".claude-plugin", "plugin.json"),
        '{"name":"acme"}',
      );
      yield* writeSkill(path.join(named, "skills"), "qa", "---\ndescription: QA a ticket\n---\n");
      yield* writeSkill(path.join(installed, "skills"), "old", "# Old");
      yield* writeSkill(path.join(unnamed, "skills"), "lint", "# Lint");
      yield* writeSkill(path.join(muted, "skills"), "hidden", "# Hidden");
      const quiet = path.join(workspace, "quiet");
      yield* fs.makeDirectory(path.join(quiet, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(quiet, ".claude-plugin", "plugin.json"),
        '{"name":"quiet","defaultEnabled":false}',
      );
      yield* writeSkill(path.join(quiet, "skills"), "hush", "# Hush");
      const bundle = path.join(workspace, "bundle");
      yield* fs.makeDirectory(path.join(bundle, "tools", ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(bundle, "tools", ".claude-plugin", "plugin.json"),
        '{"name":"tools"}',
      );
      yield* writeSkill(path.join(bundle, "tools", "skills"), "fmt", "# Fmt");
      yield* writeSkill(path.join(bundle, "loose", "skills"), "ignored", "# Ignored");
      yield* writeSkill(path.join(inherited, "skills"), "stale", "# Stale");
      yield* writeSkill(path.join(workspace, "relative", "skills"), "skipped", "# Skipped");
      yield* fs.makeDirectory(path.join(configDir, "plugins"), { recursive: true });
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "acme@shop": [{ scope: "user", installPath: installed }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          enabledPlugins: { "acme@shop": true, "muted@inline": false },
          env: {
            CLAUDE_CODE_PLUGIN_DIRS: [named, "relative", ` ${unnamed} `, muted, quiet, bundle].join(
              ";",
            ),
          },
        }),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
        CLAUDE_CODE_PLUGIN_DIRS: inherited,
      });
      assert.deepEqual(
        skills.map(({ name, scope, description }) => ({ name, scope, description })),
        [
          { name: "acme:qa", scope: "user", description: "QA a ticket" },
          { name: "tools:fmt", scope: "user", description: undefined },
          { name: "unnamed:lint", scope: "user", description: undefined },
        ],
      );

      // Managed enabledPlugins entries lock their plugin name against inline copies.
      const programFiles = path.join(workspace, "program-files");
      yield* fs.makeDirectory(path.join(programFiles, "ClaudeCode"), { recursive: true });
      yield* fs.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        '{"enabledPlugins":{"acme@shop":true}}',
      );
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: path.join(workspace, "empty") }, workspace, {
          CLAUDE_CODE_PLUGIN_DIRS: [named, unnamed].join(";"),
          ProgramFiles: programFiles,
        })).map((skill) => skill.name),
        ["unnamed:lint"],
      );

      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: path.join(workspace, "empty") }, workspace, {
          CLAUDE_CODE_PLUGIN_DIRS: inherited,
        })).map((skill) => skill.name),
        ["inherited:stale"],
      );
    }),
  );

  it.effect("discovers inline plugins from --plugin-dir launch args", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(workspace, "config");
      const named = path.join(workspace, "named");
      yield* fs.makeDirectory(path.join(named, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(named, ".claude-plugin", "plugin.json"),
        '{"name":"acme"}',
      );
      yield* writeSkill(path.join(named, "skills"), "qa", "---\ndescription: QA a ticket\n---\n");
      yield* writeSkill(path.join(workspace, "local", "skills"), "lint", "# Lint");
      const bundle = path.join(workspace, "bundle");
      yield* fs.makeDirectory(path.join(bundle, "tools", ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(bundle, "tools", ".claude-plugin", "plugin.json"),
        '{"name":"tools"}',
      );
      yield* writeSkill(path.join(bundle, "tools", "skills"), "fmt", "# Fmt");
      yield* writeSkill(path.join(workspace, "muted", "skills"), "hidden", "# Hidden");
      yield* fs.makeDirectory(configDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({ enabledPlugins: { "muted@inline": false } }),
      );

      const launchArgs = `--plugin-dir ${named} --plugin-dir=local --model sonnet --plugin-dir ${bundle} --plugin-dir muted`;
      const skills = yield* discoverClaudeSkills({ homePath: configDir, launchArgs }, workspace);
      assert.deepEqual(
        skills.map(({ name, scope, description }) => ({ name, scope, description })),
        [
          { name: "acme:qa", scope: "user", description: "QA a ticket" },
          { name: "local:lint", scope: "user", description: undefined },
          { name: "tools:fmt", scope: "user", description: undefined },
        ],
      );
      // Without a cwd, a relative --plugin-dir has nothing to resolve against.
      assert.deepEqual(
        (yield* discoverClaudeSkills({ homePath: configDir, launchArgs })).map(
          (skill) => skill.name,
        ),
        ["acme:qa", "tools:fmt"],
      );
    }),
  );

  it.effect("discovers user and project skills with frontmatter metadata", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "codex-review",
        [
          "---",
          "name: codex-review",
          "description: Ask Codex for a review.",
          "---",
          "",
          "# Body",
        ].join("\n"),
      );
      yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "deploy",
        ["---", "name: deploy", "description: Deploy the app.", "---", "", "# Deploy"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(skills, [
        {
          name: "codex-review",
          path: path.join(configDir, "skills", "codex-review", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Ask Codex for a review.",
        },
        {
          name: "deploy",
          path: path.join(workspace, ".claude", "skills", "deploy", "SKILL.md"),
          enabled: true,
          scope: "project",
          description: "Deploy the app.",
        },
      ]);
    }),
  );

  it.effect("discovers skills from the instance's --add-dir launch args", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");
      const extraDir = path.join(workspace, "extra skills");
      yield* fs.makeDirectory(workspace, { recursive: true });
      yield* writeSkill(
        path.join(extraDir, ".claude", "skills"),
        "demo",
        ["---", "description: From an additional directory.", "---"].join("\n"),
      );

      assert.deepEqual(yield* discoverClaudeSkills({ homePath: configDir }, workspace), []);
      for (const launchArgs of [
        `--add-dir "${extraDir}"`,
        `--add-dir="${extraDir}"`,
        '--add-dir "extra skills"',
        '--add-dir="extra skills"',
        `--add-dir missing --add-dir "${extraDir}"`,
        `--add-dir "${extraDir}" --add-dir missing`,
        `--add-dir missing "${extraDir}"`,
      ]) {
        const settings = { homePath: configDir, launchArgs };
        const skills = yield* discoverClaudeSkills(settings, workspace);
        assert.deepEqual(skills, [
          {
            name: "demo",
            path: path.join(extraDir, ".claude", "skills", "demo", "SKILL.md"),
            enabled: true,
            scope: "project",
            description: "From an additional directory.",
          },
        ]);
      }
      const settings = { homePath: configDir, launchArgs: `--add-dir "${extraDir}"` };
      const skills = yield* discoverClaudeSkills(settings, workspace);
      assert.deepEqual(
        planClaudeSkillDispatch(
          "$demo",
          new Map(skills.map((skill) => [skill.name, { path: skill.path }])),
        ),
        {
          leadingText: undefined,
          commandText: "/demo",
        },
      );
      yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "demo",
        "---\ndescription: Project copy.\n---",
      );
      const projectSkills = yield* discoverClaudeSkills(settings, workspace);
      assert.equal(projectSkills[0]?.description, "Project copy.");
      for (const launchArgs of ["--add-dir", '--add-dir=""', '--add-dir "extra skills"']) {
        const settings = { homePath: configDir, launchArgs };
        assert.deepEqual(yield* discoverClaudeSkills(settings), []);
      }
    }),
  );

  it.effect("prefers managed then user skills on collisions, even with a stray .agents copy", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "deploy",
        ["---", "name: deploy", "description: User deploy.", "---"].join("\n"),
      );
      yield* writeSkill(
        path.join(workspace, ".agents", "skills"),
        "deploy",
        ["---", "name: deploy", "description: Agents deploy.", "---"].join("\n"),
      );
      yield* writeSkill(
        path.join(workspace, ".claude", "skills"),
        "deploy",
        ["---", "name: deploy", "description: Claude deploy.", "---"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(skills, [
        {
          name: "deploy",
          path: path.join(configDir, "skills", "deploy", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "User deploy.",
        },
      ]);

      const programFiles = path.join(tempDir, "Program Files");
      const programData = path.join(tempDir, "ProgramData");
      yield* writeSkill(
        path.join(programData, "ClaudeCode", ".claude", "skills"),
        "legacy-only",
        "# Legacy skills must not be discovered",
      );
      yield* fs.writeFileString(
        path.join(programData, "ClaudeCode", "managed-settings.json"),
        '{"skillOverrides":{"deploy":"off"}}',
      );
      for (const ProgramFiles of [undefined, "", programFiles]) {
        const legacySkills = yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
          PROGRAMDATA: programData,
          ...(ProgramFiles !== undefined ? { ProgramFiles } : {}),
        });
        assert.deepEqual(
          legacySkills,
          skills.map((skill) => ({ ...skill, enabled: false })),
        );
      }
      yield* writeSkill(
        path.join(programFiles, "ClaudeCode", ".claude", "skills"),
        "deploy",
        ["---", "name: deploy", "description: Managed deploy.", "---"].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"skillOverrides":{"deploy":"off"}}',
      );
      yield* fs.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        '{"skillOverrides":{"deploy":"on"}}',
      );
      const managedSkills = yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
        ProgramFiles: programFiles,
        PROGRAMDATA: programData,
      });

      assert.deepEqual(managedSkills, [
        {
          name: "deploy",
          path: path.join(programFiles, "ClaudeCode", ".claude", "skills", "deploy", "SKILL.md"),
          enabled: true,
          scope: "user",
          description: "Managed deploy.",
        },
      ]);
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, workspace, {
          PROGRAMFILES: ` ${programFiles} `,
          PROGRAMDATA: programData,
        }),
        managedSkills,
      );
    }),
  );

  it.effect("recovers colon-bearing descriptions with invocation metadata intact", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      for (const [description, comment] of [
        ["Browser automation + AI test authoring via kane-cli: run browser objectives, ...", ""],
        ['Read C:\\skills\\guide#tag: continue with "quoted".', " # trailing: comment"],
      ] as const) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          "kane-cli",
          [
            "---",
            "name: frontmatter-alias",
            `description: ${description}${comment}`,
            "allowed-tools: [Read, Write]",
            "disable-model-invocation: yes",
            "user-invocable: no",
            "---",
          ].join("\n"),
        );

        const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined);

        assert.deepEqual(skills, [
          {
            name: "kane-cli",
            path: path.join(configDir, "skills", "kane-cli", "SKILL.md"),
            enabled: true,
            scope: "user",
            description,
            userInvocationOnly: true,
            userInvocable: false,
          },
        ]);
      }
    }),
  );

  it.effect("falls back to the directory name and skips malformed frontmatter", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const skillsDir = path.join(configDir, "skills");

      yield* writeSkill(skillsDir, "no-frontmatter", "# Just a heading\n");
      for (const [directoryName, field] of [
        ["broken-yaml", "name: [unclosed"],
        ["broken-tools", "allowed-tools: [Read, Write"],
        ["broken-quoted", 'name: "unclosed: text'],
      ] as const) {
        yield* writeSkill(
          skillsDir,
          directoryName,
          ["---", "description: Run: browser objectives.", field, "---"].join("\n"),
        );
      }
      yield* fs.makeDirectory(skillsDir, { recursive: true });
      yield* fs.writeFileString(path.join(skillsDir, "README.md"), "not a skill");

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined);

      // Claude falls back to directory names without frontmatter, but skips malformed frontmatter.
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["no-frontmatter"],
      );
      assert.equal(skills[0]?.description, undefined);
    }),
  );

  it.effect("honors CLAUDE_CONFIG_DIR from the environment when homePath is unset", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const environmentConfigDir = path.join(tempDir, "env-config");

      yield* writeSkill(
        path.join(environmentConfigDir, "skills"),
        "env-skill",
        ["---", "name: env-skill", "description: From env config dir.", "---"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: "" }, undefined, {
        CLAUDE_CONFIG_DIR: environmentConfigDir,
      });

      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["env-skill"],
      );

      const explicitHome = path.join(tempDir, "explicit-home");
      yield* writeSkill(
        path.join(explicitHome, "skills"),
        "explicit-skill",
        ["---", "name: explicit-skill", "---"].join("\n"),
      );
      const explicitSkills = yield* discoverClaudeSkills({ homePath: explicitHome }, undefined, {
        CLAUDE_CONFIG_DIR: environmentConfigDir,
      });
      assert.deepEqual(
        explicitSkills.map((skill) => skill.name),
        ["explicit-skill"],
      );
    }),
  );

  it.effect("resolves a relative CLAUDE_CONFIG_DIR against the workspace cwd", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const workspace = path.join(tempDir, "workspace");
      yield* fs.makeDirectory(workspace, { recursive: true });

      // The CLI resolves relative CLAUDE_CONFIG_DIR against workspace cwd.
      yield* writeSkill(
        path.join(workspace, "relative-config", "skills"),
        "relative-skill",
        ["---", "name: relative-skill", "---"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: "" }, workspace, {
        CLAUDE_CONFIG_DIR: "relative-config",
      });

      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["relative-skill"],
      );
      assert.equal(skills[0]?.scope, "user");
    }),
  );

  it.effect("disables skills switched off by skillOverrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const workspace = path.join(tempDir, "workspace");

      for (const name of ["kept", "off-by-user", "off-by-project"]) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          name,
          ["---", `name: ${name}`, "---", "", "# Body"].join("\n"),
        );
      }

      yield* fs.makeDirectory(configDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "skillOverrides": { "off-by-user": "off", "kept": "on" } }',
      );
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        '{ "skillOverrides": { "off-by-project": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [
          ["kept", true],
          ["off-by-project", false],
          ["off-by-user", false],
        ],
      );
    }),
  );

  it.effect("ignores unreadable settings when resolving skillOverrides", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "kept",
        ["---", "name: kept", "---", "", "# Body"].join("\n"),
      );
      yield* fs.writeFileString(path.join(configDir, "settings.json"), "{ not json");

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [["kept", true]],
      );
    }),
  );

  it.effect("treats a user-invocable-only override like disable-model-invocation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "ask-matt",
        ["---", "name: ask-matt", "---", "", "# Body"].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "skillOverrides": { "ask-matt": "user-invocable-only" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled, skill.userInvocationOnly === true]),
        [["ask-matt", true, true]],
      );
    }),
  );

  it.effect("drops every override in a file when one value is invalid, as Claude Code does", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      for (const name of ["unknown-mode", "boolean-false", "sibling-off"]) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          name,
          ["---", `name: ${name}`, "---", "", "# Body"].join("\n"),
        );
      }
      // Claude ignores the entire override map when any value is an unknown string or boolean.
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "skillOverrides": { "unknown-mode": "some-future-mode", "boolean-false": false, "sibling-off": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [
          ["boolean-false", true],
          ["sibling-off", true],
          ["unknown-mode", true],
        ],
      );
    }),
  );

  it.effect("reads repository root settings from a nested workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const repo = path.join(tempDir, "repo");
      const workspace = path.join(repo, "packages", "app");

      for (const name of ["root-off", "root-off-cwd-on", "cwd-off-root-on"]) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          name,
          ["---", `name: ${name}`, "---", "", "# Body"].join("\n"),
        );
      }
      yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(repo, ".claude"), { recursive: true });
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      // The CLI ignores the root's plain settings.json from a nested cwd.
      yield* fs.writeFileString(
        path.join(repo, ".claude", "settings.json"),
        '{ "skillOverrides": { "cwd-off-root-on": "off" } }',
      );
      // The root local file outranks the workspace local file, as in the CLI.
      yield* fs.writeFileString(
        path.join(repo, ".claude", "settings.local.json"),
        '{ "skillOverrides": { "root-off": "off", "root-off-cwd-on": "off", "cwd-off-root-on": "on" } }',
      );
      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.local.json"),
        '{ "skillOverrides": { "root-off-cwd-on": "on", "cwd-off-root-on": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [
          ["cwd-off-root-on", true],
          ["root-off", false],
          ["root-off-cwd-on", false],
        ],
      );
    }),
  );

  it.effect("ignores ancestor settings outside a repository", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const parent = path.join(tempDir, "not-a-repo");
      const workspace = path.join(parent, "workspace");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "kept",
        ["---", "name: kept", "---", "", "# Body"].join("\n"),
      );
      yield* fs.makeDirectory(path.join(parent, ".claude"), { recursive: true });
      yield* fs.makeDirectory(workspace, { recursive: true });
      yield* fs.writeFileString(
        path.join(parent, ".claude", "settings.local.json"),
        '{ "skillOverrides": { "kept": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace);

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [["kept", true]],
      );
    }),
  );

  it.effect("identifies a skill by its directory, as Claude Code does", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "probe-alias",
        ["---", "name: probe-alias-frontmatter", "---", "", "# Body"].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "skillOverrides": { "probe-alias-frontmatter": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [["probe-alias", true]],
      );
    }),
  );

  // regression: #9128 skills picked from the composer did not run
  it.effect("switches a skill off by its directory name", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");

      yield* writeSkill(
        path.join(configDir, "skills"),
        "probe-alias",
        ["---", "name: probe-alias-frontmatter", "---", "", "# Body"].join("\n"),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "skillOverrides": { "probe-alias": "off" } }',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [skill.name, skill.enabled]),
        [["probe-alias", false]],
      );
    }),
  );

  it.effect("accepts the YAML 1.1 boolean spellings Claude Code allows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const skillsDir = path.join(configDir, "skills");

      yield* writeSkill(
        skillsDir,
        "user-only-yes",
        ["---", "disable-model-invocation: yes", "---", "", "# Body"].join("\n"),
      );
      yield* writeSkill(
        skillsDir,
        "agent-only-no",
        ["---", "user-invocable: no", "---", "", "# Body"].join("\n"),
      );
      yield* writeSkill(
        skillsDir,
        "plain-off",
        ["---", "disable-model-invocation: off", "---", "", "# Body"].join("\n"),
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });

      assert.deepEqual(
        skills.map((skill) => [
          skill.name,
          skill.userInvocationOnly === true,
          skill.userInvocable === false,
        ]),
        [
          ["agent-only-no", false, true],
          ["plain-off", false, false],
          ["user-only-yes", true, false],
        ],
      );
    }),
  );

  it.effect("finds credentials that replace the saved sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-auth-" });
      const configDir = path.join(tempDir, "claude-home");
      const repo = path.join(tempDir, "repo");
      const workspace = path.join(repo, "packages", "app");
      const sibling = path.join(repo, "packages", "other");
      const plain = path.join(tempDir, "plain");
      for (const directory of [
        configDir,
        path.join(repo, ".git"),
        path.join(repo, ".claude"),
        path.join(workspace, ".claude"),
        sibling,
        plain,
      ]) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      const overrides = (cwd: string | undefined, environment: NodeJS.ProcessEnv = {}) =>
        hasClaudeAuthenticationOverride({ homePath: configDir }, cwd, environment).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );

      assert.isFalse(yield* overrides(plain, { ANTHROPIC_API_KEY: " " }));
      assert.isTrue(yield* overrides(plain, { ANTHROPIC_API_KEY: "key" }));
      assert.isTrue(yield* overrides(plain, { CLAUDE_CODE_USE_BEDROCK: "1" }));

      yield* fs.writeFileString(
        path.join(workspace, ".claude", "settings.json"),
        '{ "env": { "ANTHROPIC_AUTH_TOKEN": "token" } }',
      );
      assert.isTrue(yield* overrides(workspace));
      assert.isFalse(yield* overrides(sibling));

      yield* fs.writeFileString(
        path.join(repo, ".claude", "settings.local.json"),
        '{ "apiKeyHelper": "echo key" }',
      );
      assert.isTrue(yield* overrides(sibling));
      assert.isFalse(yield* overrides(plain));
      assert.isFalse(yield* overrides(undefined));

      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{ "env": { "ANTHROPIC_BASE_URL": "https://gateway.example" } }',
      );
      assert.isTrue(yield* overrides(plain));
      assert.isTrue(yield* overrides(undefined));
    }),
  );
});
