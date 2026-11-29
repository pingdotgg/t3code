import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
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

describe("UsageLimitsPooled merged account identity", () => {
  it("uses the primary environment's name and accent color over an earlier remote entry", async () => {
    const shared = (
      displayName: string,
      accentColor: string,
      usedPercent: number,
      reportCheckedAt: string,
    ): ServerProvider => ({
      ...managedChatGpt("claudeAgent", displayName),
      driver: ProviderDriverKind.make("claudeAgent"),
      accentColor,
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt: reportCheckedAt,
        windows: [{ id: "five_hour", label: "Session", kind: "session", usedPercent }],
      },
    });
    const presentations = new Map([
      [
        EnvironmentId.make("mac"),
        {
          entry: { target: { _tag: "RelayConnectionTarget", label: "MacBook Air" } },
          serverConfig: {
            providers: [shared("Claude - Mac", "#ef4444", 55, "2026-10-25T16:30:00.000Z")],
          },
        },
      ],
      [
        EnvironmentId.make("main-pc"),
        {
          entry: { target: { _tag: "PrimaryConnectionTarget", label: "Main PC" } },
          serverConfig: {
            providers: [shared("Claude - Main PC", "#16a34a", 40, checkedAt)],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled
        presentations={presentations}
        now={Date.parse("2026-10-25T16:30:00.000Z")}
      />,
    );

    const segment = screen.getByRole("button", { name: /^Claude - Main PC: 45% left/ });
    await expect.element(segment).toBeVisible();
    const fill = segment.element().querySelector("[style*='width: 45%']");
    expect(fill).not.toBeNull();
    expect(getComputedStyle(fill!).backgroundColor).toBe("rgb(22, 163, 74)");

    const bearerPresentations = new Map([
      [
        EnvironmentId.make("mac"),
        {
          entry: { target: { _tag: "RelayConnectionTarget", label: "MacBook Air" } },
          serverConfig: {
            providers: [shared("Claude - Mac", "#ef4444", 55, "2026-10-25T16:30:00.000Z")],
          },
        },
      ],
      [
        EnvironmentId.make("main-pc"),
        {
          entry: { target: { _tag: "BearerConnectionTarget", label: "Main PC" } },
          serverConfig: {
            providers: [shared("Claude - Main PC", "#16a34a", 40, checkedAt)],
          },
        },
      ],
    ]);
    await screen.rerender(
      <UsageLimitsPooled
        presentations={bearerPresentations}
        preferredEnvironmentId={EnvironmentId.make("main-pc")}
        now={Date.parse("2026-10-25T16:30:00.000Z")}
      />,
    );
    const bearerSegment = screen.getByRole("button", { name: /^Claude - Main PC: 45% left/ });
    await expect.element(bearerSegment).toBeVisible();
    const bearerFill = bearerSegment.element().querySelector("[style*='width: 45%']");
    expect(bearerFill).not.toBeNull();
    expect(getComputedStyle(bearerFill!).backgroundColor).toBe("rgb(22, 163, 74)");
  });
});
