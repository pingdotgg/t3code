import { shortcutLabelForCommand } from "./keybindings";
import { describe, expect, it } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import {
  projectPromptDraftInsertion,
  resolveProjectActions,
  settleProjectScript,
  setupProjectScript,
} from "@t3tools/shared/projectScripts";

import {
  commandForProjectScript,
  nextProjectScriptId,
  primaryProjectScript,
  projectActionsSettingsPatch,
  projectScriptIdsInEnvironment,
  releaseClaimedRoles,
} from "./projectScripts";

describe("projectScripts helpers", () => {
  it.each(["install-javascript-dependencies", "A", "a.b", "a b", "-a", "", "a".repeat(25)])(
    "omits the shortcut for legacy script ID %j without crashing script menus",
    (id) => {
      const commands = ["lint", id, "test"].map(commandForProjectScript);
      expect(commands).toEqual(["script.lint.run", null, "script.test.run"]);
      expect(commands.map((command) => shortcutLabelForCommand([], command))).toEqual([
        null,
        null,
        null,
      ]);
    },
  );

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });

  it("avoids script ids another project in the environment uses", () => {
    const script = (id: string) => ({
      id,
      name: id,
      command: id,
      icon: "test" as const,
      runOnWorktreeCreate: false,
    });
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      projectSettingsFolded: false,
      defaultProjectScripts: [script("lint")],
      projectSettingsOverrides: {
        [ProjectId.make("a")]: { defaultProjectScripts: [script("test")] },
      },
    };
    const ids = projectScriptIdsInEnvironment(settings, [
      { id: ProjectId.make("b"), scripts: [script("build")] },
    ]);
    expect(new Set(ids)).toEqual(new Set(["lint", "test", "build"]));
    expect(nextProjectScriptId("Test", ids)).toBe("test-2");
  });

  it("resolves primary, setup, and settle scripts", () => {
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "bun install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "clean",
        name: "Clean",
        command: "cargo clean",
        icon: "build" as const,
        runOnWorktreeCreate: false,
        runOnSettle: true,
      },
      {
        id: "test",
        name: "Test",
        command: "bun test",
        icon: "test" as const,
        runOnWorktreeCreate: false,
      },
    ];

    expect(primaryProjectScript(scripts)?.id).toBe("test");
    expect(setupProjectScript(scripts)?.id).toBe("setup");
    expect(settleProjectScript(scripts)?.id).toBe("clean");
    expect(primaryProjectScript(scripts.filter((script) => script.id === "clean"))).toBeNull();
  });

  it("moves the setup and settle roles to the script that claims them", () => {
    const input = {
      name: "Next",
      command: "true",
      icon: "play",
      waitForSetup: false,
      previewUrl: null,
      autoOpenPreview: false,
    } as const;
    const holder = {
      id: "holder",
      name: "Holder",
      command: "true",
      icon: "play" as const,
      runOnWorktreeCreate: true,
      runOnSettle: true,
    };

    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: true }),
    ).toMatchObject({ runOnWorktreeCreate: true, runOnSettle: false });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: true, runOnSettle: false }),
    ).toMatchObject({ runOnWorktreeCreate: false, runOnSettle: true });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: false }),
    ).toBe(holder);
  });

  it("stores prompts separately from terminal commands and resets to inherited actions", () => {
    const id = ProjectId.make("project");
    const setup = {
      id: "setup",
      name: "Setup",
      icon: "configure" as const,
      command: "pnpm install",
      runOnWorktreeCreate: true,
    };
    const prompt = {
      id: "review",
      name: "Review",
      icon: "play" as const,
      prompt: "Review the diff.",
    };
    const project = { id, scripts: [setup] };
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      defaultProjectPrompts: [prompt],
      projectSettingsOverrides: { [id]: { defaultAutoPull: true, defaultProjectPrompts: [] } },
    };
    const current = resolveProjectActions(settings, project);
    expect(current).toEqual([setup]);
    expect(
      projectActionsSettingsPatch({ settings, projectId: id, current, next: [setup, prompt] }),
    ).toEqual({
      projectSettingsOverrides: {
        [id]: { defaultAutoPull: true, defaultProjectPrompts: [prompt] },
      },
    });
    const converted = { ...prompt, id: setup.id };
    expect(
      projectActionsSettingsPatch({ settings, projectId: id, current, next: [converted] }),
    ).toEqual({
      projectSettingsOverrides: {
        [id]: {
          defaultAutoPull: true,
          defaultProjectScripts: [],
          defaultProjectPrompts: [converted],
        },
      },
    });
    expect(projectActionsSettingsPatch({ settings, projectId: id, current, next: null })).toEqual({
      projectSettingsOverrides: { [id]: { defaultAutoPull: true, defaultProjectPrompts: null } },
    });
  });

  it.each([
    { draft: "", attachments: false, insertOnly: false, prefix: "", send: true },
    { draft: "", attachments: false, insertOnly: true, prefix: "", send: false },
    { draft: "", attachments: true, insertOnly: false, prefix: "", send: false },
    { draft: "Context", attachments: false, insertOnly: false, prefix: "\n\n", send: false },
    { draft: "Context\n", attachments: false, insertOnly: false, prefix: "\n", send: false },
    { draft: "Context\n\n", attachments: false, insertOnly: false, prefix: "", send: false },
  ])(
    "preserves the draft when using a project prompt ($draft, $attachments, $insertOnly)",
    (test) => {
      expect(
        projectPromptDraftInsertion(
          {
            id: "review",
            name: "Review",
            icon: "play",
            prompt: "Review the diff.\nCall out regressions.",
            insertOnly: test.insertOnly,
          },
          test.draft,
          test.attachments,
        ),
      ).toEqual({
        text: test.prefix + "Review the diff.\nCall out regressions.",
        send: test.send,
      });
    },
  );
});
