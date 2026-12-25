import { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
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
    const checkoutAId = ProjectId.make("laptop-checkout-a");
    const checkoutBId = ProjectId.make("laptop-checkout-b");
    expect(
      workflowSettingStatusValues([
        {
          environmentId: laptopId,
          projectId: null,
          label: "Laptop",
          settings: { workflowsEnabled: true },
        },
        {
          environmentId: serverId,
          projectId: null,
          label: "Server",
          settings: { workflowsEnabled: false },
        },
        {
          environmentId: laptopId,
          projectId: checkoutAId,
          label: "Laptop",
          settings: { workflowsEnabled: true },
        },
        {
          environmentId: laptopId,
          projectId: checkoutBId,
          label: "Laptop",
          settings: { workflowsEnabled: false },
        },
      ]),
    ).toEqual([
      { environmentId: laptopId, projectId: null, label: "Laptop", enabled: true },
      { environmentId: serverId, projectId: null, label: "Server", enabled: false },
      { environmentId: laptopId, projectId: checkoutAId, label: "Laptop", enabled: true },
      { environmentId: laptopId, projectId: checkoutBId, label: "Laptop", enabled: false },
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
