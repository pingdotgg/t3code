import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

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

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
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
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
  });
});

it("renders Copilot's allowance under its name and bundled icon, not the ACP driver", async () => {
  const copilot = {
    id: UsageLimitSourceId.make("copilot-cli"),
    kind: "copilotCli" as const,
    label: "GitHub Copilot CLI",
    checkedAt,
    accounts: [],
    quotaAccounts: [
      {
        id: "cli",
        label: "GitHub Copilot CLI",
        windows: [
          {
            id: "copilot:premium_interactions",
            label: "Copilot premium requests",
            kind: "monthly" as const,
            usedPercent: 37,
            resetsAt: "2026-11-01T00:00:00.000Z",
          },
        ],
      },
    ],
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: { providers: [], usageLimitSources: [copilot] },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  const heading = screen.getByRole("heading", { name: "GitHub Copilot CLI", exact: true });
  await expect.element(heading).toBeVisible();
  expect(heading.element().querySelector("svg[data-provider-package-icon]")).toBeVisible();
  await expect
    .element(screen.getByRole("heading", { name: "ACP Registry" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("Copilot premium requests", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("63%", { exact: true }).first()).toBeVisible();
});

it("uses the same interactive quota bars for the Antigravity CLI account", async () => {
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: {
          providers: [],
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("antigravity-cli"),
              kind: "antigravityCli" as const,
              label: "Antigravity CLI",
              checkedAt,
              accounts: [],
              quotaAccounts: [
                {
                  id: "cli",
                  label: "Antigravity CLI",
                  windows: [
                    {
                      id: "gemini models:weekly",
                      kind: "weekly" as const,
                      label: "Gemini Models · Weekly",
                      usedPercent: 42,
                      resetsAt: "2026-10-28T16:00:00.000Z",
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect
    .element(screen.getByRole("heading", { name: "Antigravity CLI", exact: true }))
    .toBeVisible();
  await expect.element(screen.getByText("Gemini Models · Weekly", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("58%", { exact: true }).first()).toBeVisible();
  const segment = screen.getByRole("button", { name: /^Antigravity CLI: 58% left/ });
  await expect.element(segment).toBeVisible();
  await segment.click();
  await expect.element(screen.getByText("Desk", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Resets", { exact: true })).toBeVisible();
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});
