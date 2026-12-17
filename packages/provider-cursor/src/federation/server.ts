import type { ServerProviderPlugin } from "@t3tools/plugin-api/server";
import type { ProviderUsageReaderEnv } from "@t3tools/provider-core/server/driver";

import { CursorDriver, type CursorDriverEnv } from "../server.ts";
import { grokPluginIdentity } from "./release.ts";

export const providerPlugin = {
  ...grokPluginIdentity,
  target: "node",
  providers: [{ localId: "cursor", driverKind: CursorDriver.driverKind, driver: CursorDriver }],
} satisfies ServerProviderPlugin<CursorDriverEnv, ProviderUsageReaderEnv<typeof CursorDriver>>;
