import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { it } from "@effect/vitest";
import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Effect from "effect/Effect";

import { I18n } from "../../../i18n/I18n.ts";
import { serverConfig } from "../../../../testkit/fixtures/ServerConfig.ts";
import { LOCAL_ENVIRONMENT_ID } from "../../../../testkit/fixtures/ViewModels.ts";
import { CollapsedLimits, ReadNow, UsageSection, UsageSectionMessage } from "./UsageSection.ts";

const readNow = ReadNow.make();
const now = UsageSectionMessage.ReadClock({ nowMs: Date.parse("2026-11-26T12:00:00.000Z") });

const codex = ProviderInstanceId.make("codex");
const props = {
  environmentId: LOCAL_ENVIRONMENT_ID,
  providerInstanceId: codex,
  model: null,
  context: null,
  showUsage: true,
  showContext: false,
};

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

it.effect("the context row's name carries its token details, which NVDA browse mode reads", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(UsageSection, {
      ...props,
      showUsage: false,
      showContext: true,
      context: {
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        autoCompactThreshold: 967_000,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
      },
    });
    s.shared(I18n, { locale: "en" })
      .shared(CollapsedLimits, [])
      .expect(
        HtmlLocator.role("button", {
          name: /^Context: 9% used\. .*Cached: .*Output: .*Compacts at /,
        }),
      )
      .toExist();
  }),
);
