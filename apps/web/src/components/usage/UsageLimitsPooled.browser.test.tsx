import {
  EnvironmentId,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { page } from "vite-plus/test/browser";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const commands = vi.hoisted(() => ({ consume: vi.fn() }));
vi.mock(import("../../state/use-atom-command"), () => ({ useAtomCommand: () => commands.consume }));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));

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
    await expect
      .element(screen.getByText("Weekly: 60% left · +30% in 30m", { exact: true }))
      .toBeVisible();
    await expect.element(screen.getByText("Weekly: 60% left · +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/\+\d+% in/)).not.toBeInTheDocument();
  });
});

it("keeps a full email inside a narrow account card and confirms its reset without a segment popover", async () => {
  commands.consume.mockReset();
  commands.consume.mockResolvedValue({ _tag: "Success", value: { outcome: "reset" } });
  const now = Date.parse("2030-01-01T12:00:00Z");
  const email = "an.account.with.a.long.name.for.narrow.screens@example.com";
  const provider: ServerProvider = {
    ...managedChatGpt("personal", "Personal"),
    auth: { status: "authenticated", email },
    usageLimits: {
      checkedAt: "2030-01-01T12:00:00Z",
      windows: [
        {
          id: "session",
          kind: "session",
          label: "Session",
          usedPercent: 20,
          windowDurationMins: 300,
          resetsAt: "2030-01-01T14:30:00Z",
        },
      ],
      resetCredits: { availableCount: 1, nextCreditId: "test-credit" },
    },
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
    ],
  ]);
  const container = document.createElement("div");
  container.style.width = "320px";
  await using screen = await render(<UsageLimitsPooled presentations={presentations} now={now} />, {
    container,
  });
  await expect.element(screen.getByText(email, { exact: true })).toBeVisible();
  const card = screen.container.querySelector("article")!;
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
  await expect.element(screen.getByText("under pace", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("img", { name: /Session: 80% left.*under pace/ }))
    .toBeVisible();
  await expect.element(screen.getByText("Bars show what is left.", { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: /Segment/ })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Use reset", exact: true }).click();
  await expect.element(page.getByRole("alertdialog")).toBeVisible();
  expect(commands.consume).not.toHaveBeenCalled();
  await page.getByRole("button", { name: "Use credit", exact: true }).click();
  await expect.element(screen.getByText("Reset applied. Your windows have cleared.")).toBeVisible();
  expect(commands.consume).toHaveBeenCalledWith({
    environmentId: "desk",
    input: { instanceId: "personal" },
  });
});

it("retains other providers' pooled segments", async () => {
  commands.consume.mockReset();
  const provider: ServerProvider = {
    ...managedChatGpt("grok", "Personal"),
    driver: ProviderDriverKind.make("grok"),
    usageLimits: {
      checkedAt,
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 20 }],
    },
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByRole("heading", { name: /grok/i })).toBeVisible();
  await screen.getByRole("button", { name: "Personal: 80% left", exact: true }).click();
  await expect.element(page.getByText("Signed in", { exact: true })).toBeVisible();
});

function hubSnapshot(): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Hub",
    endpoint: "http://127.0.0.1:8317",
    checkedAt,
    accounts: [
      {
        id: "account",
        driver: ProviderDriverKind.make("codex"),
        email: "account@example.com",
        usageLimits: {
          checkedAt,
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 20 }],
          resetCredits: { availableCount: 1, nextCreditId: "test-credit" },
        },
      },
    ],
    hubAccountStates: [
      {
        id: "account",
        driver: "codex",
        email: "account@example.com",
        disabled: true,
        unavailable: false,
        priority: 0,
        windows: [],
        statusMessage: "Previous hub message",
      },
    ],
  };
}

it("labels an off hub account Off despite its message and matching reading, without bars or reset credits", async () => {
  commands.consume.mockReset();
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: { providers: [], usageLimitSources: [hubSnapshot()] },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText("account@example.com", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Off", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByText("Previous hub message", { exact: true }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("img", { name: /Session/ })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Use reset", exact: true }))
    .not.toBeInTheDocument();
});

it("shows a human status message and keeps the raw JSON in Full error", async () => {
  const snapshot = hubSnapshot();
  const raw = JSON.stringify({
    type: "error",
    error: { type: "rate_limit_error", message: "Try again later." },
    request_id: "test-request",
  });
  const source = {
    ...snapshot,
    hubAccountStates: snapshot.hubAccountStates!.map((state) => ({
      ...state,
      disabled: false,
      unavailable: true,
      status: "error",
      statusMessage: raw,
    })),
  };
  const presentations = new Map([
    [
      EnvironmentId.make("desk"),
      {
        entry: { target: { label: "Desk" } },
        serverConfig: { providers: [], usageLimitSources: [source] },
      },
    ],
  ]);
  await using screen = await render(
    <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
  );
  await expect.element(screen.getByText("Try again later.", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(raw, { exact: true })).not.toBeInTheDocument();
  await screen.getByRole("button", { name: "Full error", exact: true }).click();
  await expect.element(screen.getByText(raw, { exact: true })).toBeVisible();
});
