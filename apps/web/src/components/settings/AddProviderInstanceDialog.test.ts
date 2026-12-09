import type { AcpLocalCommandSuggestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  filterDetectedLocalAcpCommands,
  resolveWizardNavigation,
} from "./AddProviderInstanceDialog.logic";

describe("filterDetectedLocalAcpCommands", () => {
  const suggestion = (
    id: string,
    source: AcpLocalCommandSuggestion["source"],
  ): AcpLocalCommandSuggestion => ({ id, label: id, command: id, args: [], source });

  it("hides first-class and configured registry agents but keeps presets", () => {
    const commands = [
      suggestion("codex-acp", "registry"),
      suggestion("kimi", "registry"),
      suggestion("dsh", "preset"),
    ];

    expect(
      filterDetectedLocalAcpCommands(
        commands,
        { kimi: { driver: "acpRegistry", config: { agentId: "kimi" } } },
        new Set(["codex-acp"]),
      ).map((command) => command.id),
    ).toEqual(["dsh"]);
  });

  it("keeps an agent configured only as a local command", () => {
    const commands = [suggestion("kimi", "registry")];

    expect(
      filterDetectedLocalAcpCommands(
        commands,
        { kimi: { driver: "acpRegistry", config: { source: "local", agentId: "kimi" } } },
        new Set(),
      ),
    ).toEqual(commands);
  });
});

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });
});
