import { createInstance } from "@module-federation/runtime";
import * as Contracts from "@t3tools/contracts";
import * as PluginFeature from "@t3tools/plugin-api/feature";
import * as PluginFeatureClient from "@t3tools/plugin-api/feature-client";
import { featureClientShareKeys, makeFeatureHostShares } from "@t3tools/plugin-api/feature-sharing";
import * as PluginUi from "@t3tools/plugin-api/ui";
import { makeUiHostShares, uiClientShareKeys } from "@t3tools/plugin-api/ui-sharing";
import * as EffectSchema from "effect/Schema";
import * as JsxDevRuntime from "react/jsx-dev-runtime";
import * as JsxRuntime from "react/jsx-runtime";
import * as React from "react";

import { providerClientShares } from "../src/federation/shares";

const featureModules = {
  "@t3tools/contracts": Contracts,
  "@t3tools/plugin-api/feature": PluginFeature,
  "@t3tools/plugin-api/feature-client": PluginFeatureClient,
  "effect/Schema": EffectSchema,
} satisfies Record<
  Exclude<(typeof featureClientShareKeys)[number], (typeof uiClientShareKeys)[number]>,
  object
>;

const uiModules = {
  react: React,
  "react/jsx-runtime": JsxRuntime,
  "react/jsx-dev-runtime": JsxDevRuntime,
  "@t3tools/plugin-api/ui": PluginUi,
} satisfies Record<(typeof uiClientShareKeys)[number], object>;

const uiClientShares = makeUiHostShares(uiModules);
const featureClientShares = makeFeatureHostShares(featureModules);

export function createTestFederationHost() {
  return createInstance({
    name: "t3_web_host",
    remotes: [],
    shared: { ...providerClientShares, ...uiClientShares, ...featureClientShares },
    shareStrategy: "loaded-first",
  });
}
