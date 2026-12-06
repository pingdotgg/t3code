import type { ServerSettings } from "@t3tools/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "Editing a branch prefix keeps worktree cleanup turned off by another client",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const workspace = await t3.project("cleanup-demo");
    const origin = app.baseUrl ?? "";
    const projectId = await runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          const { projects } = yield* client["orchestration.getArchivedShellSnapshot"]({});
          const project = projects.find((entry) => entry.workspaceRoot === workspace);
          if (!project) throw new Error("The scenario project was not created.");
          return project.id;
        }),
      ),
    );
    const waitSettings = (matches: (settings: ServerSettings) => boolean) =>
      runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const client = yield* rpcClient(T3_HOME, origin);
            const result = yield* client.subscribeServerConfig({}).pipe(
              Stream.map((event) =>
                event.type === "snapshot"
                  ? event.config.settings
                  : event.type === "settingsUpdated"
                    ? event.payload.settings
                    : null,
              ),
              Stream.filter((settings): settings is ServerSettings => settings !== null),
              Stream.filter(matches),
              Stream.runHead,
            );
            return Option.getOrThrow(result);
          }),
        ),
      );

    await browser.setViewport({ width: 1440, height: 1100 });
    await t3.open("/settings/worktrees");
    await screen.getByRole("button", /^Project scope:/).tap();
    await screen.getByRole("menuitemradio").filter({ hasText: "cleanup-demo" }).tap();
    const cleanup = screen.getByRole("combobox", "Automatic worktree cleanup", { exact: true });
    await cleanup.tap();
    await screen.getByRole("option", "Off", { exact: true }).tap();
    const off = await waitSettings(
      (settings) => settings.projectSettingsOverrides[projectId]?.worktreeCleanup?.mode === "off",
    );
    await cleanup.tap();
    await screen.getByRole("option", "Custom", { exact: true }).tap();
    await waitSettings(
      (settings) =>
        settings.projectSettingsOverrides[projectId]?.worktreeCleanup?.mode === "custom",
    );
    await screen
      .getByRole("switch", "Delete worktrees with deleted threads", { exact: true })
      .tap();
    await waitSettings((settings) => {
      const policy = settings.projectSettingsOverrides[projectId]?.worktreeCleanup;
      return policy?.mode === "custom" && policy.rules.worktreeOnDelete;
    });

    // A second client restores the previously saved Off policy through the real settings API.
    await runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, origin);
          yield* client["server.updateSettings"]({
            patch: {
              projectSettingsOverrides: { [projectId]: off.projectSettingsOverrides[projectId]! },
            },
          });
        }),
      ),
    );
    await screen
      .getByText("Keep this project's worktrees until you delete them manually.")
      .waitFor();
    const prefix = screen.getByRole("textbox", "Branch prefix", { exact: true });
    await prefix.fill("topic");
    await prefix.press("Tab");
    const saved = await waitSettings(
      (settings) => settings.projectSettingsOverrides[projectId]?.branchNamePrefix === "topic",
    );
    await screen
      .getByText(
        saved.projectSettingsOverrides[projectId]?.worktreeCleanup?.mode === "off"
          ? "Keep this project's worktrees until you delete them manually."
          : "Use these rules for this project.",
      )
      .waitFor();
    await app.screenshot("cleanup-after-editing-branch-prefix");
    expect(saved.projectSettingsOverrides[projectId]?.worktreeCleanup?.mode).toBe("off");
  },
);
