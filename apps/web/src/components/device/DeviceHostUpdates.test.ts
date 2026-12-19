import { EnvironmentId, type DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { dismissHostFailure, keepDismissedHostFailures } from "./DeviceHostUpdates";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const offline: DeviceServiceState["hostStatuses"] = {
  ssh: { status: "failed", detail: "ssh: connect timed out" },
};
const dismissed = dismissHostFailure({}, local, "ssh", "ssh: connect timed out");

describe("dismissed device host failures", () => {
  it("keeps a dismissed failure hidden only while it lasts", () => {
    expect(keepDismissedHostFailures(dismissed, local, offline)).toBe(dismissed);
    expect(keepDismissedHostFailures(dismissed, local, { ssh: { status: "starting" } })).toEqual(
      {},
    );
    expect(
      keepDismissedHostFailures(dismissed, local, {
        ssh: { status: "failed", detail: "ssh: host key changed" },
      }),
    ).toEqual({});
  });

  it("does not hide the same failure in another environment", () => {
    expect(keepDismissedHostFailures(dismissed, remote, offline)).toEqual({});
  });
});
