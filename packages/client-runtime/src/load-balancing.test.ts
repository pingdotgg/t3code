import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { expect, it } from "vite-plus/test";

import { environmentsOfferingModels, mergeMachineModels } from "./load-balancing.ts";

const here = EnvironmentId.make("here");
const there = EnvironmentId.make("there");
const instanceId = ProviderInstanceId.make("opencode");
const entry = { instanceId, driverKind: ProviderDriverKind.make("opencode") };
const models = (...slugs: string[]) => slugs.map((slug) => ({ slug, name: slug }));

it("lists models only another machine offers and finds the machine for each", () => {
  const machines = [
    { environmentId: here, instances: [{ entry, options: models("shared") }] },
    { environmentId: there, instances: [{ entry, options: models("shared", "ajax", "hidden") }] },
  ];
  const merged = mergeMachineModels({
    environmentId: here,
    entries: [entry],
    optionsByInstance: new Map([[instanceId, models("shared")]]),
    machines,
    hiddenModels: () => ["hidden"],
  });
  expect(merged.optionsByInstance.get(instanceId)).toEqual(models("shared", "ajax"));
  const offering = (...slugs: string[]) =>
    environmentsOfferingModels(
      machines,
      slugs.map((model) => ({ instanceId, model })),
      here,
    );
  expect(offering("shared")).toEqual([here, there]);
  expect(offering("shared", "ajax")).toEqual([there]);
  expect(offering("missing")).toEqual([]);
});
