import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverAntigravitySkills, readAntigravityPlugins } from "./AntigravitySkills.ts";

const writeSkill = Effect.fn("writeSkill")(function* (directory: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(directory, { recursive: true });
  const skillPath = path.join(directory, "SKILL.md");
  yield* fileSystem.writeFileString(skillPath, contents);
  return skillPath;
});

const makeWorkspace = Effect.fn("makeWorkspace")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temporaryDirectory = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3-antigravity-skills-",
  });
  return {
    cwd: path.join(temporaryDirectory, "workspace"),
    userHome: path.join(temporaryDirectory, "home"),
    profileDirectory: path.join(temporaryDirectory, "profile"),
    expandsHome: true,
  };
});

it.layer(NodeServices.layer)("discoverAntigravitySkills", (it) => {
  it.effect("reads skill names, descriptions and paths from the current native roots", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const roots = [
        { directory: path.join(input.userHome, ".gemini", "config", "skills"), scope: "user" },
        { directory: path.join(input.cwd, ".gemini", "skills"), scope: "project" },
        {
          directory: path.join(input.userHome, ".gemini", "antigravity-cli", "skills"),
          scope: "user",
        },
        { directory: path.join(input.cwd, ".agents", "skills"), scope: "project" },
      ];
      const expected = [];
      for (const [index, root] of roots.entries()) {
        const name = index === 0 ? "2026" : `review-${index}`;
        const description = index === 1 ? "1.0" : `Review changes in root ${index}.`;
        const skillPath = yield* writeSkill(
          path.join(root.directory, name),
          `---\nname: ${name}\ndescription: ${description}\n---\n# Review\n`,
        );
        expected.push({ name, description, path: skillPath, scope: root.scope, enabled: true });
      }

      assert.deepEqual(yield* discoverAntigravitySkills(input), expected);
    }),
  );

  it.effect("reads skills from enabled plugins in the instance's Antigravity profile", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeWorkspace();
      const profileDirectory = path.join(workspace.userHome, "t3", "providers", "antigravity", "p");
      const plugins = path.join(profileDirectory, "config", "plugins");
      const skill = (name: string) => `---\nname: ${name}\ndescription: From ${name}.\n---\n`;
      for (const plugin of ["demo", "off", "solo", "default-off", "opted-in"]) {
        yield* writeSkill(
          path.join(plugins, plugin, "skills", `${plugin}-skill`),
          skill(`${plugin}-skill`),
        );
      }
      for (const plugin of ["default-off", "opted-in"]) {
        yield* fileSystem.writeFileString(
          path.join(plugins, plugin, "plugin.json"),
          '{"disabled":true}',
        );
      }
      // agy adds the manifest's skill paths to skills/: a collection, a skill folder at any
      // depth, or a SKILL.md file. The .antigravity-plugin manifest wins over plugin.json.
      yield* fileSystem.makeDirectory(path.join(plugins, "demo", ".antigravity-plugin"));
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", ".antigravity-plugin", "plugin.json"),
        JSON.stringify({
          name: "demo",
          skills: ["./engineering", "skills/cat/listed", "./files/by-file/SKILL.md"],
        }),
      );
      yield* fileSystem.writeFileString(
        path.join(plugins, "demo", "plugin.json"),
        JSON.stringify({ name: "demo", skills: ["./shadowed"] }),
      );
      for (const [folder, name] of [
        ["engineering/collected", "demo-collected"],
        ["skills/cat/listed", "demo-listed"],
        ["skills/cat/unlisted", "demo-unlisted"],
        ["files/by-file", "demo-by-file"],
        ["shadowed/ignored", "demo-shadowed"],
      ] as const) {
        yield* writeSkill(path.join(plugins, "demo", folder), skill(name));
      }
      yield* fileSystem.writeFileString(path.join(plugins, "off", "plugin.json"), "{}");
      // agy accepts a single path string and a manifest that starts with a byte order mark.
      yield* fileSystem.writeFileString(
        path.join(plugins, "solo", "plugin.json"),
        `\uFEFF${JSON.stringify({ name: "solo", skills: "./only" })}`,
      );
      yield* writeSkill(path.join(plugins, "solo", "only", "solo-only"), skill("solo-only"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "config.json"),
        JSON.stringify({ plugins: { off: { enabled: false }, "opted-in": { enabled: true } } }),
      );
      yield* fileSystem.writeFileString(path.join(plugins, ".DS_Store"), "x");
      const input = { ...workspace, profileDirectory };

      assert.deepEqual(
        (yield* discoverAntigravitySkills(input)).map(({ displayName }) => displayName),
        [
          "demo:demo-by-file",
          "demo:demo-collected",
          "demo:demo-listed",
          "demo:demo-skill",
          "opted-in:opted-in-skill",
          "solo:solo-only",
          "solo:solo-skill",
        ],
      );
    }),
  );

  it.effect("skips plugins whose manifest disables them unless config.json enables them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const workspace = yield* makeWorkspace();
      const profileDirectory = path.join(workspace.userHome, "t3", "providers", "antigravity", "p");
      const plugins = path.join(profileDirectory, "config", "plugins");
      for (const [plugin, manifest] of [
        ["ok", { name: "ok" }],
        ["off", { name: "off", disabled: true }],
        ["back", { name: "back", disabled: true }],
      ] as const) {
        yield* writeSkill(
          path.join(plugins, plugin, "skills", `${plugin}-skill`),
          `---\nname: ${plugin}-skill\ndescription: From ${plugin}.\n---\n`,
        );
        yield* fileSystem.writeFileString(
          path.join(plugins, plugin, "plugin.json"),
          JSON.stringify(manifest),
        );
      }
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "config.json"),
        JSON.stringify({ plugins: { back: { enabled: true } } }),
      );

      assert.deepEqual(
        (yield* discoverAntigravitySkills({ ...workspace, profileDirectory })).map(
          ({ displayName }) => displayName,
        ),
        ["back:back-skill", "ok:ok-skill"],
      );
    }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "reads skills from enabled user plugins before the profile links them",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const config = path.join(input.userHome, ".gemini", "config");
        const profileConfig = path.join(input.profileDirectory, "config");
        for (const [plugin, manifest, text] of [
          ["on", "plugin.json"],
          ["ag", ".antigravity-plugin/plugin.json"],
          ["gem", ".gemini-plugin/plugin.json"],
          ["off", "plugin.json"],
          ["bare", undefined],
          ["profile-off", "plugin.json"],
          ["shadowed", "plugin.json"],
          ["invalid", "plugin.json", "{"],
          ["default-off", "plugin.json", '{"disabled":true}'],
          ["re-enabled", ".gemini-plugin/plugin.json", '{"disabled":true}'],
          ["profile-blocked", "plugin.json", '{"disabled":true}'],
        ] as const) {
          const directory = path.join(config, "plugins", plugin);
          yield* writeSkill(path.join(directory, "skills", plugin), `---\nname: ${plugin}\n---\n`);
          if (manifest !== undefined) {
            yield* fileSystem.makeDirectory(path.dirname(path.join(directory, manifest)), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(path.join(directory, manifest), text ?? "{}");
          }
        }
        yield* fileSystem.writeFileString(
          path.join(config, "config.json"),
          JSON.stringify({
            plugins: {
              off: { enabled: false },
              "re-enabled": { enabled: true },
              "profile-blocked": { enabled: true },
            },
          }),
        );
        yield* writeSkill(
          path.join(profileConfig, "plugins", "shadowed", "skills", "own"),
          "---\nname: profile-shadowed\n---\n",
        );
        yield* fileSystem.writeFileString(
          path.join(profileConfig, "plugins", "shadowed", "plugin.json"),
          "{}",
        );
        yield* fileSystem.writeFileString(
          path.join(profileConfig, "config.json"),
          JSON.stringify({
            plugins: { "profile-off": { enabled: false }, "profile-blocked": { enabled: false } },
          }),
        );
        // A link from before "off" was disabled goes on the next launch.
        yield* fileSystem.symlink(
          path.join(config, "plugins", "off"),
          path.join(profileConfig, "plugins", "off"),
        );

        assert.deepEqual(
          (yield* discoverAntigravitySkills(input)).map(({ name, scope, displayName }) => [
            name,
            scope,
            displayName,
          ]),
          [
            ["ag", "user", "ag:ag"],
            ["gem", "user", "gem:gem"],
            ["on", "user", "on:on"],
            ["profile-shadowed", "user", "shadowed:profile-shadowed"],
            ["re-enabled", "user", "re-enabled:re-enabled"],
          ],
        );

        const profilePreferences = path.join(profileConfig, "config.json");
        const linkedPreferences = path.join(input.userHome, "profile-preferences.json");
        yield* fileSystem.rename(profilePreferences, linkedPreferences);
        yield* fileSystem.symlink(linkedPreferences, profilePreferences);
        const listsOptedInPlugin = readAntigravityPlugins(input).pipe(
          Effect.map((plugins) => plugins.some(({ name }) => name === "re-enabled")),
        );
        assert.isFalse(yield* listsOptedInPlugin);
        yield* fileSystem.writeFileString(
          linkedPreferences,
          '{"plugins":{"re-enabled":{"enabled":true}}}',
        );
        assert.isTrue(yield* listsOptedInPlugin);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
  );

  it.effect.skipIf(!symlinksSupported)(
    "predicts which plugins load through a linked profile plugins directory",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const config = path.join(input.userHome, ".gemini", "config");
        for (const plugin of ["on", "off"]) {
          yield* fileSystem.makeDirectory(path.join(config, "plugins", plugin), {
            recursive: true,
          });
          yield* fileSystem.writeFileString(
            path.join(config, "plugins", plugin, "plugin.json"),
            "{}",
          );
        }
        yield* fileSystem.writeFileString(
          path.join(config, "config.json"),
          JSON.stringify({ plugins: { off: { enabled: false } } }),
        );
        yield* fileSystem.makeDirectory(path.join(input.profileDirectory, "config"), {
          recursive: true,
        });
        yield* fileSystem.symlink(
          path.join(config, "plugins"),
          path.join(input.profileDirectory, "config", "plugins"),
        );

        // Windows keeps the link, so agy.exe loads every plugin behind it.
        for (const [platform, expected] of [
          ["linux", ["on"]],
          ["win32", ["off", "on"]],
        ] as const) {
          assert.deepEqual(
            (yield* readAntigravityPlugins(input).pipe(
              Effect.provideService(HostProcess.Platform, platform),
            )).map(({ name }) => name),
            [...expected],
          );
        }

        const profilePlugins = path.join(input.profileDirectory, "config", "plugins");
        const sharedPlugins = path.join(input.userHome, "shared-plugins");
        yield* fileSystem.makeDirectory(path.join(sharedPlugins, "shared"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(sharedPlugins, "shared", "plugin.json"), "{}");
        yield* fileSystem.remove(profilePlugins);
        yield* fileSystem.symlink(sharedPlugins, profilePlugins);
        assert.deepEqual(
          (yield* readAntigravityPlugins(input).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          )).map(({ name }) => name),
          ["shared"],
        );
      }),
  );

  it.effect.each(["linux", "darwin", "win32"] as const)(
    "shadows user plugins by profile folder name on %s",
    (platform) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        // agy.exe skips the junctions a profile could link, so Windows keeps only profile plugins.
        for (const [plugins, plugin] of [
          [path.join(input.userHome, ".gemini", "config", "plugins"), "Foo"],
          [path.join(input.userHome, ".gemini", "config", "plugins"), "bar"],
          [path.join(input.profileDirectory, "config", "plugins"), "foo"],
        ] as const) {
          yield* fileSystem.makeDirectory(path.join(plugins, plugin), { recursive: true });
          yield* fileSystem.writeFileString(path.join(plugins, plugin, "plugin.json"), "{}");
        }

        assert.deepEqual(
          (yield* readAntigravityPlugins(input).pipe(
            Effect.provideService(HostProcess.Platform, platform),
          )).map(({ name }) => name),
          { linux: ["Foo", "bar", "foo"], darwin: ["bar", "foo"], win32: ["foo"] }[platform],
        );
      }),
  );

  it.effect.skipIf(!symlinksSupported)(
    "follows directory symlinks used to install shared skills",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const sourceDirectory = path.join(input.userHome, "shared-review");
        yield* writeSkill(sourceDirectory, "---\nname: review\n---\n");
        const root = path.join(input.cwd, ".agents", "skills");
        const linkedDirectory = path.join(root, "review");
        yield* fileSystem.makeDirectory(root, { recursive: true });
        yield* fileSystem.symlink(sourceDirectory, linkedDirectory);

        const globalRoot = path.join(input.userHome, ".gemini", "config", "skills");
        const globalSkill = yield* writeSkill(
          path.join(globalRoot, "alpha"),
          "---\nname: alpha\n---\n",
        );
        const cliRoot = path.join(input.userHome, ".gemini", "antigravity-cli", "skills");
        const cliSkill = yield* writeSkill(path.join(cliRoot, "gamma"), "---\nname: gamma\n---\n");
        const customRoot = path.join(input.profileDirectory, "custom-skills");
        const customSkill = yield* writeSkill(
          path.join(customRoot, "beta"),
          "---\nname: beta\n---\n",
        );
        const config = path.join(input.profileDirectory, "config");
        const cli = path.join(input.profileDirectory, "antigravity-cli");
        yield* fileSystem.makeDirectory(config);
        yield* fileSystem.makeDirectory(cli);
        yield* fileSystem.symlink(globalRoot, path.join(config, "skills"));
        yield* fileSystem.symlink(path.relative(cli, customRoot), path.join(cli, "skills"));

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          { name: "alpha", path: globalSkill, scope: "user", enabled: true },
          { name: "beta", path: customSkill, scope: "user", enabled: true },
          { name: "gamma", path: cliSkill, scope: "user", enabled: true },
          {
            name: "review",
            path: path.join(linkedDirectory, "SKILL.md"),
            scope: "project",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect("reads the built-in skills agy bundles in the instance's profile", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      // agy 1.5.30 ships these here and advertises them in available_commands_update.
      yield* writeSkill(
        path.join(
          input.profileDirectory,
          "antigravity-acp",
          "builtin",
          "skills",
          "antigravity_guide",
        ),
        "---\nname: antigravity-guide\ndescription: Guide to Antigravity.\n---\n",
      );

      const skills = yield* discoverAntigravitySkills(input);
      assert.deepEqual(
        skills.map((skill) => skill.name),
        ["antigravity-guide"],
      );
    }),
  );

  it.effect("keeps the other skills when the built-in skills do not fit the scan budget", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const reviewDirectory = path.join(input.cwd, ".agents", "skills", "review");
      const reviewPath = yield* writeSkill(reviewDirectory, "---\nname: review\n---\n");
      // The skills root and the review folder together list exactly the 10,000 entries allowed.
      for (let index = 0; index < 9_998; index += 1) {
        yield* fileSystem.writeFileString(path.join(reviewDirectory, `asset-${index}`), "");
      }
      yield* writeSkill(
        path.join(input.profileDirectory, "antigravity-acp", "builtin", "skills", "guide"),
        "---\nname: guide\n---\n",
      );

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "review", path: reviewPath, scope: "project", enabled: true },
      ]);
    }),
  );

  // Root reads any file, and Windows ignores the mode, so neither can make a skill unreadable.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
    "keeps the other skills when a built-in skill cannot be read",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const reviewPath = yield* writeSkill(
          path.join(input.cwd, ".agents", "skills", "review"),
          "---\nname: review\n---\n",
        );
        const guidePath = yield* writeSkill(
          path.join(input.profileDirectory, "antigravity-acp", "builtin", "skills", "guide"),
          "---\nname: guide\n---\n",
        );
        yield* fileSystem.chmod(guidePath, 0o000);

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          { name: "review", path: reviewPath, scope: "project", enabled: true },
        ]);
      }),
  );

  it.effect("keeps a skill whose plain description contains ': ', as agy does", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const skillPath = yield* writeSkill(
        path.join(input.cwd, ".agents", "skills", "demo"),
        "---\nname: demo\ndescription: First sentence. Second part: detail after colon.\n---\n\nSkill body.\n",
      );

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        {
          name: "demo",
          description: "First sentence. Second part: detail after colon.",
          path: skillPath,
          scope: "project",
          enabled: true,
        },
      ]);
    }),
  );

  it.effect(
    "trims trailing spaces on colon scalars and ignores colons in keys during fallback",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const root = path.join(input.cwd, ".agents", "skills");
        const trimmedPath = yield* writeSkill(
          path.join(root, "trimmed"),
          "---\nname: my: skill   \ndescription: Demo: detail   \n---\n\nSkill body.\n",
        );
        const trailingColonPath = yield* writeSkill(
          path.join(root, "trailing-colon"),
          "---\nname: trailing-colon\ndescription: Steps:   \nlicense: MIT\n---\n\nSkill body.\n",
        );
        const colonKeyPath = yield* writeSkill(
          path.join(root, "colon-key"),
          "---\nname: colon-key\ndescription: Run: now\nfoo:bar: [baz]\n---\n\nSkill body.\n",
        );

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          {
            name: "colon-key",
            description: "Run: now",
            path: colonKeyPath,
            scope: "project",
            enabled: true,
          },
          {
            name: "my: skill",
            description: "Demo: detail",
            path: trimmedPath,
            scope: "project",
            enabled: true,
          },
          {
            name: "trailing-colon",
            description: "Steps:",
            path: trailingColonPath,
            scope: "project",
            enabled: true,
          },
        ]);
      }),
  );

  it.effect("rejects frontmatter that does not close within the per-skill limit", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const root = path.join(input.cwd, ".agents", "skills");
      const largeBodyPath = yield* writeSkill(
        path.join(root, "large-body"),
        `---\nname: large-body\n---\n${"x".repeat(2_000_000)}`,
      );
      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "large-body", path: largeBodyPath, scope: "project", enabled: true },
      ]);

      const skillPath = yield* writeSkill(
        path.join(root, "oversized"),
        `---\nname: oversized\ndescription: ${"x".repeat(1_000_000)}\n---\n`,
      );
      const result = yield* discoverAntigravitySkills(input).pipe(Effect.result);
      assert.equal(result._tag, "Failure");
      if (result._tag === "Failure") {
        assert.equal(result.failure.reason, "scan-budget-exhausted");
        assert.equal(result.failure.path, skillPath);
      }
    }),
  );

  it.effect(
    "reads skills declared in global and workspace skills.json with filters and inherits",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();

        const sharedSkills = path.join(input.userHome, ".agents", "skills");
        const keptPath = yield* writeSkill(
          path.join(sharedSkills, "yagni"),
          "---\nname: yagni\ndescription: Keep it simple.\n---\n",
        );
        const experimentalPath = yield* writeSkill(
          path.join(sharedSkills, "experimental-draft"),
          "---\nname: experimental-draft\n---\n",
        );

        const inheritedSkills = path.join(input.userHome, "inherited-skills");
        const inheritedPath = yield* writeSkill(
          path.join(inheritedSkills, "linter"),
          "---\nname: linter\n---\n",
        );
        yield* writeSkill(path.join(inheritedSkills, "skipped"), "---\nname: skipped\n---\n");
        yield* writeSkill(path.join(inheritedSkills, "lint-draft"), "---\nname: lint-draft\n---\n");

        const projectSkills = path.join(input.cwd, "tools", "skills");
        const projectPath = yield* writeSkill(
          path.join(projectSkills, "deploy"),
          "---\nname: deploy\n---\n",
        );
        yield* writeSkill(path.join(projectSkills, "internal"), "---\nname: internal\n---\n");
        const releasePath = yield* writeSkill(
          path.join(projectSkills, "public"),
          "---\nname: release\n---\n",
        );
        yield* writeSkill(path.join(projectSkills, "excluded"), "---\nname: excluded-root\n---\n");
        const explicitRoot = path.join(projectSkills, "explicit");
        yield* writeSkill(path.join(explicitRoot, "child"), "---\nname: not-discovered\n---\n");
        yield* fileSystem.writeFileString(path.join(explicitRoot, "SKILL.MD"), "---\n---\n");

        // agy loads nothing outside the workspace from a workspace skills.json, so its ~/ entry
        // does not reach the home folder.
        yield* writeSkill(
          path.join(input.userHome, "tilde-skills", "tilde"),
          "---\nname: tilde\n---\n",
        );

        const globalConfigDir = path.join(input.userHome, ".gemini", "config");
        const inheritedConfigPath = path.join(input.userHome, "shared-skills.json");
        yield* fileSystem.makeDirectory(globalConfigDir, { recursive: true });
        yield* fileSystem.makeDirectory(path.join(input.cwd, ".agents"), { recursive: true });
        yield* fileSystem.writeFileString(
          inheritedConfigPath,
          JSON.stringify({
            inherits: [{ path: path.join(globalConfigDir, "skills.json") }],
            entries: [{ path: inheritedSkills }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(globalConfigDir, "skills.json"),
          JSON.stringify({
            inherits: [{ path: inheritedConfigPath, include_only: ["linter", "lint-.*"] }],
            entries: [{ path: sharedSkills, exclude: ["experimental-.*"] }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(input.cwd, ".agents", "skills.json"),
          JSON.stringify({
            entries: null,
            inherits: [{ path: "workspace-skills.json", include_only: null }],
          }),
        );
        yield* fileSystem.writeFileString(
          path.join(input.cwd, "workspace-skills.json"),
          JSON.stringify({
            inherits: null,
            entries: [
              { path: "tools/skills/deploy/SKILL.md", exclude: null },
              { path: "tools/skills/internal/SKILL.md", exclude: ["internal"] },
              { path: "tools/skills/public", include_only: ["public"] },
              { path: "tools/skills/excluded", exclude: ["excluded"] },
              { path: "tools/skills/excluded", include_only: ["public"] },
              { path: "tools/skills/explicit" },
              { path: "~/tilde-skills" },
            ],
          }),
        );

        assert.deepEqual(yield* discoverAntigravitySkills(input), [
          { name: "deploy", path: projectPath, scope: "project", enabled: true },
          {
            name: "experimental-draft",
            path: experimentalPath,
            scope: "user",
            enabled: true,
          },
          { name: "linter", path: inheritedPath, scope: "user", enabled: true },
          { name: "release", path: releasePath, scope: "project", enabled: true },
          {
            name: "yagni",
            description: "Keep it simple.",
            path: keptPath,
            scope: "user",
            enabled: true,
          },
        ]);
      }),
  );
  it.effect("expands ~/ paths in skills.json against the user's home, as agy 1.5.30+ does", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const input = yield* makeWorkspace();
      const skillPath = yield* writeSkill(
        path.join(input.userHome, ".agents", "skills", "yagni"),
        "---\nname: yagni\n---\n",
      );
      const globalConfigDir = path.join(input.userHome, ".gemini", "config");
      yield* fileSystem.makeDirectory(globalConfigDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(globalConfigDir, "skills.json"),
        JSON.stringify({ entries: [{ path: "~/.agents/skills" }] }),
      );

      assert.deepEqual(yield* discoverAntigravitySkills(input), [
        { name: "yagni", path: skillPath, scope: "user", enabled: true },
      ]);
      // An older agy reads the entry relative to the config folder, where nothing exists.
      assert.deepEqual(yield* discoverAntigravitySkills({ ...input, expandsHome: false }), []);
    }),
  );

  it.effect(
    "scans the global skill roots once when the profile's skills.json references them",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const input = yield* makeWorkspace();
        const userConfigDir = path.join(input.userHome, ".gemini", "config");
        const configSkills = path.join(userConfigDir, "skills");
        const cliSkills = path.join(input.userHome, ".gemini", "antigravity-cli", "skills");
        const extraSkills = path.join(input.userHome, "extra-skills");
        const alphaPath = yield* writeSkill(
          path.join(configSkills, "alpha"),
          "---\nname: alpha\ndescription: From config.\n---\n",
        );
        const betaPath = yield* writeSkill(
          path.join(cliSkills, "beta"),
          "---\nname: beta\ndescription: From cli.\n---\n",
        );
        const gammaPath = yield* writeSkill(
          path.join(extraSkills, "gamma"),
          "---\nname: gamma\ndescription: From user skills.json.\n---\n",
        );
        const userSkillsJson = path.join(userConfigDir, "skills.json");
        yield* fileSystem.writeFileString(
          userSkillsJson,
          JSON.stringify({ entries: [{ path: extraSkills }] }),
        );

        const expected = [
          {
            name: "alpha",
            description: "From config.",
            path: alphaPath,
            scope: "user",
            enabled: true,
          },
          {
            name: "beta",
            description: "From cli.",
            path: betaPath,
            scope: "user",
            enabled: true,
          },
          {
            name: "gamma",
            description: "From user skills.json.",
            path: gammaPath,
            scope: "user",
            enabled: true,
          },
        ];

        yield* fileSystem.makeDirectory(path.join(input.profileDirectory, "config"), {
          recursive: true,
        });
        yield* fileSystem.writeFileString(
          path.join(input.profileDirectory, "config", "skills.json"),
          JSON.stringify({
            inherits: [{ path: userSkillsJson }],
            entries: [{ path: configSkills }, { path: cliSkills }],
          }),
        );

        const dirReads = new Map<string, number>();
        const countingFs: FileSystem.FileSystem = {
          ...fileSystem,
          readDirectoryEntries: (target) => {
            const resolved = path.resolve(target);
            dirReads.set(resolved, (dirReads.get(resolved) ?? 0) + 1);
            return fileSystem.readDirectoryEntries(target);
          },
        };

        assert.deepEqual(
          yield* discoverAntigravitySkills(input).pipe(
            Effect.provideService(FileSystem.FileSystem, countingFs),
          ),
          expected,
        );
        assert.equal(dirReads.get(path.resolve(configSkills)), 1);
        assert.equal(dirReads.get(path.resolve(cliSkills)), 1);
        assert.equal(dirReads.get(path.resolve(extraSkills)), 1);
      }),
  );
});
