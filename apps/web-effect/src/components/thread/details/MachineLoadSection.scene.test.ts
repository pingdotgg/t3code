import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import { Locator } from "effect/ui/testing";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../../services/T3Server.test-fixtures.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { MachineLoadSection, MachineLoadMessage, machineLoadRows } from "./MachineLoadSection.ts";

const GB = 1024 ** 3;
const sample = {
  sampledAt: 1,
  cpuUtilization: 0.42,
  cpuCount: 8,
  availableMemoryBytes: 4 * GB,
  totalMemoryBytes: 16 * GB,
  diskFreeBytes: 50 * GB,
  diskTotalBytes: 500 * GB,
  disks: [
    { mount: "/", freeBytes: 50 * GB, totalBytes: 500 * GB, isT3Storage: true },
    { mount: "D:\\", label: "Games", freeBytes: 200 * GB, totalBytes: 1000 * GB },
  ],
};

it.effect("shows the machine's load, warns on pressure, and hides while disconnected", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MachineLoadSection, { environmentId: memoryEnvironmentId });
    s.shared(I18n, { locale: "en" })
      .loaded(
        "config",
        serverConfig({
          hostPressure: {
            memory: "severe",
            cpu: "none",
            io: "none",
            disk: "none",
            diskFreeBytes: null,
            heaviestAgents: [],
          },
        }),
      )
      .expect(HtmlLocator.role("region", { name: "Machine load" }))
      .toBeAbsent();
    const key = `host-resources:${JSON.stringify(memoryEnvironmentId)}`;
    s.subscription(key, MachineLoadMessage.ReceivedSample({ sample }))
      .expect(HtmlLocator.role("button", { name: "CPU: 42%" }))
      .toExist()
      // Its rows are 24px tall, so the details card's drag grip sizes to them.
      .expect(Locator.attr("data-thread-details-compact-rows"))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Memory: 12.0 GB / 16.0 GB" }))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Disk: 450 GB of 500 GB used, 50.0 GB free" }))
      .toExist()
      .expect(Locator.text("450 GB / 500 GB"))
      .toExist()
      // Memory under severe pressure reads in the error tone; CPU stays plain.
      .expect(Locator.text("12.0 GB / 16.0 GB"))
      .toHaveAttribute("class", /text-error-foreground/)
      .expect(Locator.text("42%"))
      .toHaveAttribute("class", /text-foreground\/80/);

    s.subscription(key, MachineLoadMessage.ReceivedSample({ sample: null }))
      .expect(HtmlLocator.role("button", { name: "CPU: 42%" }))
      .toBeAbsent();
  }),
);

it("the disk tooltip warns, adds every disk up, and lists each with its own use", () => {
  const disk = machineLoadRows(messagesFor("en"), sample, {
    memory: "none",
    cpu: "none",
    io: "none",
    disk: "elevated",
    diskFreeBytes: 40 * GB,
    heaviestAgents: [],
  }).find((row) => row.key === "disk");
  assert.deepStrictEqual(disk?.storage, {
    warning: { tone: "warning", lines: ["Running low on disk space · 40.0 GB free"] },
    headline: "250 GB free across 2 disks",
    detail: "1.22 TB / 1.46 TB used (83%)",
    disks: [
      { key: "/", name: "/", t3: true, usage: "450 GB / 500 GB", percent: "90%" },
      { key: "D:\\", name: "Games (D:)", t3: false, usage: "800 GB / 1000 GB", percent: "80%" },
    ],
  });
});

it.effect("stops sampling the machine while the tab is hidden", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MachineLoadSection, { environmentId: memoryEnvironmentId });
    const key = `host-resources:${JSON.stringify(memoryEnvironmentId)}`;
    s.keepPending("config");
    assert.include(s.subscriptions, key);
    s.visibility(false);
    assert.notInclude(s.subscriptions, key);
    s.visibility(true);
    assert.include(s.subscriptions, key);
  }),
);

it("disk waits get their own Disk I/O row instead of tinting CPU, as apps/web", () => {
  const rows = machineLoadRows(messagesFor("en"), sample, {
    memory: "none",
    cpu: "none",
    io: "severe",
    disk: "none",
    diskFreeBytes: null,
    heaviestAgents: [],
  });
  assert.isNull(rows.find((row) => row.key === "cpu")?.tone);
  const io = rows.find((row) => row.key === "io");
  assert.strictEqual(io?.label, "Disk I/O");
  assert.strictEqual(io?.tone, "error");
  assert.strictEqual(io?.value, "High wait time");
  assert.deepStrictEqual(io?.tooltip, ["Some tasks are waiting for disk reads or writes."]);
});
