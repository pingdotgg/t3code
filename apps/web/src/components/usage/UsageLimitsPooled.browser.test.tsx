import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { expect, it } from "vite-plus/test";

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

it("charts every window with a known length in chart mode, then returns to bars", async () => {
  const codex = {
    ...managedChatGpt("codex", "Codex"),
    usageLimits: {
      checkedAt,
      windows: [
        {
          id: "weekly",
          kind: "weekly" as const,
          label: "Weekly",
          usedPercent: 42,
          resetsAt: "2026-10-28T16:00:00.000Z",
          windowDurationMins: 10080,
        },
        {
          id: "session",
          kind: "session" as const,
          label: "Session",
          usedPercent: 24,
          resetsAt: "2026-10-25T20:00:00.000Z",
          windowDurationMins: 300,
        },
      ],
    },
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: { providers: [codex] },
      },
    ],
  ]);
  const pooled = (view: "bars" | "chart") => (
    <UsageLimitsPooled
      presentations={presentations}
      now={Date.parse(checkedAt)}
      view={view}
      accessPrompts={[]}
    />
  );
  await using screen = await render(pooled("chart"));
  const weekly = screen.getByRole("img", { name: "42% used · 57% expected" });
  const session = screen.getByRole("img", { name: "24% used · 20% expected" });
  await expect.element(weekly).toBeVisible();
  await expect.element(session).toBeVisible();
  await screen.rerender(pooled("bars"));
  await expect.element(weekly).not.toBeInTheDocument();
  await expect.element(session).not.toBeInTheDocument();
});
