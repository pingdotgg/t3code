import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { resolveWorktreeCleanup } from "@t3tools/shared/projectSettings";
import { expect, it } from "vite-plus/test";

import {
  environmentWorktreeCleanupPatch,
  projectWorktreeCleanupOverride,
} from "./worktreeCleanupSettings.ts";

it("changes one cleanup rule and keeps the others in effect", () => {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    storageCleanup: { ...DEFAULT_SERVER_SETTINGS.storageCleanup, worktreeAfterDays: 3 },
    worktreeCleanup: {
      mode: "custom",
      rules: { ...resolveWorktreeCleanup(DEFAULT_SERVER_SETTINGS, null), worktreeAfterDays: 30 },
    },
  };

  const saved = applyServerSettingsPatch(
    settings,
    environmentWorktreeCleanupPatch(settings, { storageCleanup: { worktreeOnMerge: true } }),
  );
  expect(resolveWorktreeCleanup(saved, null)).toMatchObject({
    worktreeAfterDays: 30,
    worktreeOnMerge: true,
  });
  expect(
    projectWorktreeCleanupOverride(settings, ProjectId.make("project"), {
      mode: "custom",
      rules: { worktreeOnDelete: true },
    }),
  ).toMatchObject({ rules: { worktreeAfterDays: 30, worktreeOnDelete: true } });
});
