import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { settleFormSave, startFormSave } from "./environmentForm.ts";
import {
  addProviderTo,
  chooseAcpAgent,
  chooseNewProvider,
  newProviderOptions,
  type NewProviderForm,
  newProviderForm,
  newProviderView,
  sameSentProvider,
  toggleNewProviderEnvironment,
  updateNewProvider,
  updateNewProviderText,
} from "./newProvider.ts";
import type { ProvidersEnvironment } from "./providersMatrix.ts";

const claude = {
  key: "claudeAgent",
  driverKind: ProviderDriverKind.make("claudeAgent"),
  label: "Claude",
};
const uuid = () => "uuid";
const environment = (
  id: string,
  providerInstances: Record<string, ProviderInstanceConfig> = {},
  online = true,
): ProvidersEnvironment => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  machine: "server",
  online,
  canManage: true,
  providers: [],
  config: online
    ? ({
        environment: { label: id, capabilities: {} },
        settings: { ...DEFAULT_SERVER_SETTINGS, providerInstances },
      } as unknown as ProvidersEnvironment["config"])
    : null,
});
const view = (form: NewProviderForm, ...environments: ProvidersEnvironment[]) =>
  newProviderView(form, environments)!;

describe("new provider", () => {
  it("adds a signed-in config folder as another account, with an ID free on every environment", () => {
    const work = { driver: claude.driverKind, displayName: "Work" };
    const mac = environment("mac");
    const mini = environment("mini", { claudeAgent_work: work });
    let form = updateNewProvider(chooseNewProvider(newProviderForm([mac, mini]), claude, uuid), {
      label: " Work ",
    });
    expect(view(form, mac, mini).targets.chosen).toEqual([]);
    form = toggleNewProviderEnvironment(form, mac.environmentId);
    form = toggleNewProviderEnvironment(form, mini.environmentId);
    const { instance } = view(form, mac, mini).description!;
    form = updateNewProviderText(form, instance, "config.homePath", "~/.claude-work");
    expect(view(form, mac, mini).sent).toEqual({
      instanceId: "claudeAgent_work_2",
      instance: {
        driver: "claudeAgent",
        enabled: true,
        displayName: "Work",
        config: { homePath: "~/.claude-work" },
      },
    });
  });

  it("adds an agent only where its download worked", async () => {
    const mac = environment("mac");
    const mini = environment("mini");
    const [registry] = newProviderOptions([mac, mini]).agents;
    let form = chooseNewProvider(newProviderForm([mac, mini]), registry!, uuid);
    form = toggleNewProviderEnvironment(form, mac.environmentId);
    form = toggleNewProviderEnvironment(form, mini.environmentId);
    form = chooseAcpAgent(form, {
      id: "devin",
      name: "Devin",
      icon: null,
    } as AcpRegistrySearchAgent);
    const { sent } = view(form, mac, mini);
    const created: string[] = [];
    const outcome = await addProviderTo(
      [mac, mini],
      sent!,
      () => ({}),
      async (id) => {
        created.push(id);
        return AsyncResult.success(null);
      },
      async (id, agentId) =>
        id === "mini" && agentId === "devin"
          ? AsyncResult.failure(Cause.fail(new Error("No build for this machine.")))
          : AsyncResult.success(null),
    );
    expect(created).toEqual(["mac"]);
    expect(
      outcome.failed.map(({ environment: { label }, reason }) => [label, reason(mSource)]),
    ).toEqual([["mini", "No build for this machine."]]);
    expect(sent).toMatchObject({
      instanceId: "acpRegistry_devin",
      instance: { displayName: "Devin" },
    });
  });

  it("retries only what is missing with the same ID, and counts a write whose reply was lost", () => {
    const mac = environment("mac");
    const mini = environment("mini");
    let form = chooseNewProvider(newProviderForm([mac]), claude, uuid);
    form = toggleNewProviderEnvironment(form, mini.environmentId);
    const sent = view(form, mac, mini).sent!;
    const choice = settleFormSave(
      startFormSave(form.choice, [mac, mini]),
      sent,
      new Set(),
      { saved: [mac], failed: [{ environment: mini, reason: () => "dropped" }] },
      sameSentProvider,
    );
    form = updateNewProvider({ ...form, choice }, { label: "Changed" });

    const saved = { [sent.instanceId]: sent.instance };
    const partly = view(form, environment("mac", saved), mini);
    expect(partly.sent).toEqual(sent);
    expect(partly.targets).toMatchObject({ chosen: [{ label: "mini" }], complete: false });
    expect(view(form, environment("mac", saved), environment("mini", saved)).targets).toMatchObject(
      { chosen: [], complete: true, landed: true },
    );
  });
});
