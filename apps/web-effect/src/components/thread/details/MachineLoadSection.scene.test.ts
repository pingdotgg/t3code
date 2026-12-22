import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { assert, it } from "@effect/vitest";
import { Locator } from "effect/ui/testing";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../../testkit/fixtures/ViewModels.ts";
import { MachineLoadSection, MachineLoadMessage } from "./MachineLoadSection.ts";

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
    const s = yield* HtmlScene.make(MachineLoadSection, { environmentId: LOCAL_ENVIRONMENT_ID });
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
    const key = `host-resources:${JSON.stringify(LOCAL_ENVIRONMENT_ID)}`;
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

it.effect("stops sampling the machine while the tab is hidden", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(MachineLoadSection, { environmentId: LOCAL_ENVIRONMENT_ID });
    const key = `host-resources:${JSON.stringify(LOCAL_ENVIRONMENT_ID)}`;
    s.keepPending("config");
    assert.include(s.subscriptions, key);
    s.visibility(false);
    assert.notInclude(s.subscriptions, key);
    s.visibility(true);
    assert.include(s.subscriptions, key);
  }),
);
