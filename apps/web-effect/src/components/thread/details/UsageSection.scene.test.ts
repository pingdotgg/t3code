import { DEFAULT_CLIENT_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { Component } from "effect/ui";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { Collapsible } from "../../../ui/index.ts";
import { serverConfig } from "../../../services/ServerConfig.test-fixtures.ts";
import { memoryEnvironmentId } from "../../../services/T3Server.test-fixtures.ts";
import {
  CollapsedLimits,
  ReadNow,
  UsageSection,
  UsageSectionMessage,
  collapsedLimitsKey,
} from "./UsageSection.ts";

const readNow = ReadNow.make();
const now = UsageSectionMessage.ReadClock({ nowMs: Date.parse("2026-11-26T12:00:00.000Z") });

const codex = ProviderInstanceId.make("codex");
const props = {
  environmentId: memoryEnvironmentId,
  providerInstanceId: codex,
  model: null,
  context: null,
  showUsage: true,
  showContext: false,
};
const config = serverConfig({
  providers: [
    {
      instanceId: "codex",
      driver: "codex",
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-26T12:00:00.000Z",
      models: [],
      usageLimits: {
        checkedAt: "2026-11-26T12:00:00.000Z",
        windows: [
          { id: "5h", kind: "session", label: "5-hour", usedPercent: 30 },
          { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 },
        ],
      },
    },
  ],
});
const groupKey = JSON.stringify(["codex", undefined]);

it.effect("folds a provider's limits into one row that starts closed and remembers opening", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(UsageSection, props);
    const open = CollapsedLimits.set(collapsedLimitsKey(memoryEnvironmentId, codex), {
      [groupKey]: false,
    });
    s.shared(I18n, { locale: "en" })
      .shared(CollapsedLimits, {})
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", config)
      .resolve(readNow, now)
      // Closed, the row names the weekly window and shows its balance alone.
      .expect(HtmlLocator.role("button", { name: /Codex.*Weekly.*75%/ }))
      .toHaveAttribute("aria-expanded", "false")
      .expect(HtmlLocator.role("button", { name: "5-hour: 70% left" }))
      .toBeAbsent()
      .childEmit(Collapsible.Root, groupKey, {
        _tag: "Toggled",
        open: true,
        reason: "trigger-press",
      })
      .expectExact(open)
      .resolve(open, Component.noop);
  }),
);

it.effect("keeps a row open that an older save left open", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(UsageSection, props);
    // The old saved array named only the closed rows.
    s.shared(I18n, { locale: "en" })
      .shared(CollapsedLimits, [])
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", config)
      .resolve(readNow, now)
      .expect(HtmlLocator.role("button", { name: /Codex/ }))
      .toHaveAttribute("aria-expanded", "true")
      .expect(HtmlLocator.role("button", { name: "5-hour: 70% left" }))
      .toExist()
      .expect(HtmlLocator.role("button", { name: "Weekly: 75% left" }))
      .toExist();
  }),
);

it.effect("a limit's name carries its reset time, which NVDA browse mode reads (#47178)", () =>
  Effect.gen(function* () {
    const resetting = serverConfig({
      providers: [
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-26T12:00:00.000Z",
          models: [],
          usageLimits: {
            checkedAt: "2026-11-26T12:00:00.000Z",
            windows: [
              {
                id: "5h",
                kind: "session",
                label: "5-hour",
                usedPercent: 30,
                resetsAt: "2026-11-26T14:00:00.000Z",
              },
            ],
          },
        },
      ],
    });
    const s = yield* HtmlScene.make(UsageSection, props);
    s.shared(I18n, { locale: "en" })
      .shared(CollapsedLimits, [])
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", resetting)
      .resolve(readNow, now)
      .expect(HtmlLocator.role("button", { name: /^5-hour: 70% left\. Resets in .+ · / }))
      .toExist();
  }),
);

it.effect("follows another tab opening a provider row, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(UsageSection, props);
    const key = collapsedLimitsKey(memoryEnvironmentId, codex);
    const opened = CollapsedLimits.set(key, { [groupKey]: false });
    s.shared(I18n, { locale: "en" })
      .shared(CollapsedLimits, {})
      .loaded("settings", DEFAULT_CLIENT_SETTINGS)
      .loaded("config", config)
      .resolve(readNow, now)
      .subscription(
        `collapsed-limits-elsewhere:${JSON.stringify(key)}`,
        UsageSectionMessage.ChangedLimitGroupsElsewhere({
          raw: JSON.stringify({ [groupKey]: false }),
        }),
      )
      .expectExact(opened)
      .resolve(opened, Component.noop);
  }),
);
