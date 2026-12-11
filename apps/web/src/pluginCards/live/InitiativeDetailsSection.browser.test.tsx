import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type PluginAgentRun,
  type PluginInitiativePartStatus,
  type PluginLiveInitiative,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import * as environments from "~/state/environments";

import { render } from "../../../test/render";
import { InitiativeDetailsSection } from "./InitiativeDetailsSection";
import * as liveAtoms from "./liveAtoms";

import "~/index.css";

vi.mock(import("./liveAtoms"), { spy: true });
vi.mock(import("~/state/environments"), { spy: true });

const environmentId = EnvironmentId.make("env-a");
const threadId = ThreadId.make("thread-a");
const asOf = "2026-11-21T09:04:00Z";

function part(id: string, title: string | null, wave: number, status: PluginInitiativePartStatus) {
  return { id, title, wave, status, threadIds: [] };
}

const agents: ReadonlyArray<PluginAgentRun> = [
  { engine: "claude", model: "claude-opus-5-5", role: "driver", part: null },
  { engine: "claude", model: "claude-opus-5-5", role: "executor", part: "part-a" },
  { engine: "codex", model: "gpt-6.2-sol", role: "reviewer", part: "part-b" },
  { engine: "codex", model: "gpt-6.2-sol", role: "fixer", part: "part-untitled" },
];

function initiative(overrides: Partial<PluginLiveInitiative> = {}): PluginLiveInitiative {
  return {
    slug: "checkout",
    title: "Checkout retries",
    closed: false,
    wave: { current: 2, total: 4, partsSettled: 0, partsTotal: 3 },
    settled: { count: 6, total: 9 },
    running: 7,
    openDecisions: 1,
    spend: { usd: 84, state: "estimated", ceilingUsd: 600 },
    orchestratorThreadId: null,
    asOf,
    parts: [
      part("part-a", "Checkout retries", 1, "merged"),
      part("part-m", "Receipts", 1, "merged"),
      part("part-b", "Receipt history", 2, "mr-open"),
      part("part-c", "Payment retries", 2, "running"),
      part("part-d", "Refunds", 2, "gating"),
      part("part-e", "Disputes", 3, "planned"),
      part("part-untitled", null, 4, "queued"),
    ],
    ...overrides,
  };
}

function provider(driver: string, slug: string, name: string, shortName: string): ServerProvider {
  return {
    driver: ProviderDriverKind.make(driver),
    instanceId: ProviderInstanceId.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: asOf,
    models: [{ slug, name, shortName, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

function setup(shown: PluginLiveInitiative | null) {
  const thread = vi.spyOn(liveAtoms, "useThreadInitiative").mockReturnValue(shown);
  const catalog = vi
    .spyOn(environments, "useEnvironmentProviders")
    .mockReturnValue(
      new Map([
        [
          environmentId,
          [
            provider("claudeAgent", "claude-opus-5-5", "Claude Opus 5.5", "Opus 5.5"),
            provider("codex", "gpt-6.2-sol", "GPT-6.2 Sol", "6.2 Sol"),
          ],
        ],
      ]),
    );
  return {
    [Symbol.dispose]() {
      thread.mockRestore();
      catalog.mockRestore();
    },
  };
}

const withAgents = (overrides: Partial<PluginLiveInitiative> = {}) =>
  initiative({ agents: { running: agents, soFar: null }, ...overrides });

const section = () => (
  <InitiativeDetailsSection environmentId={environmentId} threadId={threadId} />
);

it("shows the wave of all merged parts, the agents running, open decisions and spend of the ceiling", async () => {
  using _setup = setup(withAgents());
  await using screen = await render(section());
  await expect.element(screen.getByText("Wave 2 of 4", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("2 of 7 merged", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Agents", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("4 running", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Decisions", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("1 open", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Spend", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("~$84.00 of $600.00", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Runs settled", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Running", { exact: true })).not.toBeInTheDocument();
});

it("shows spend over the ceiling in the error tone, with the amounts in text", async () => {
  using _setup = setup(withAgents({ spend: { usd: 650, state: "exact", ceilingUsd: 600 } }));
  await using screen = await render(section());
  const value = screen.getByText("$650.00 of $600.00", { exact: true });
  await expect.element(value).toBeVisible();
  expect(value.element()).toHaveClass("text-error-foreground");
  expect(screen.getByText("1 open", { exact: true }).element()).toHaveClass(
    "text-warning-foreground",
  );
});

it("shows spend at 80% of the ceiling in the warning tone", async () => {
  using _setup = setup(withAgents({ spend: { usd: 480, state: "exact", ceilingUsd: 600 } }));
  await using screen = await render(section());
  const value = screen.getByText("$480.00 of $600.00", { exact: true });
  await expect.element(value).toBeVisible();
  expect(value.element()).toHaveClass("text-warning-foreground");
});

it("keeps spend in the normal tone while it is under the ceiling", async () => {
  using _setup = setup(withAgents());
  await using screen = await render(section());
  const value = screen.getByText("~$84.00 of $600.00", { exact: true });
  await expect.element(value).toBeVisible();
  expect(value.element()).not.toHaveClass("text-warning-foreground");
  expect(value.element()).not.toHaveClass("text-error-foreground");
});

const popupText = () => document.querySelector('[data-slot="tooltip-popup"]')?.textContent ?? "";

it("lists each running agent by model name, role and part on hover, with no raw model id", async () => {
  using _setup = setup(withAgents());
  await using screen = await render(section());
  await screen.getByText("Agents", { exact: true }).hover();
  await vi.waitFor(() => expect(popupText()).toContain("Opus 5.5 · driver"));
  const lines = Array.from(
    document.querySelectorAll('[data-slot="tooltip-popup"] span > span'),
    (line) => line.textContent,
  );
  expect(lines).toEqual([
    "Opus 5.5 · driver",
    "Opus 5.5 · executor, Checkout retries",
    "GPT-6.2 Sol · reviewer, Receipt history",
    "GPT-6.2 Sol · fixer, part-untitled",
  ]);
  expect(popupText()).not.toContain("claude-opus-5-5");
  expect(popupText()).not.toContain("gpt-6.2-sol");
  expect(popupText()).not.toContain("Agents working right now");
});

it("lists the agents when the Agents row takes keyboard focus", async () => {
  using _setup = setup(withAgents());
  await using screen = await render(section());
  const row = screen.getByLabelText("Agents: 4 running");
  (row.element() as HTMLElement).focus();
  await vi.waitFor(() => expect(popupText()).toContain("Opus 5.5 · driver"));
});

it("falls back to the running count and a plain tooltip when the server sends no agent list", async () => {
  using _setup = setup(initiative({ running: 3 }));
  await using screen = await render(section());
  await expect.element(screen.getByText("3 running", { exact: true })).toBeVisible();
  await screen.getByText("Agents", { exact: true }).hover();
  await vi.waitFor(() => expect(popupText()).toBe("Agents working right now"));
});

it("shows nothing for a thread outside an initiative", async () => {
  using _setup = setup(null);
  await using screen = await render(section());
  await expect.element(screen.getByText("Agents", { exact: true })).not.toBeInTheDocument();
});
