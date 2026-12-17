import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";

import { cursorClient } from "../client.ts";
import { grokPluginIdentity } from "./release.ts";

export const providerPlugin = {
  ...grokPluginIdentity,
  target: "web",
  providers: [{ localId: "cursor", driverKind: cursorClient.driverKind, client: cursorClient }],
} satisfies ClientProviderPlugin;
