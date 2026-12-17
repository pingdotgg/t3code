import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { claudeRouteConflict, discoverClaudeSkills as discoverSkills } from "./ClaudeSkills.ts";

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

it.layer(NodeServices.layer)("pinned Claude routes", (it) => {
  it.effect("checks current project, user and launch settings only for a pinned route", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(homePath, "project");
      const settings = path.join(cwd, ".claude", "settings.local.json");
      yield* fs.makeDirectory(path.dirname(settings), { recursive: true });
      const check = (pin: boolean, launch?: { env: Record<string, string> }) =>
        claudeRouteConflict(
          { homePath },
          cwd,
          pin ? { T3CODE_CLAUDE_PIN_ROUTE: "1" } : {},
          launch,
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      assert.isUndefined(yield* check(true));
      yield* fs.writeFileString(
        settings,
        JSON.stringify({ env: { anthropic_base_url: "https://other.example" } }),
      );
      assert.isUndefined(yield* check(false));
      assert.isString(yield* check(true));
      yield* fs.writeFileString(settings, JSON.stringify({ env: { LANG: "C" } }));
      assert.isUndefined(yield* check(true));
      assert.isString(yield* check(true, { env: { ANTHROPIC_AUTH_TOKEN: "" } }));
      yield* fs.writeFileString(
        path.join(homePath, "settings.json"),
        JSON.stringify({ apiKeyHelper: "unused" }),
      );
      assert.isString(yield* check(true));
    }),
  );
});

it.layer(NodeServices.layer)("discoverClaudeSkills", (it) => {
  it.effect.each(["current", "other-existing"])(
    "discovers enabled plugin skills with manifest names from %s and ignores skill overrides",
    (location) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-skills-" });
        const configDir = path.join(tempDir, "claude-home");
        const otherAccount = path.join(tempDir, "other-account");
        const plugin = path.join(
          location === "other-existing" ? otherAccount : configDir,
          "plugins",
          "cache",
          "shop",
          "plugin",
          "1.0.0",
        );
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
      const tempDir = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-claude-skills-" })
        .pipe(Effect.flatMap(fs.realPath));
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
        ["uppercase", "PSTACK", "shouted"],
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
          plugins: ["pstack", "pstack-copy", "tools", "a:b. ", "uppercase", "no-id"].map(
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
});
