import { IssueTrackerAccountId, IssueTrackerKind } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  availableIssueAutomationContainers,
  boundIssueTrackerScopes,
  issueTrackerBindingFor,
} from "./issueTrackers.ts";

describe("boundIssueTrackerScopes", () => {
  it("keeps each account's teams apart, and binds new picks with that account", () => {
    const tracker = IssueTrackerKind.make("linear");
    const second = { tracker, accountId: IssueTrackerAccountId.make("second") };
    const binding = issueTrackerBindingFor(second, [], ["ENG", "OPS"]) ?? undefined;
    expect(binding).toEqual({ ...second, scope: "ENG", additionalScopes: ["OPS"] });
    expect(boundIssueTrackerScopes(second, binding)).toEqual(["ENG", "OPS"]);
    expect(boundIssueTrackerScopes({ tracker }, binding)).toEqual([]);
  });
});

it("excludes saved rule containers only within the catalog's workspace", () => {
  const available = availableIssueAutomationContainers(
    {
      workspace: "demo.atlassian.net",
      containers: [
        { id: "17", name: "Delivery" },
        { id: "18", name: "Ops" },
      ],
    },
    [
      { workspace: "other.atlassian.net", containerId: "17" },
      { workspace: "Demo.ATLASSIAN.net", containerId: "18" },
    ],
  );
  expect(available).toEqual([{ id: "17", name: "Delivery" }]);
});
