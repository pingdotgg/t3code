import type { ClientProviderPlugin } from "@t3tools/plugin-api/client";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { fixtureDriverKind, fixtureIdentity, fixtureLocalId } from "./identity.ts";
import { FixtureSettings } from "./settings.ts";

export const fixtureClient = defineProviderClient({
  driverKind: fixtureDriverKind,
  label: "Federation fixture",
  modelFamilies: ["Fixture "],
  settingsSchema: FixtureSettings,
  hasDefaultInstance: false,
  featured: false,
});

export const providerPlugin = {
  ...fixtureIdentity,
  target: "web",
  providers: [{ localId: fixtureLocalId, driverKind: fixtureDriverKind, client: fixtureClient }],
} satisfies ClientProviderPlugin;
