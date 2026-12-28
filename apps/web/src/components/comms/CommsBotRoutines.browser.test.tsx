import { BotId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type BotRoutinesOverview } from "@t3tools/contracts/bots";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { BotRoutinesSection } from "./CommsBotRoutines";

const environmentId = EnvironmentId.make("laptop");
const botId = BotId.make("bot:digest");

const overview: BotRoutinesOverview = {
  botId,
  limits: { dailyBudgetUsd: 5, runCostCapUsd: null, routineCapOverride: null },
  routineCap: 20,
  health: "failing",
  pause: null,
  spentTodayUsd: 1.2,
  ownerDailyBudgetUsd: null,
  ownerSpentTodayUsd: 1.2,
  routines: [
    {
      taskId: "scheduled-task:digest" as never,
      title: "Morning digest",
      enabled: false,
      health: "failing",
      pause: { by: "system", reason: "repeated_failures", at: "2026-12-09T08:00:00.000Z" },
      spentTodayUsd: 1.2,
      lastRun: null,
    },
  ],
  alerts: [],
};

const state = vi.hoisted(() => ({ setLimits: vi.fn(), setCap: vi.fn() }));
const allowed = Atom.make(true);
const denied = Atom.make(false);

vi.mock("../settings/SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => null,
  useSettingsScope: () => ({
    environment: { environmentId: "laptop", connection: { phase: "connected" } },
  }),
}));
vi.mock("~/state/bots", () => ({
  botsEnvironment: {
    list: () => "list",
    routines: () => "routines",
    setRoutineLimits: { run: state.setLimits, permissionAtom: () => allowed },
    setRoutineCap: { run: state.setCap, permissionAtom: () => denied },
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: (atom: string) => ({
    data:
      atom === "list"
        ? { bots: [{ id: "bot:digest", name: "Digest" }] }
        : atom === "routines"
          ? overview
          : null,
    error: null,
    isPending: false,
    refresh: () => {},
  }),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { run: unknown }) => command.run,
}));

describe("BotRoutinesSection", () => {
  it("shows a bot's spend, health and why a routine is paused, and saves its budgets", async () => {
    state.setLimits.mockReset().mockResolvedValue({ _tag: "Success", value: overview });
    await using _ = await render(<BotRoutinesSection />);
    await expect.element(page.getByText("$1.20 of $5.00 today · 1 of 20 routines")).toBeVisible();
    await userEvent.click(page.getByRole("button", { name: "Details" }));
    await expect
      .element(
        page.getByText("Paused by the system: failed three times in a row", { exact: false }),
      )
      .toBeVisible();
    // Only an Admin changes the routine limit.
    await expect.element(page.getByLabelText("Routine limit (Admin)")).toBeDisabled();
    await userEvent.fill(page.getByLabelText("Cost cap per run (USD)"), "0.50");
    await userEvent.click(page.getByRole("button", { name: "Save limits" }));
    expect(state.setLimits).toHaveBeenCalledWith({
      environmentId,
      input: { botId, dailyBudgetUsd: 5, runCostCapUsd: 0.5, ownerDailyBudgetUsd: null },
    });
    expect(state.setCap).not.toHaveBeenCalled();
  });
});
