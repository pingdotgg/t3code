import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  type ServerConfig,
  type ServerProviderAuthStatus,
} from "@t3tools/contracts";

import { scheduledTaskDefaultModel } from "../settings/scheduledTaskDraft.ts";
import { buildModelOptions, findModelOption, isModelSelectionUnavailable } from "./modelOptions.ts";

const instanceId = ProviderInstanceId.make("google_work");
const selection = { instanceId, model: "saved" };

function configFor(status: ServerProviderAuthStatus, models: readonly string[]): ServerConfig {
  return {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: selection,
      providerInstances: { [instanceId]: { driver: "antigravity", enabled: true } },
    },
    providers: [
      {
        instanceId,
        driver: "antigravity",
        enabled: true,
        installed: true,
        auth: { status },
        models: models.map((slug) => ({
          slug,
          name: slug,
          aliases: [selection.model],
          isCustom: false,
          capabilities: null,
        })),
      },
    ],
  } as unknown as ServerConfig;
}

describe("Nitro model selection", () => {
  it("keeps a saved default while auth is unchecked and rejects it once sign-in is required", () => {
    const checking = configFor("unknown", []);
    expect(isModelSelectionUnavailable(checking, selection, null)).toBe(false);
    expect(scheduledTaskDefaultModel(checking, null)).toEqual(selection);

    const signedOut = configFor("unauthenticated", ["current"]);
    expect(isModelSelectionUnavailable(signedOut, selection, null)).toBe(true);
    expect(scheduledTaskDefaultModel(signedOut, null)).toBeNull();
  });

  it("matches the saved alias to the new catalog row after a refresh", () => {
    expect(isModelSelectionUnavailable(configFor("authenticated", []), selection, null)).toBe(true);
    const refreshed = configFor("authenticated", ["current"]);
    const options = buildModelOptions(refreshed, selection, null);
    expect(isModelSelectionUnavailable(refreshed, selection, null)).toBe(false);
    expect(findModelOption(refreshed, options, selection)?.selection).toEqual({
      instanceId,
      model: "current",
    });
  });
});
