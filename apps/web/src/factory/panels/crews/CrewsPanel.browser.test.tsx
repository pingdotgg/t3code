import { describe, expect, it } from "vite-plus/test";

import { render } from "../../../../test/render";
import type { FactoryStatus } from "../../types";
import { CrewsPanel } from "../CrewsPanel";

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const MINUTE = 60_000;

type Crew = FactoryStatus["crews"][number];

const crew = (id: string, state: Crew["state"], extra: Partial<Crew> = {}): Crew => ({
  id,
  name: `Synthetic ${id}`,
  state,
  detail: `Synthetic ${id} probe note`,
  checkedAt: NOW - 5 * MINUTE,
  resetsAt: null,
  ...extra,
});

const statusWith = (
  crews: ReadonlyArray<Crew>,
  source: Partial<FactoryStatus["sources"]["crews"]> = {},
): FactoryStatus => ({
  schemaVersion: 1,
  synthetic: true,
  mac: { label: "Synthetic Mac" },
  capturedAt: NOW,
  sources: {
    agents: { ok: true, at: NOW, errorCategory: null },
    workers: { ok: true, at: NOW, errorCategory: null },
    runs: { ok: true, at: NOW, errorCategory: null },
    crews: { ok: true, at: NOW - 5 * MINUTE, errorCategory: null, ...source },
    pullRequests: { ok: true, at: NOW, errorCategory: null },
  },
  omitted: { agents: 0, workers: 0, runs: 0, pullRequests: 0 },
  agents: [],
  workers: [],
  runs: [],
  crews: [...crews],
  projects: [],
});

const view = (status: FactoryStatus) => <CrewsPanel status={status} now={NOW} />;

describe("Crews and capacity", () => {
  it("checklist 10: lists every active crew with its probe state and reset time", async () => {
    const status = statusWith([
      crew("claude", "capped", { resetsAt: Date.UTC(2026, 11, 15, 15, 0, 0) }),
      crew("grok", "live"),
      crew("opencode", "needs-top-up"),
      crew("codex", "needs-sign-in"),
      crew("copilot", "not-installed"),
      crew("antigravity", "live"),
    ]);
    await using screen = await render(view(status));

    for (const name of [
      "Claude Max",
      "Grok Build",
      "OpenCode Go Plus",
      "The free lane",
      "Codex",
      "Copilot",
      "Antigravity Claude pool",
    ]) {
      await expect.element(screen.getByRole("heading", { name })).toBeVisible();
    }
    await expect.element(screen.getByText("Capped", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Capped", { exact: true })).toHaveClass(/text-sm/);
    await expect.element(screen.getByText("Needs top-up", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Needs sign-in", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Not installed", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Resets Dec 15, 2026/)).toBeVisible();
    await expect.element(screen.getByText("Not collected yet").first()).toBeVisible();
  });

  it("checklist 11: shows collected usage and limits and marks the rest uncollected", async () => {
    const status = statusWith([
      crew("claude", "live", {
        usage: "Synthetic session: 42% used",
        limits: "Synthetic weekly limit: 58% left",
      }),
      crew("grok", "live"),
    ]);
    await using screen = await render(view(status));

    await expect.element(screen.getByText(/Synthetic session: 42% used/)).toBeVisible();
    await expect.element(screen.getByText(/Synthetic weekly limit: 58% left/)).toBeVisible();
    const rows = screen.getByRole("list", { name: "Crew conditions" }).getByRole("listitem");
    await expect.element(rows.nth(1).getByText(/Usage, Limits:\s*Not collected yet/)).toBeVisible();
    await expect.element(rows.nth(1).getByText(/Not collected yet/)).toHaveLength(1);
  });

  it("checklist 12: takes known top-up and reset dates from probe detail text", async () => {
    const status = statusWith([
      crew("grok", "needs-top-up", { detail: "Synthetic top-up date: Dec 16" }),
      crew("codex", "capped", { detail: "Synthetic reset date: Dec 18" }),
    ]);
    await using screen = await render(view(status));

    await expect.element(screen.getByText(/Synthetic top-up date: Dec 16/)).toBeVisible();
    await expect.element(screen.getByText(/Synthetic reset date: Dec 18/)).toBeVisible();
  });

  it("checklist 13: keeps check now honest and shows empty, failed, and stale readings", async () => {
    const status = statusWith([], {
      ok: false,
      at: NOW - 31 * MINUTE,
      errorCategory: "timeout",
    });
    await using screen = await render(view(status));

    const checkNow = screen.getByRole("button", { name: "Check now" });
    await expect.element(checkNow).toBeDisabled();
    await expect.element(checkNow).toHaveClass(/arch-label/);
    await expect.element(checkNow).toHaveClass(/text-sm/);
    await expect.element(screen.getByText("Check now is not available yet.")).toBeVisible();
    await expect.element(screen.getByText("Last checked", { exact: true })).toBeVisible();
    await expect.element(screen.getByText(/Dec 15, 2026/)).toBeVisible();
    const failure = screen.getByText("Capacity probe failed", { exact: true });
    await expect.element(failure).toHaveClass(/text-error/);
    await expect.element(screen.getByRole("alert")).toHaveAttribute("role", "alert");
    await expect.element(screen.getByRole("alert")).toHaveClass(/border-l-2/);
    await expect.element(screen.getByText("No answer in time", { exact: true })).toBeVisible();
    const stale = screen.getByText("Crew reading is stale", { exact: true });
    await expect.element(stale).toHaveClass(/text-error/);
    await expect
      .element(screen.getByRole("status").filter({ hasText: "Crew reading is stale" }))
      .toHaveAttribute("role", "status");
    await expect
      .element(screen.getByRole("status").filter({ hasText: "Crew reading is stale" }))
      .toHaveClass(/border-l-2/);
    await expect.element(screen.getByText("No crew readings yet", { exact: true })).toBeVisible();

    await screen.rerender(view(statusWith([])));
    await expect.element(screen.getByText(/Capacity probe failed/)).not.toBeInTheDocument();
    await expect
      .element(screen.getByText("Crew reading is stale", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("No crew readings yet", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Last checked", { exact: true })).toBeVisible();
  });

  it("checklist 14: greys off-team entries with their fixed reasons", async () => {
    await using screen = await render(view(statusWith([])));

    const retired = screen.getByRole("list", { name: "Off the team" }).getByRole("listitem");
    await expect.element(retired).toHaveLength(3);
    await expect.element(retired.nth(0)).toHaveClass(/text-arch-forest\/65/);
    await expect.element(retired.nth(0).getByText("Cursor", { exact: true })).toBeVisible();
    await expect.element(retired.nth(0).getByText("Never launched", { exact: true })).toBeVisible();
    await expect.element(retired.nth(1).getByText("Devin", { exact: true })).toBeVisible();
    await expect.element(retired.nth(1).getByText("Cancelled", { exact: true })).toBeVisible();
    await expect
      .element(retired.nth(2).getByText("Gemini through Antigravity", { exact: true }))
      .toBeVisible();
    await expect.element(retired.nth(2).getByText("Cancelled", { exact: true })).toBeVisible();
  });
});
