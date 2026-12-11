import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginLiveInitiative,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import * as environments from "~/state/environments";
import { applyThemePalette } from "~/themePalette";

import { render } from "../../../test/render";
import { InitiativeDetailsSection } from "./InitiativeDetailsSection";
import * as liveAtoms from "./liveAtoms";

import "~/index.css";

vi.mock(import("./liveAtoms"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });

const environmentId = EnvironmentId.make("env-a");
const threadId = ThreadId.make("thread-a");

function provider(driver: string, models: ServerProvider["models"]): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-21T09:04:00Z",
    models,
    slashCommands: [],
    skills: [],
  };
}

const providers = [
  provider("claudeAgent", [
    {
      slug: "claude-opus-5",
      name: "Claude Opus 5",
      aliases: ["opus"],
      isCustom: false,
      capabilities: null,
    },
    { slug: "claude-sonnet-5", name: "Claude Sonnet 5", isCustom: false, capabilities: null },
  ]),
  provider("codex", [
    {
      slug: "gpt-6.2-sol",
      name: "GPT-6.2 Sol",
      shortName: "6.2 Sol",
      isCustom: false,
      capabilities: null,
    },
  ]),
];

const initiative: PluginLiveInitiative = {
  slug: "checkout",
  title: "Checkout retries",
  closed: false,
  wave: { current: 2, total: 4, partsSettled: 1, partsTotal: 3 },
  settled: { count: 8, total: 9 },
  running: 1,
  openDecisions: 1,
  spend: { usd: 84, state: "estimated", ceilingUsd: 600 },
  orchestratorThreadId: threadId,
  asOf: "2026-11-21T09:04:00Z",
  parts: [
    { id: "one", title: null, wave: 1, status: "merged", threadIds: [] },
    { id: "two", title: null, wave: 2, status: "merged", threadIds: [] },
    { id: "three", title: null, wave: 2, status: "mr-open", threadIds: [] },
    { id: "api", title: "Checkout API", wave: 2, status: "running", threadIds: [] },
    { id: "five", title: null, wave: 3, status: "running", threadIds: [] },
    { id: "six", title: null, wave: 4, status: "planned", threadIds: [] },
    { id: "seven", title: null, wave: 4, status: "planned", threadIds: [] },
  ],
  agents: {
    soFar: null,
    running: [
      { engine: "claude", model: "opus", role: "driver", part: null },
      { engine: "claude", model: "claude-sonnet-5", role: "supervisor", part: null },
      { engine: "codex", model: "gpt-6.2-sol", role: "executor", part: "api" },
      { engine: "claude", model: "opus", role: "reviewer", part: "unknown-part" },
    ],
  },
};

function details() {
  return (
    <div className="w-[280px]">
      <InitiativeDetailsSection environmentId={environmentId} threadId={threadId} />
    </div>
  );
}

it.each([
  { theme: "t3-chat", appearance: "light" },
  { theme: "t3-chat", appearance: "dark" },
  { theme: "ocean", appearance: "dark" },
] as const)(
  "shows wave, running agents, decisions and spend for the thread's initiative in $theme $appearance",
  async ({ theme, appearance }) => {
    const root = document.documentElement;
    const wasDark = root.classList.contains("dark");
    applyThemePalette(theme, appearance);
    root.classList.toggle("dark", appearance === "dark");
    using _theme = {
      [Symbol.dispose]() {
        applyThemePalette("system");
        root.classList.toggle("dark", wasDark);
      },
    };
    using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(initiative);
    await using screen = await render(details());
    for (const text of [
      "Wave 2 of 4",
      "2 of 7 merged",
      "Agents",
      "4 running",
      "1 open",
      "~$84.00 of $600.00",
    ]) {
      await expect.element(screen.getByText(text, { exact: true })).toBeVisible();
    }
    await expect.element(screen.getByText("Runs settled", { exact: true })).not.toBeInTheDocument();
    const spend = screen.getByLabelText("Spend: ~$84.00 of $600.00", { exact: true }).element();
    expect(spend.querySelector<HTMLElement>("[style]")?.style.width).toBe("max(14%, 6px)");
  },
);

it("keeps the full spend amount visible with a warning bar above the ceiling", async () => {
  using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue({
    ...initiative,
    spend: { usd: 601, state: "exact", ceilingUsd: 600 },
  });
  await using screen = await render(details());
  const value = screen.getByText("$601.00 of $600.00", { exact: true });
  await expect.element(value).toHaveClass("text-warning-foreground");
  const row = screen.getByLabelText("Spend: $601.00 of $600.00", { exact: true }).element();
  expect(row.querySelector<HTMLElement>(".bg-warning")?.style.width).toBe("max(100%, 6px)");
});

it.each(["hover", "focus"] as const)(
  "names each running agent and its role on %s",
  async (interaction) => {
    const running = initiative.agents!.running;
    using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(
      interaction === "hover"
        ? initiative
        : {
            ...initiative,
            agents: {
              soFar: null,
              running: [...running.slice(0, 3), { ...running[3]!, part: "five" }, running[2]!],
            },
          },
    );
    using _providers = vi
      .spyOn(environments, "useEnvironmentProviders")
      .mockReturnValue(new Map([[environmentId, providers]]));
    await using screen = await render(details());
    const agents = screen.getByLabelText(
      interaction === "hover" ? "Agents: 4 running" : "Agents: 5 running",
      { exact: true },
    );
    const driver = page.getByText("Opus 5 · driver", { exact: true });
    await expect.element(driver).not.toBeInTheDocument();
    if (interaction === "hover") {
      await agents.hover();
    } else {
      await userEvent.keyboard("{Tab}{Tab}{Tab}");
      await expect.element(agents).toHaveFocus();
    }
    await expect.element(driver).toBeVisible();
    await expect.element(page.getByText("Sonnet 5 · supervisor", { exact: true })).toBeVisible();
    const reviewer = interaction === "hover" ? "unknown-part" : "five";
    await expect
      .element(page.getByText(`Opus 5 · reviewer, ${reviewer}`, { exact: true }))
      .toBeVisible();
    const executors = page.getByText("GPT-6.2 Sol · executor, Checkout API", { exact: true });
    await expect.element(executors.first()).toBeVisible();
    expect(executors.elements()).toHaveLength(interaction === "hover" ? 1 : 2);
    await expect.element(page.getByText(/claude-sonnet-5|gpt-6\.2-sol/)).not.toBeInTheDocument();
  },
);

it("shows the legacy count and tooltip when the server omits agents", async () => {
  const { agents: _agents, ...legacyInitiative } = initiative;
  using _thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(legacyInitiative);
  await using screen = await render(details());
  await screen.getByLabelText("Agents: 1 running", { exact: true }).hover();
  await expect.element(page.getByText("Agents working right now", { exact: true })).toBeVisible();
});
