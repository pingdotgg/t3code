import type { DeviceServiceState } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { hostFailureKey, keepDismissedHostFailures } from "./DeviceHostUpdates";

type Statuses = DeviceServiceState["hostStatuses"];
const offline: Statuses = { ssh: { status: "failed", detail: "ssh: connect timed out" } };

function dismiss(statuses: Statuses) {
  const key = hostFailureKey(statuses["ssh"]);
  return key === null ? {} : { ssh: key };
}

describe("dismissed device host failures", () => {
  it("keeps a dismissed failure hidden while it lasts", () => {
    const dismissed = dismiss(offline);
    const kept = keepDismissedHostFailures(dismissed, { ...offline });
    expect(kept).toBe(dismissed);
    expect(kept["ssh"]).toBe(hostFailureKey(offline["ssh"]));
  });

  it("shows a new failure of the same host", () => {
    const dismissed = dismiss(offline);
    const retrying = keepDismissedHostFailures(dismissed, { ssh: { status: "starting" } });
    expect(retrying).toEqual({});
    expect(keepDismissedHostFailures(retrying, offline)["ssh"]).toBeUndefined();
    const otherCause = { ssh: { status: "failed" as const, detail: "ssh: host key changed" } };
    expect(keepDismissedHostFailures(dismissed, otherCause)).toEqual({});
  });
});
