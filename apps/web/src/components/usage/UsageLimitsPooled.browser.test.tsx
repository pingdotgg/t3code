import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { ServerProvider } from "@t2code/contracts/server";
import { CHATGPT_USAGE_URL, type LimitPresentations } from "@t2code/shared/usageLimits";
import { collectExternalUsageLinks } from "@t2code/shared/usageLimitsCopy";
import { describe, expect, it } from "vite-plus/test";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsSection ChatGPT usage card", () => {
  it("names the managed connections it covers", () => {
    const presentations: LimitPresentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);

    const [link, ...rest] = collectExternalUsageLinks(presentations);
    expect(rest).toEqual([]);
    expect(link?.label).toBe("ChatGPT usage");
    expect(link?.url).toBe(CHATGPT_USAGE_URL);
    expect(link?.accounts).toEqual(["ChatGPT Work on Desk", "ChatGPT Personal on Desk"]);
    expect(link?.message).toBe("Track usage in ChatGPT.");
  });
});
