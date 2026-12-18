import { describe, expect, it } from "vite-plus/test";

import { groupUpdateRequiredNotices } from "./ProviderModelPicker.logic";

describe("groupUpdateRequiredNotices", () => {
  it("shows a repeated notice once and names every instance it covers", () => {
    const fable = "Update Claude Code to v2.1.321 or newer to use Claude Fable 5.2.";
    const sol = "Update the Codex CLI to v0.150.0 or newer to use GPT-6.1 Sol.";
    expect(
      groupUpdateRequiredNotices([
        { notice: fable, instanceName: "Work", badged: false, canUpdateInSettings: false },
        { notice: sol, instanceName: "Codex", badged: false, canUpdateInSettings: true },
        { notice: fable, instanceName: "Personal", badged: true, canUpdateInSettings: true },
      ]),
    ).toEqual([
      { notice: fable, instanceNames: ["Work", "Personal"], canUpdateInSettings: true },
      { notice: sol, instanceNames: [], canUpdateInSettings: true },
    ]);
  });
});
