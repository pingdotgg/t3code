import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import { Locator } from "effect/ui/testing";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../../services/T3Server.test-fixtures.ts";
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
      .expect(HtmlLocator.role("button", { name: "Disk: 50.0 GB free" }))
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
