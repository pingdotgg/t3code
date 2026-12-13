import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { pendingYosiMemberships, planYosiGroupImport } from "./yosiGroupImport";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const payment = { id: "legacy1", name: "Payments" };
const native = { id: "native1", name: "Payments" };
const alreadyImported = { ...payment, name: "Renamed after import" };

const shell = (environmentId: EnvironmentId, id: string, group: typeof payment | null = null) => ({
  environmentId,
  id: ThreadId.make(id),
  group,
});

describe("Yosi group import", () => {
  it("keeps existing memberships and uses one group identity across machines", () => {
    const groups = [
      {
        ...payment,
        threadKeys: [
          "local:open",
          "remote:open",
          "local:conflict",
          "local:existing",
          "local:missing",
        ],
      },
    ];
    const threads = [
      shell(local, "open"),
      shell(remote, "open"),
      shell(local, "conflict", native),
      shell(local, "existing", alreadyImported),
    ];
    const plan = planYosiGroupImport(
      pendingYosiMemberships(groups, []),
      threads,
      new Set([local, remote]),
    );

    expect(plan.changes).toEqual([
      { key: "legacy1:local:open", thread: threads[0], group: alreadyImported },
      { key: "legacy1:remote:open", thread: threads[1], group: alreadyImported },
    ]);
    expect(plan.completed).toEqual(["legacy1:local:existing"]);
    expect(plan.conflicts).toBe(1);
    expect(plan.unavailable).toBe(1);
  });

  it("retries unavailable members without reattaching an imported thread that left its group", () => {
    const groups = [{ ...payment, threadKeys: ["local:done", "remote:later", "remote:later"] }];
    const threads = [shell(local, "done"), shell(remote, "later")];
    const pending = pendingYosiMemberships(groups, ["legacy1:local:done"]);
    const offline = planYosiGroupImport(pending, threads, new Set([local]));
    expect(offline.changes).toHaveLength(0);
    expect(offline.unavailable).toBe(1);
    const online = planYosiGroupImport(pending, threads, new Set([local, remote]));
    expect(online.changes).toEqual([
      { key: "legacy1:remote:later", thread: threads[1], group: payment },
    ]);
  });

  it("fits a legacy group name within the upstream contract", () => {
    const name = "A".repeat(100);
    const groups = [{ id: payment.id, name, threadKeys: ["local:open"] }];
    const plan = planYosiGroupImport(
      pendingYosiMemberships(groups, []),
      [shell(local, "open")],
      new Set([local]),
    );
    expect(plan.changes[0]?.group).toEqual({ id: payment.id, name: name.slice(0, 80) });
  });
});
