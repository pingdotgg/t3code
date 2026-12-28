import { BotId, EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { type Bot } from "@t3tools/contracts/bots";
import { type RoutineImportPlan } from "@t3tools/contracts/routineImport";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { RoutineImportSectionBody } from "./CommsRoutineImport";

const environmentId = EnvironmentId.make("laptop");
const t3Bot = BotId.make("bot:t3-a");

const plan = (botId: BotId | null): RoutineImportPlan => ({
  bots: [
    {
      sourceBotId: "bot-a",
      owner: "owner-a@example.test",
      name: "Synthetic Bot",
      botId,
      hasSelfExport: true,
      deleted: 2,
      paused: 0,
      items: [
        {
          sourceId: "r-1",
          name: "Morning digest",
          sourceTrigger: "cron",
          action: botId === null ? "attention" : "create",
          ...(botId === null ? { reason: "unmapped_bot" as const } : {}),
          notes: [],
        },
        {
          sourceId: "r-2",
          name: "Triage mentions",
          sourceTrigger: "slack_mention",
          action: "attention",
          reason: "needs_trigger",
          needsTrigger: "slack_mention",
          notes: [],
        },
        {
          sourceId: "r-3",
          name: "Primary intro",
          sourceTrigger: "unknown",
          action: "skip",
          reason: "platform_default",
          behaviour: "intro_on_first_contact",
          notes: [],
        },
      ],
    },
  ],
  problems: [],
});

const state = vi.hoisted(() => ({ plan: vi.fn(), apply: vi.fn() }));
const allowed = Atom.make(true);

vi.mock("~/state/bots", () => ({
  botsEnvironment: {
    list: () => "bots",
    planRoutineImport: { run: state.plan, permissionAtom: () => allowed },
    applyRoutineImport: { run: state.apply, permissionAtom: () => allowed },
  },
}));
vi.mock("~/state/query", () => ({
  useEnvironmentQuery: () => ({
    data: { bots: [{ id: t3Bot, name: "Desk Bot" } as unknown as Bot] },
    error: null,
    isPending: false,
    refresh: () => {},
  }),
}));
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: { run: unknown }) => command.run,
}));

const success = (value: unknown) => ({ _tag: "Success", value });
const CSV =
  "owner,sand_agent_id,automation_id,name\nowner-a@example.test,bot-a,r-1,Morning digest\n";

describe("RoutineImportSection", () => {
  it("previews an import, maps a bot, and imports its routines turned off", async () => {
    state.plan
      .mockReset()
      .mockImplementation(({ input }) =>
        Promise.resolve(success(plan(input.mappings.length > 0 ? t3Bot : null))),
      );
    state.apply.mockReset().mockResolvedValue(
      success({
        created: [{ sourceId: "r-1", taskId: ScheduledTaskId.make("task-1"), botId: t3Bot }],
        plan: plan(t3Bot),
      }),
    );
    await using _ = await render(<RoutineImportSectionBody environmentId={environmentId} />);

    await userEvent.upload(
      page.getByLabelText("Inventory CSV"),
      new File([CSV], "routines_inventory.csv", { type: "text/csv" }),
    );
    await userEvent.click(page.getByRole("button", { name: "Preview import" }));
    expect(state.plan).toHaveBeenCalledWith({
      environmentId,
      input: { inventoryCsv: CSV, selfExports: [], mappings: [] },
    });
    await expect.element(page.getByText("0 to create, 1 to skip, 2 need attention")).toBeVisible();
    await expect.element(page.getByText("Waits for the slack_mention trigger")).toBeVisible();
    await expect.element(page.getByText("No T3 bot chosen")).toBeVisible();
    await expect
      .element(page.getByText("Platform default: turn on Intro on first contact instead"))
      .toBeVisible();
    expect(page.getByRole("button", { name: "Import", exact: true }).query()).toBeNull();

    await page.getByRole("combobox", { name: "T3 bot for Synthetic Bot" }).click();
    await page.getByRole("option", { name: "Desk Bot" }).click();
    expect(state.plan).toHaveBeenLastCalledWith({
      environmentId,
      input: {
        inventoryCsv: CSV,
        selfExports: [],
        mappings: [{ sourceBotId: "bot-a", botId: t3Bot }],
      },
    });
    await expect.element(page.getByText("1 to create, 1 to skip, 1 need attention")).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: "Import", exact: true }));
    expect(state.apply).toHaveBeenCalledWith({
      environmentId,
      input: {
        inventoryCsv: CSV,
        selfExports: [],
        mappings: [{ sourceBotId: "bot-a", botId: t3Bot }],
      },
    });
    await expect
      .element(
        page.getByText(
          "Imported 1 routine, turned off. Turn each on in Routines when it is ready.",
        ),
      )
      .toBeVisible();
  });
});
