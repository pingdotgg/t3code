import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  IssueTrackerAccountId,
  type IssueTrackerConnectionList,
  IssueTrackerKind,
} from "@t3tools/contracts/issue";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  issueTrackerConnectTargets,
  issueTrackerRows,
  issueTrackerStatus,
} from "../issueTrackerHosts.ts";
import type { SourceControlEnvironment } from "../sourceControlHosts.ts";
import { boundIssueTrackerScopes, issueTrackerBindingFor } from "./issueTrackers.ts";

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

it("lists a tracker once and never offers to replace an environment's credential", () => {
  const environments = ["laptop", "server", "studio"].map(
    (id) => ({ environmentId: EnvironmentId.make(id), label: id }) as SourceControlEnvironment,
  );
  const [row, ...others] = issueTrackerRows(
    environments,
    new Map(
      environments.map(({ environmentId, label }) => [
        environmentId,
        AsyncResult.success({
          trackers: [
            {
              tracker: "linear",
              displayName: "Linear",
              connected: label !== "server",
              account: label === "server" ? null : "me",
            },
          ],
          bindings: {},
        } as unknown as IssueTrackerConnectionList),
      ]),
    ),
  );
  expect(others).toEqual([]);
  expect(issueTrackerStatus(row!, mSource)).toBe("Mixed · not connected on server");
  expect(issueTrackerConnectTargets(row!, () => true)?.environments).toEqual([environments[1]]);
});
