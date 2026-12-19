import { DEFAULT_SERVER_SETTINGS, type ProjectScript } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Story } from "effect/ui/testing";
import { it } from "@effect/vitest";
import { expect } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { DataProjectActions, DataProjectActionsMessage } from "./DataProjectActions.ts";
import { isValidProjectMonogram } from "./DataProjects.ts";

it.each(["ಕ್ಷಕ್ಷ", "ਕ੍ਸਕ੍ਸ", "ක්‍ෂක්‍ෂ"])(
  "a two-conjunct monogram is valid, as apps/web (#50730): %s",
  (text) => {
    expect(isValidProjectMonogram(text)).toBe(true);
  },
);

it("a monogram with three letters or edge whitespace is not", () => {
  expect(isValidProjectMonogram("ABC")).toBe(false);
  expect(isValidProjectMonogram(" AB")).toBe(false);
});

it.effect(
  "an action deleted while its editor is open stays unsaveable, though one with its name returns (#52462)",
  () => {
    const script: ProjectScript = {
      id: "dev",
      name: "Dev",
      command: "bun dev",
      icon: "play",
      runOnWorktreeCreate: false,
    };
    const settings = (scripts: ReadonlyArray<ProjectScript>) => ({
      defaultProjectScripts: scripts,
      projectScriptOverrides: DEFAULT_SERVER_SETTINGS.projectScriptOverrides,
      projectSettingsFolded: DEFAULT_SERVER_SETTINGS.projectSettingsFolded,
      projectSettingsOverrides: DEFAULT_SERVER_SETTINGS.projectSettingsOverrides,
    });
    return Effect.gen(function* () {
      const s = yield* Story.make(DataProjectActions, {
        members: [],
        section: { serverSummary: null, projects: [], environmentId: null },
        allProjects: true,
      });
      s.shared(I18n, { locale: "en" })
        .send(DataProjectActionsMessage.ReceivedScriptSettings({ settings: settings([script]) }))
        .send(DataProjectActionsMessage.PressedEditScript({ scriptId: "dev" }))
        .send(DataProjectActionsMessage.ReceivedScriptSettings({ settings: settings([]) }))
        .send(
          DataProjectActionsMessage.ReceivedScriptSettings({
            settings: settings([{ ...script, command: "bun start" }]),
          }),
        )
        .send(DataProjectActionsMessage.PressedSaveScript());
      expect(s.model.error).toBe("Script not found.");
      expect(s.model.saving).toBe(false);
    });
  },
);
