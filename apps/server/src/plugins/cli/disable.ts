import * as Console from "effect/Console";
import * as Effect from "effect/Effect";

import { setPluginEnabled } from "../enablement/setPluginEnabled.ts";
import { resolveRefreshHostVersion } from "../hostVersion.ts";

export const disablePlugin = Effect.fn("PluginCli.disable")(function* (
  id: string,
  baseDir?: string,
) {
  const record = yield* setPluginEnabled(id, false, resolveRefreshHostVersion(), baseDir);
  yield* Console.log(`${record.id}: ${record.status}`);
});
