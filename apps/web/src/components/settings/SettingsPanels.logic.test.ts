import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  syncAutoSettleDaysField,
  workflowSettingStatusValues,
} from "./SettingsPanels.logic";

describe("mixed workflow setting status", () => {
  it("preserves each resolved target's value, including same-environment targets", () => {
    const laptopId = EnvironmentId.make("laptop");
    const serverId = EnvironmentId.make("server");
    expect(
      workflowSettingStatusValues([
        { environmentId: laptopId, label: "Laptop", settings: { workflowsEnabled: true } },
        { environmentId: serverId, label: "Server", settings: { workflowsEnabled: false } },
        {
          environmentId: laptopId,
          label: "Laptop checkout A",
          settings: { workflowsEnabled: true },
        },
        {
          environmentId: laptopId,
          label: "Laptop checkout B",
          settings: { workflowsEnabled: false },
        },
      ]),
    ).toEqual([
      { environmentId: laptopId, label: "Laptop", enabled: true },
      { environmentId: serverId, label: "Server", enabled: false },
      { environmentId: laptopId, label: "Laptop checkout A", enabled: true },
      { environmentId: laptopId, label: "Laptop checkout B", enabled: false },
    ]);
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
