import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { discoverClaudeSkills as discoverSkills } from "./ClaudeSkills.ts";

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

  it.effect("reads a directory-marketplace plugin from its folder, not the install cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const marketplace = path.join(tempDir, "marketplace");
      const source = path.join(marketplace, "plugins", "p");
      const cache = path.join(configDir, "plugins", "cache", "local", "p", "0.0.1");
      yield* writeSkill(path.join(cache, "skills"), "old-name", "---\nname: old-name\n---\n");
      yield* writeSkill(path.join(source, "skills"), "new-name", "---\nname: new-name\n---\n");
      yield* fs.makeDirectory(path.join(marketplace, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(marketplace, ".claude-plugin", "marketplace.json"),
        JSON.stringify({ name: "local", plugins: [{ name: "p", source: "./plugins/p" }] }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "known_marketplaces.json"),
        JSON.stringify({
          local: {
            source: { source: "directory", path: marketplace },
            installLocation: marketplace,
          },
        }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "p@local": [{ scope: "user", installPath: cache }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        '{"enabledPlugins":{"p@local":true}}',
      );

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["p:new-name"],
      );
    }),
  );

  it.effect("merges plugin enablement and selects installs in native registry order", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Canonicalize the temp root so workspace matches realPath(cwd) while aliasedWorkspace stays a symlink.
      const tempDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" }),
      );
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

  it.effect("discovers unregistered plugins inside the personal skills directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const live = path.join(tempDir, "live");
      const plugin = path.join(configDir, "skills", "demo-wrapper");
      yield* writeSkill(live, "review", "---\ndescription: Review changes.\n---\n");
      yield* fs.makeDirectory(path.join(plugin, ".claude-plugin"), { recursive: true });
      yield* fs.writeFileString(
        path.join(plugin, ".claude-plugin", "plugin.json"),
        '{"name":"demo-tools"}',
      );
      yield* fs.makeDirectory(path.join(plugin, "skills"));
      yield* fs.symlink(path.join(live, "review"), path.join(plugin, "skills", "review"));

      const skills = yield* discoverClaudeSkills({ homePath: configDir });
      assert.deepEqual(
        skills.map(({ name, enabled, scope }) => ({ name, enabled, scope })),
        [{ name: "demo-tools:review", enabled: true, scope: "user" }],
      );
    }),
  );

  it.effect("adopts only the skills-directory plugins Claude loads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const writePlugin = Effect.fn(function* (root: string, skill: string, manifest: string) {
        yield* writeSkill(path.join(root, "skills"), skill, "# Skill");
        yield* fs.makeDirectory(path.join(root, ".claude-plugin"));
        yield* fs.writeFileString(path.join(root, ".claude-plugin", "plugin.json"), manifest);
      });
      for (const [folder, manifest] of [
        ["default-off", '{"name":"default-off","defaultEnabled":false}'],
        ["invalid-default", '{"name":"invalid-default","defaultEnabled":"no"}'],
        ["opted-in", '{"name":"opted-in","defaultEnabled":false}'],
        ["root-skill", '{"name":"rooted","skills":["./"]}'],
        ["taken", '{"name":"taken"}'],
        ["turned-off", '{"name":"turned-off"}'],
        ["unnamed", "{}"],
      ] as const) {
        yield* writePlugin(path.join(configDir, "skills", folder), "review", manifest);
      }
      yield* writeSkill(path.join(configDir, "skills"), "root-skill", "# Root");
      const installPath = path.join(tempDir, "installed");
      yield* writePlugin(installPath, "installed", '{"name":"taken"}');
      yield* fs.makeDirectory(path.join(configDir, "plugins"));
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "taken@shop": [{ scope: "user", installPath }] } }),
      );
      yield* fs.writeFileString(
        path.join(configDir, "settings.json"),
        JSON.stringify({
          enabledPlugins: {
            "opted-in@skills-dir": true,
            "taken@shop": true,
            "turned-off@skills-dir": false,
          },
        }),
      );
      const programFiles = path.join(tempDir, "program-files");
      const managedDir = path.join(programFiles, "ClaudeCode");
      yield* fs.makeDirectory(managedDir, { recursive: true });
      const namesUnder = Effect.fn(function* (managed: unknown) {
        yield* fs.writeFileString(
          path.join(managedDir, "managed-settings.json"),
          JSON.stringify(managed),
        );
        const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined, {
          ProgramFiles: programFiles,
        });
        return skills.map((skill) => skill.name);
      });

      const adopted = ["opted-in:review", "root-skill", "rooted:review", "taken:installed"];
      for (const managed of [
        {},
        { strictPluginOnlyCustomization: [] },
        { strictKnownMarketplaces: [{ source: "skills-dir" }] },
      ]) {
        assert.deepEqual(yield* namesUnder(managed), adopted, JSON.stringify(managed));
      }
      for (const managed of [
        { strictPluginOnlyCustomization: ["hooks"] },
        { strictPluginOnlyCustomization: true },
        { strictKnownMarketplaces: [] },
        { blockedMarketplaces: [{ source: "skills-dir" }] },
      ]) {
        assert.deepEqual(
          yield* namesUnder(managed),
          ["root-skill", "taken:installed"],
          JSON.stringify(managed),
        );
      }
      assert.deepEqual(yield* namesUnder({ enabledPlugins: { "rooted@shop": false } }), [
        "opted-in:review",
        "root-skill",
        "taken:installed",
      ]);
    }),
  );

  it.effect("discovers plugin skills enabled only by the --settings launch arg", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "config");
      const plugin = path.join(configDir, "plugins", "cache", "shop", "work", "1.0.0");
      yield* writeSkill(path.join(plugin, "skills"), "deploy", "# Deploy");
      yield* fs.writeFileString(
        path.join(configDir, "plugins", "installed_plugins.json"),
        JSON.stringify({ plugins: { "work@shop": [{ scope: "user", installPath: plugin }] } }),
      );
      const settingsPath = path.join(tempDir, "work-settings.json");
      yield* fs.writeFileString(settingsPath, '{"enabledPlugins":{"work@shop":true}}');

      const skills = yield* discoverClaudeSkills({
        homePath: configDir,
        launchArgs: `--settings ${settingsPath}`,
      });
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["work:deploy"],
      );

      // --settings outranks the project's local file and yields to managed policy.
      const workspace = path.join(tempDir, "workspace");
      yield* fs.makeDirectory(path.join(workspace, ".claude"), { recursive: true });
      const disabled = '{"enabledPlugins":{"work@shop":false}}';
      yield* fs.writeFileString(path.join(workspace, ".claude", "settings.local.json"), disabled);
      const programFiles = path.join(tempDir, "ProgramFiles");
      const config = { homePath: configDir, launchArgs: `--settings ${settingsPath}` };
      const environment = { ProgramFiles: programFiles };
      assert.deepEqual(
        (yield* discoverClaudeSkills(config, workspace, environment)).map((skill) => skill.name),
        ["work:deploy"],
      );
      yield* fs.makeDirectory(path.join(programFiles, "ClaudeCode"), { recursive: true });
      yield* fs.writeFileString(
        path.join(programFiles, "ClaudeCode", "managed-settings.json"),
        disabled,
      );
      assert.deepEqual(yield* discoverClaudeSkills(config, workspace, environment), []);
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

  it.effect("discovers user skills and project skills up to the Git root with metadata", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-claude-skills-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const configDir = path.join(tempDir, "claude-home");
      const repoRoot = path.join(tempDir, "repo");
      const rootSkills = path.join(repoRoot, ".claude", "skills");
      const workspace = path.join(repoRoot, "apps", "web");
      const linkedWorkspace = path.join(tempDir, "linked-workspace");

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
      yield* writeSkill(rootSkills, "deploy", "---\ndescription: Root deploy.\n---\n");
      yield* writeSkill(rootSkills, "release", "---\ndescription: Release.\n---\n");
      yield* writeSkill(path.join(tempDir, ".claude", "skills"), "outside-repo", "# Outside");
      yield* fs.makeDirectory(path.join(repoRoot, ".git"));
      yield* fs.symlink(workspace, linkedWorkspace);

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
        {
          name: "release",
          path: path.join(rootSkills, "release", "SKILL.md"),
          enabled: true,
          scope: "project",
          description: "Release.",
        },
      ]);
      assert.deepEqual(
        yield* discoverClaudeSkills({ homePath: configDir }, linkedWorkspace),
        skills,
      );
    }),
  );

  it.effect("stops below the home directory outside Git", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-claude-skills-home-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const configDir = path.join(home, "claude-config");
      const parent = path.join(home, "projects");
      const workspace = path.join(parent, "app");
      yield* fs.makeDirectory(workspace, { recursive: true });
      yield* writeSkill(path.join(home, ".claude", "skills"), "in-home", "# Home");
      yield* writeSkill(path.join(parent, ".claude", "skills"), "in-parent", "# Parent");

      const skills = yield* discoverClaudeSkills({ homePath: configDir }, workspace).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
      );

      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["in-parent"],
      );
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

      for (const [description, comment, extraLine] of [
        [
          "Browser automation + AI test authoring via kane-cli: run browser objectives, ...",
          "",
          "",
        ],
        ['Read C:\\skills\\guide#tag: continue with "quoted".', " # trailing: comment", ""],
        ["Run: now", "   ", "foo:bar: [baz]"],
        ["Steps:", "   ", ""],
      ] as const) {
        yield* writeSkill(
          path.join(configDir, "skills"),
          "kane-cli",
          [
            "---",
            "name: frontmatter-alias",
            `description: ${description}${comment}`,
            ...(extraLine ? [extraLine] : []),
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

  it.effect("recovers skills whose frontmatter uses YAML special characters", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
      const configDir = path.join(tempDir, "claude-home");
      const skillsDir = path.join(configDir, "skills");
      const cases = [
        [
          "beta-backtick",
          "---\r\nname: beta-backtick\r\ndescription: [Beta] Run `check` now\r\n---\r\n",
          "[Beta] Run `check` now",
          undefined,
        ],
        [
          "comment-description",
          "---\nname: comment-description\ndescription: # optional description\nargument-hint: [filename] [format]\n---\n",
          undefined,
          undefined,
        ],
        [
          "hidden-hint",
          "---\nname: hidden-hint\ndescription: Internal helper\nuser-invocable: false # hide\nargument-hint: [filename] [format]\n---\n",
          "Internal helper",
          false,
        ],
        [
          "multiline-hint",
          "---\nname: multiline-hint\ndescription: |\n  Line one\n  Line two\nargument-hint: [filename] [format]\n---\n",
          "Line one\nLine two",
          undefined,
        ],
        [
          "tagged-hidden",
          "---\nname: tagged-hidden\ndescription: Internal helper\nuser-invocable: !!bool false\nargument-hint: [filename] [format]\n---\n",
          "Internal helper",
          false,
        ],
      ] as const;
      for (const [name, content] of cases) yield* writeSkill(skillsDir, name, content);
      const skills = yield* discoverClaudeSkills({ homePath: configDir }, undefined);
      assert.deepEqual(
        skills.map(({ name, description, userInvocable }) => ({
          name,
          description,
          userInvocable,
        })),
        cases.map(([name, , description, userInvocable]) => ({
          name,
          description,
          userInvocable,
        })),
      );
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
});
