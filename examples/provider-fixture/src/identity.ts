import { ProviderDriverKind } from "@t3tools/contracts";

export const fixtureIdentity = {
  pluginId: "t3/reference-provider",
  releaseId: "fixture-v1",
  hostApiVersion: "1",
} as const;

export const fixtureDriverKind = ProviderDriverKind.make("federationFixture");
export const fixtureLocalId = "fixture";
