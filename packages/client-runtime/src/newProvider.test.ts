import type { AcpRegistrySearchAgent } from "@t3tools/contracts/acpRegistry";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { settleFormSave, startFormSave } from "./environmentForm.ts";
import {
  addProviderTo,
  applyNewProviderInstance,
  chooseAcpAgent,
  chooseNewProvider,
  newProviderOptions,
  hasNewProviderInput,
  newProviderAwaitsSignIn,
  newProviderSecret,
  newProviderSignIn,
  newProviderVariable,
  updateNewProviderVariable,
  updateNewProviderSecret,
  type NewProviderForm,
  newProviderForm,
  newProviderView,
  sameSentProvider,
  toggleNewProviderEnvironment,
  updateNewProvider,
  updateNewProviderId,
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
  canWriteSettings: true,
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
  it("keeps new Claude logins separate even when an account name is reused", () => {
    const mac = environment("mac");
    const add = (id: string) => {
      const form = chooseNewProvider(newProviderForm([mac]), claude, () => id);
      expect(hasNewProviderInput(form, [mac])).toBe(false);
      return updateNewProvider(form, { label: "Work" });
    };
    const form = add("first");
    const first = view(form, mac).sent!;
    expect(first.instance.config).toEqual({ homePath: "~/.claude-t3/first" });
    expect(view(form, mac).sent).toEqual(first);
    const cleared = updateNewProviderText(form, first.instance, "config.homePath", "");
    expect(view(cleared, mac).sent!.instance.config).toBeUndefined();
    expect(view(add("second"), mac).sent?.instance.config).toEqual({
      homePath: "~/.claude-t3/second",
    });
  });

  it("recognizes a lost Claude create by its generated folder even after another client edits it", () => {
    const mac = environment("mac");
    const form = updateNewProvider(chooseNewProvider(newProviderForm([mac]), claude, uuid), {
      label: "Work",
    });
    const sent = view(form, mac).sent!;
    const choice = settleFormSave(
      startFormSave(form.choice, [mac]),
      sent,
      new Set(),
      { saved: [], failed: [{ environment: mac, reason: () => "dropped" }] },
      sameSentProvider,
    );
    const copied = applyNewProviderInstance(form, sent.instance);
    const retry = updateNewProvider({ ...copied, choice }, { label: "Edited" });
    const changed = { ...sent.instance, enabled: false, displayName: "Renamed" };
    const reconnected = environment("mac", { [sent.instanceId]: changed });
    expect(view(retry, reconnected).targets).toMatchObject({
      chosen: [],
      complete: true,
      landed: true,
    });
    // The original write may still be on its way when an edit is saved.
    expect(view(retry, mac).sent?.instanceId).toBe(sent.instanceId);
    const separate = updateNewProviderId(retry, "other", () => "fresh");
    const late = environment("mac", { [sent.instanceId]: sent.instance });
    expect(view(separate, late).sent).toMatchObject({
      instanceId: "other",
      instance: { config: { homePath: "~/.claude-t3/fresh" } },
    });
  });

  it.each(["saved", "doubted"] as const)(
    "retires a %s Claude folder when leaving that provider",
    (outcome) => {
      const mac = environment("mac");
      const codex = { key: "codex", driverKind: ProviderDriverKind.make("codex"), label: "Codex" };
      const switchBack = (form: NewProviderForm) =>
        chooseNewProvider(chooseNewProvider(form, codex, uuid), claude, () => "next");
      const named = updateNewProvider(chooseNewProvider(newProviderForm([mac]), claude, uuid), {
        label: "Work",
      });
      const form = applyNewProviderInstance(named, view(named, mac).sent!.instance);
      const sent = view(form, mac).sent!;
      expect(view(switchBack(form), mac).sent).toEqual(sent);
      const choice = settleFormSave(
        startFormSave(form.choice, [mac]),
        sent,
        new Set(),
        outcome === "saved"
          ? { saved: [mac], failed: [] }
          : { saved: [], failed: [{ environment: mac, reason: () => "dropped" }] },
        sameSentProvider,
      );
      const again = updateNewProvider(switchBack({ ...form, choice }), { label: "Other" });
      expect(view(again, mac).sent?.instance.config).toEqual({ homePath: "~/.claude-t3/next" });
    },
  );

  it.each([
    { order: "together", folder: "~/.claude-t3/uuid" },
    { order: "together", typed: "~/.work", folder: "~/.work" },
    { order: "locked first", folder: "~/.claude-t3/uuid" },
    { order: "locked first", typed: "", folder: undefined },
    { order: "unlocked first", folder: "~/.claude-t3/uuid" },
  ])("applies each Claude folder policy ($order, $folder)", async ({ order, typed, folder }) => {
    const mac = environment("mac");
    const mini = environment("mini");
    const managed = {
      ...mini,
      config: {
        ...mini.config!,
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { providers: { lockedInstanceFields: { claudeAgent: ["config.homePath"] } } },
        },
      },
    };
    let form = chooseNewProvider(newProviderForm([mac]), claude, uuid);
    form = toggleNewProviderEnvironment(
      updateNewProvider(form, { label: "Work" }),
      mini.environmentId,
    );
    const writes: Record<string, ProviderInstanceConfig> = {};
    const save = async (...environments: ProvidersEnvironment[]) => {
      const {
        sent,
        targets: { chosen, reached },
      } = view(form, ...environments);
      const outcome = await addProviderTo(
        chosen,
        sent!,
        () => ({}),
        async (id, mutation) => {
          if (mutation.operation !== "create") throw new Error("Expected a new account");
          expect(writes[id]).toBeUndefined();
          writes[id] = mutation.instance;
          return id === "mini" && order === "together"
            ? AsyncResult.failure(Cause.fail(new Error("Lost reply")))
            : AsyncResult.success(null);
        },
        async () => AsyncResult.success(null),
      );
      form = {
        ...form,
        choice: settleFormSave(
          startFormSave(form.choice, chosen),
          sent!,
          reached,
          outcome,
          sameSentProvider,
        ),
      };
    };
    if (typed !== undefined) {
      const { instance } = view(form, mac, managed).description!;
      form = updateNewProviderText(form, instance, "config.homePath", typed);
    }
    if (order === "locked first") {
      const offline = environment("mac", {}, false);
      expect(view(form, offline, managed).description!.instance.config).toBeUndefined();
      await save(offline, managed);
    }
    if (order === "unlocked first") await save(mac, environment("mini", {}, false));
    await save(mac, managed);
    expect(writes.mac!.config).toEqual(folder === undefined ? undefined : { homePath: folder });
    expect(writes.mini!.config).toBeUndefined();
    if (order !== "together") return;
    // The managed machine applied the write but lost its reply. It may show the pinned folder.
    const held = environment("mini", {
      [form.choice.attempt!.draft.instanceId]: typed
        ? { ...writes.mini!, config: { homePath: "/managed" } }
        : writes.mini!,
    });
    const reported = {
      ...held,
      config: { ...held.config!, managedPolicy: managed.config.managedPolicy },
    };
    expect(view(form, mac, reported).targets).toMatchObject({ landed: true, complete: true });
  });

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

    // Where it already is, there is nothing to add, so the rest is not held up.
    const has = environment("mini", { other: sent!.instance });
    expect(view(form, mac, has).targets).toMatchObject({ chosen: [{ label: "mac" }], waiting: [] });
    const choice = settleFormSave(form.choice, sent!, new Set(), outcome, sameSentProvider);
    form = chooseAcpAgent({ ...form, choice }, {
      id: "amp",
      name: "Amp",
      icon: null,
    } as AcpRegistrySearchAgent);
    expect(view(form, mac, mini).sent).toMatchObject({ instance: { config: { agentId: "amp" } } });
  });

  it("keeps a secret as typed, and drops a reference once the environments change", () => {
    const mac = environment("mac");
    const openCode = {
      key: "opencode",
      driverKind: ProviderDriverKind.make("opencode"),
      label: "OpenCode",
    };
    const id = "config.serverPassword";
    let form = chooseNewProvider(newProviderForm([mac]), openCode, uuid);
    expect(hasNewProviderInput(form, [mac])).toBe(false);
    // Typing a name must not look like the environment asking for one, which mounts the field again.
    expect(view(updateNewProvider(form, { label: "O" }), mac).needsName).toBe(false);
    form = updateNewProviderSecret(form, id, { sourceId: null, text: "typed" });
    expect(hasNewProviderInput(form, [mac])).toBe(true);
    expect(newProviderSecret(view(form, mac), id)).toMatchObject({ draft: { text: "typed" } });
    expect(view(form, mac).sent).toMatchObject({
      instanceId: "opencode",
      instance: { displayName: "OpenCode", config: { serverPassword: "typed" } },
    });
    form = updateNewProviderSecret(form, id, {
      sourceId: SecretProviderId.make("vault"),
      text: "not a reference",
    });
    expect(view(form, mac)).toMatchObject({ sent: null, problems: [id] });
    form = toggleNewProviderEnvironment(form, mac.environmentId);
    expect(view(form, mac).problems).toEqual([]);

    const mini = environment("mini");
    form = toggleNewProviderEnvironment(form, mac.environmentId);
    const { sent } = view(form, mac);
    const reference = { _tag: "SecretReference", provider: "vault", reference: "op://a/b" };
    const draft = {
      ...sent!,
      instance: { ...sent!.instance, config: { serverPassword: reference } },
    };
    const choice = settleFormSave(
      form.choice,
      draft,
      new Set(),
      { saved: [mac], failed: [] },
      sameSentProvider,
    );
    form = toggleNewProviderEnvironment({ ...form, choice }, mini.environmentId);
    expect(view(form, mac, mini).targets).toMatchObject({ chosen: [], stuck: true });
  });

  it("keeps a command's variables as typed and sends them once they are right", () => {
    const mac = environment("mac");
    const [, manual] = newProviderOptions([mac]).agents;
    let form = chooseNewProvider(newProviderForm([mac]), manual!, uuid);
    form = updateNewProvider(form, { label: "Dash", config: { source: "local" } });
    expect(view(form, mac).problems).toEqual(["config.commandPath"]);
    form = updateNewProvider(form, { config: { source: "local", commandPath: "dsh" } });
    const { id, form: blank } = newProviderVariable();
    form = updateNewProviderVariable(form, id, blank);
    expect(view(form, mac)).toMatchObject({ problems: [], listedVariables: [] });
    const value = { sourceId: null, text: "typed" };
    form = updateNewProviderVariable(form, id, { ...blank, name: "NOT A NAME", value });
    expect(view(form, mac)).toMatchObject({ sent: null, problems: ["variables"] });
    form = updateNewProviderVariable(form, id, { ...blank, name: "API_KEY", value });
    expect(view(form, mac).sent?.instance).toMatchObject({
      displayName: "Dash",
      environment: [{ name: "API_KEY", value: "typed", sensitive: true }],
    });
  });

  it("shows why an added agent can't run, and offers a sign-in only where there is one", () => {
    const sent = { instanceId: ProviderInstanceId.make("acpRegistry_true"), instance: {} as never };
    const agent = {
      instanceId: sent.instanceId,
      driver: "acpRegistry",
      enabled: true,
      installed: true,
      status: "warning",
      auth: { status: "unknown" },
      message: "The ACP agent could not create a test session.",
      setup: { canInstall: false, canAuthenticate: false },
    } as unknown as ServerProvider;
    expect(newProviderSignIn({ providers: [agent] }, sent)).toEqual({
      account: null,
      status: { tone: "warning", title: "Needs attention", detail: agent.message },
    });
    expect(newProviderAwaitsSignIn([{ providers: [agent] }], sent)).toBe(false);
    const signsIn = { ...agent, setup: { canInstall: false, canAuthenticate: true } };
    expect(newProviderSignIn({ providers: [signsIn] }, sent)).toMatchObject({
      account: signsIn,
      status: { detail: agent.message },
    });
  });

  it("retries only what is missing with the same ID, and counts a write whose reply was lost", () => {
    const mac = environment("mac");
    const mini = environment("mini");
    let form = chooseNewProvider(newProviderForm([mac]), claude, uuid);
    form = toggleNewProviderEnvironment(form, mini.environmentId);
    // Its own name would not tell this account from the one that is already there.
    expect(view(form, mac, mini)).toMatchObject({ draft: { label: "" }, problems: ["name"] });
    expect(view(updateNewProvider(form, { label: "Claude" }), mac, mini).problems).toEqual([
      "name",
    ]);
    form = updateNewProvider(form, { label: "Side" });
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
    // The locked fields say what the others will get.
    expect(partly.draft.label).toBe("Side");
    const other = { [sent.instanceId]: { ...sent.instance, config: { homePath: "~/.other" } } };
    expect(view(form, environment("mac", saved), environment("mini", other)).targets.complete).toBe(
      false,
    );
    expect(view(form, environment("mac", saved), environment("mini", saved)).targets).toMatchObject(
      { chosen: [], complete: true, landed: true },
    );

    // A refused write sent nothing, so what is there belongs to another account.
    const refused = settleFormSave(
      { ...form.choice, doubted: new Set() },
      sent,
      new Set([mac.environmentId]),
      { saved: [], failed: [{ environment: mini, reason: () => "taken", refused: true }] },
      sameSentProvider,
    );
    expect(
      view({ ...form, choice: refused }, environment("mac", saved), environment("mini", saved))
        .targets.complete,
    ).toBe(false);
  });
});
