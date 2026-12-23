import {
  EnvironmentId,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  ProviderInstanceId,
  SecretProviderId,
} from "@t3tools/contracts";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import { settleFormSave, startFormSave } from "./environmentForm.ts";
import {
  addProviderTo,
  chooseNewProvider,
  hasNewProviderInput,
  newProviderSecret,
  updateNewProviderSecret,
  type NewProviderForm,
  newProviderForm,
  newProviderOptions,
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
  it("offers DeepSeek Harness and Grok", () => {
    const { featured, more } = newProviderOptions([environment("mac")]);
    expect([...featured, ...more].map(({ driverKind }) => driverKind)).toEqual(
      expect.arrayContaining(["dsh", "grok"]),
    );
  });

  it("sends nothing to an environment whose policy pins the account, or that has one by its ID", async () => {
    const instanceId = ProviderInstanceId.make("claudeAgent_work");
    const instance = { driver: claude.driverKind, enabled: true, displayName: "Work" };
    const pinned = environment("pinned");
    const managed = {
      ...pinned,
      config: {
        ...pinned.config!,
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: ["providerInstances.claudeAgent_work.config.homePath"],
        },
      },
    } as ProvidersEnvironment;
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
    );

    expect(sent).toEqual([]);
    expect(outcome.saved).toEqual([]);
    expect(outcome.failed.map(({ reason }) => reason(mFallback))).toEqual([
      expect.stringContaining("Example Corp"),
      expect.stringContaining("claudeAgent_work"),
    ]);
  });
});
