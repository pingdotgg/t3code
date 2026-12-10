import type { AcpLocalCommandSuggestion } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  detectedLocalCommandConfig,
  filterDetectedLocalAcpCommands,
  resolveWizardNavigation,
} from "./AddProviderInstanceDialog.logic";

describe("filterDetectedLocalAcpCommands", () => {
  const suggestion = (
    id: string,
    source: AcpLocalCommandSuggestion["source"],
  ): AcpLocalCommandSuggestion => ({ id, label: id, command: id, args: [], source });

  it("hides first-class and configured registry agents", () => {
    const commands = [
      suggestion("codex-acp", "registry"),
      suggestion("kimi", "registry"),
      suggestion("goose", "registry"),
    ];

    expect(
      filterDetectedLocalAcpCommands(
        commands,
        { kimi: { driver: "acpRegistry", config: { agentId: "kimi" } } },
        new Set(["codex-acp"]),
      ).map((command) => command.id),
    ).toEqual(["goose"]);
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

describe("detectedLocalCommandConfig", () => {
  const icon = "https://cdn.agentclientprotocol.com/registry/v1/latest/kimi.svg";
  const command = (source: "managed" | "registry"): AcpLocalCommandSuggestion => ({
    id: "kimi",
    label: "Kimi",
    command: "kimi",
    args: ["--acp"],
    icon,
    source,
  });

  it("keeps the detected agent identity and resolved icon", () => {
    expect(
      detectedLocalCommandConfig(
        { authMethodId: "keep", registryIconUrl: "https://old.example/icon.svg" },
        command("registry"),
        icon,
      ),
    ).toEqual({
      authMethodId: "keep",
      source: "local",
      agentId: "kimi",
      commandPath: "kimi",
      commandArgs: ["--acp"],
      registryIconUrl: icon,
    });
  });

  it("drops a stale icon when the detected command has none", () => {
    expect(
      detectedLocalCommandConfig(
        { source: "local", registryIconUrl: "https://old.example/icon.svg" },
        {
          id: "kimi",
          label: "Kimi",
          command: "kimi",
          args: ["--acp"],
          source: "managed",
        },
        null,
      ),
    ).toEqual({
      source: "local",
      agentId: "kimi",
      commandPath: "kimi",
      commandArgs: ["--acp"],
    });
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
