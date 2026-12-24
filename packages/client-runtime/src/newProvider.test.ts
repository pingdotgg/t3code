import {
  type AcpRegistrySearchAgent,
  EnvironmentId,
  type ManagedPolicySummary,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  SecretProviderId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { mFallback } from "gt-i18n";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { settleFormSave, startFormSave } from "./environmentForm.ts";
import {
  addProviderTo,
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
const inFolder = (form: NewProviderForm, environment: ProvidersEnvironment, folder: string) =>
  updateNewProviderText(
    form,
    view(form, environment).description!.instance,
    "config.homePath",
    folder,
  );
const withPolicy = (
  environment: ProvidersEnvironment,
  policy: Partial<ManagedPolicySummary>,
): ProvidersEnvironment => ({
  ...environment,
  config: {
    ...environment.config!,
    managedPolicy: {
      organization: "Example Corp",
      lockedSettings: [],
      ...policy,
    } as ManagedPolicySummary,
  },
});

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
      outcome.failed.map(({ environment: { label }, reason }) => [label, reason(mFallback)]),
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
    let form = inFolder(chooseNewProvider(newProviderForm([mac]), claude, uuid), mac, "~/.side");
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

  it("counts a lost write as saved where a policy adds settings of its own", () => {
    const mac = environment("mac");
    const form = updateNewProvider(
      inFolder(chooseNewProvider(newProviderForm([mac]), claude, uuid), mac, "~/.side"),
      { label: "Side" },
    );
    const sent = view(form, mac).sent!;
    const choice = settleFormSave(
      startFormSave(form.choice, [mac]),
      sent,
      new Set(),
      { saved: [], failed: [{ environment: mac, reason: () => "dropped" }] },
      sameSentProvider,
    );
    const reports = (instance: ProviderInstanceConfig) =>
      environment("mac", { [sent.instanceId]: instance });
    const filled = {
      ...sent.instance,
      config: { homePath: "~/.side", binaryPath: "/opt/corp/claude" },
      environment: [{ name: "CORP", value: "1", sensitive: false }],
    };
    const complete = (now: ProvidersEnvironment) => view({ ...form, choice }, now).targets.complete;

    expect(complete(withPolicy(reports(filled), {}))).toBe(true);
    expect(complete(reports(filled))).toBe(false);
    const elsewhere = { ...filled, config: { ...filled.config, homePath: "~/.other" } };
    expect(complete(withPolicy(reports(elsewhere), {}))).toBe(false);
  });

  it("asks for a further Claude account's own folder, unless a policy sets it", () => {
    const mac = environment("mac");
    const form = updateNewProvider(chooseNewProvider(newProviderForm([mac]), claude, uuid), {
      label: "Side",
    });
    expect(view(form, mac)).toMatchObject({ problems: ["config.homePath"], sent: null });
    expect(view(inFolder(form, mac, "~/.side"), mac).problems).toEqual([]);
    const pinned = withPolicy(mac, {
      limits: {
        providers: { lockedInstanceFields: { [claude.driverKind]: ["config.homePath"] } },
      },
    } as Partial<ManagedPolicySummary>);
    expect(view(form, pinned).problems).toEqual([]);
  });

  it("gives every ChatGPT account an ID of its own", () => {
    const mac = environment("mac");
    const { featured } = newProviderOptions([mac]);
    const chatGpt = featured.find(({ label }) => label === "ChatGPT")!;
    const first = chooseNewProvider(newProviderForm([mac]), chatGpt, () => "first");
    const sent = view(first, mac).sent!;
    expect(sent.instanceId).toBe("codex_first");

    const now = environment("mac", { [sent.instanceId]: sent.instance });
    const again = chooseNewProvider(
      chooseNewProvider(first, claude, uuid),
      chatGpt,
      () => "second",
    );
    expect(view(again, now)).toMatchObject({ problems: [], sent: { instanceId: "codex_second" } });
  });

  it("offers DeepSeek Harness and Grok", () => {
    const { featured, more } = newProviderOptions([environment("mac")]);
    expect([...featured, ...more].map(({ driverKind }) => driverKind)).toEqual(
      expect.arrayContaining(["dsh", "grok"]),
    );
  });

  it("sends nothing to an environment whose policy pins the account, or that has one by its ID", async () => {
    const instanceId = ProviderInstanceId.make("claudeAgent_work");
    const instance = { driver: claude.driverKind, enabled: true, displayName: "Work" };
    const managed = withPolicy(environment("pinned"), {
      lockedSettings: ["providerInstances.claudeAgent_work.config.homePath"],
    });
    const taken = environment("taken");
    const sent: string[] = [];

    const outcome = await addProviderTo(
      [managed, taken],
      { instanceId, instance },
      (id) => (id === taken.environmentId ? { [instanceId]: instance } : {}),
      (id) => {
        sent.push(id);
        return Promise.reject(new Error("must not be sent"));
      },
      () => Promise.reject(new Error("must not be prepared")),
    );

    expect(sent).toEqual([]);
    expect(outcome.saved).toEqual([]);
    expect(outcome.failed.map(({ reason }) => reason(mFallback))).toEqual([
      expect.stringContaining("Example Corp"),
      expect.stringContaining("claudeAgent_work"),
    ]);
  });
});
