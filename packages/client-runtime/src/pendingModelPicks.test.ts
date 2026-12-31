import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import {
  applyPendingModelPicks,
  pendingModelPicksAtom,
  saveModelPick,
} from "./pendingModelPicks.ts";

const environmentId = EnvironmentId.make("remote");
const setting = "defaultModelSelection";
const pick = (model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model,
});

it("shows each model picked in Settings until the environment reports it or the save fails", async () => {
  const registry = AtomRegistry.make();
  let live: ServerSettings = { ...DEFAULT_SERVER_SETTINGS, [setting]: pick("a") };
  const targets = () => [
    {
      environment: { environmentId, serverConfig: { settings: live } },
      projectId: null,
      settings: live,
    },
  ];
  const shown = () =>
    applyPendingModelPicks(targets(), registry.get(pendingModelPicksAtom))[0]!.settings[setting]
      ?.model;
  const save = (model: string) => {
    const reply = Promise.withResolvers<boolean>();
    const done = saveModelPick({
      registry,
      readSettings: () => live,
      targets: targets(),
      setting,
      selection: pick(model),
      save: () => reply.promise,
    });
    return (saved: boolean) => {
      reply.resolve(saved);
      return done;
    };
  };

  const answerB = save("b");
  expect(shown()).toBe("b");
  const answerA = save("a");
  expect(shown()).toBe("a");
  await answerB(true);
  expect(shown()).toBe("a");
  live = { ...live, [setting]: pick("b") };
  expect(shown()).toBe("a");
  await answerA(true);
  expect(shown()).toBe("a");
  live = { ...live, [setting]: pick("elsewhere") };
  expect(shown()).toBe("elsewhere");

  // Both saves are answered before the environment reports either.
  live = { ...live, [setting]: pick("a") };
  const answerSecondB = save("b");
  const answerSecondA = save("a");
  await answerSecondB(true);
  await answerSecondA(true);
  expect(shown()).toBe("a");
  live = { ...live, [setting]: pick("elsewhere") };

  const answerC = save("c");
  expect(shown()).toBe("c");
  await answerC(false);
  expect(shown()).toBe("elsewhere");
  expect(registry.get(pendingModelPicksAtom)).toEqual([]);
  registry.dispose();
});
