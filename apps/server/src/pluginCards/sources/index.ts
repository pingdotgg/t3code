import type { PluginCardSourceFactory } from "../core/PluginCardSource.ts";
import { dispatchPlanSource } from "./dispatchPlanSource.ts";
import { dispatchWaveSource } from "./dispatchWaveSource.ts";
import { gittySource } from "./gittySource.ts";
import { iter8Source } from "./iter8Source.ts";
import { jarvisSource } from "./jarvisSource.ts";
import { livecheckSource } from "./livecheckSource.ts";
import { reviewdeskSource } from "./reviewdesk/reviewdeskSource.ts";

export const pluginCardSources: ReadonlyArray<PluginCardSourceFactory> = [
  dispatchPlanSource,
  dispatchWaveSource,
  gittySource,
  iter8Source,
  livecheckSource,
  jarvisSource,
  reviewdeskSource,
];
