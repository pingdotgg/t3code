import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "@effect/vitest";

import {
  accessSettingTarget,
  type AccessSettingsEnvironment,
  createAccessSettingsAtom,
  createAccessSettingWriter,
  tunnelOffQuestion,
  tunnelProblems,
  tunnelUse,
} from "./accessSettings.ts";
import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import type { EnvironmentPresentation } from "./connection/presentation.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import { setManagedRelaySession } from "./relay/index.ts";
import { scopedSwitch, type SwitchTarget } from "./scopedSwitch.ts";
import { createRuntimeCommand } from "./state/runtime.ts";

const PHONE: ReadonlyArray<AuthEnvironmentScope> = [AuthRelayReadScope, AuthRelayWriteScope];
const environment = (label: string, scopes = PHONE): AccessSettingsEnvironment["environment"] => ({
  environmentId: EnvironmentId.make(label),
  label,
  machine: "server",
  online: true,
  read: "ready",
  failure: null,
  retrying: false,
  canWrite: true,
  canCreateLink: true,
  lists: null,
  approvalRequired: true,
  scopes,
});

describe("scopedSwitch", () => {
  const target = (
    label: string,
    on: boolean,
    blocked: SwitchTarget<never>["blocked"] = { on: null, off: null },
  ) => ({ environment: environment(label), on, blocked });
  const names = (list: ReadonlyArray<{ readonly label: string }>) => list.map(({ label }) => label);

  it("is off while environments differ, and then turns on only the others", () => {
    const state = scopedSwitch(
      [target("mac", true), target("mini", true), target("hetzner-1", false)],
      mSource,
    );
    expect(state).toMatchObject({ value: false, note: "Mixed · off on hetzner-1" });
    expect(names(state.writes(true))).toEqual(["hetzner-1"]);
  });

  it("neither writes to nor counts an environment that can't be changed", () => {
    const hostOnly = { on: "Only there", off: null };
    const state = scopedSwitch(
      [target("mac", true), target("hetzner-1", false, hostOnly)],
      mSource,
    );
    expect(state).toMatchObject({
      value: true,
      mixed: false,
      disabled: false,
      note: "Can't change hetzner-1",
      details: "hetzner-1: Only there",
    });
    expect(names(state.writes(false))).toEqual(["mac"]);
    expect(scopedSwitch([target("hetzner-1", false, hostOnly)], mSource)).toMatchObject({
      disabled: true,
      note: "Only there",
      details: null,
    });
  });

  it("gives the reason, not Mixed, when none of the differing environments can be changed", () => {
    const locked = { on: "Locked", off: "Locked" };
    expect(
      scopedSwitch([target("mac", true, locked), target("mini", false, locked)], mSource),
    ).toMatchObject({
      mixed: false,
      disabled: true,
      note: "Locked",
      details: "mac: On\nmini: Off",
    });
  });
});

class CommandError extends Schema.TaggedError<CommandError>()("CommandError", {}) {}

describe("createAccessSettingWriter", () => {
  it.effect("keeps what another switch or device changed when it saves a T3 Connect setting", () =>
    Effect.gen(function* () {
      const mini = environment("mini");
      const server: EnvironmentCloudLinkStateResult = {
        linked: true,
        cloudUserId: "account",
        relayUrl: null,
        relayIssuer: null,
        managedTunnelActive: true,
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      };
      let current = server;
      let preferencesFail = false;
      const linkState = Atom.make(Effect.promise(async () => current)).pipe(
        Atom.swr({ staleTime: 5_000, revalidateOnMount: true }),
        Atom.keepAlive,
      );
      const settingsAtom = createAccessSettingsAtom({
        accessEnvironmentsAtom: Atom.make([mini]),
        presentationsAtom: Atom.make(
          new Map([[mini.environmentId, { serverConfig: null } as EnvironmentPresentation]]),
        ),
        preparedConnectionValueAtom: () => Atom.make(Option.none()),
        linkStateAtom: () => linkState,
        relayDiscoveryAtom: Atom.make({ environments: new Map() }),
        cloudConfigured: () => true,
      });
      const command = <W, A>(label: string, execute: (input: W) => A) =>
        createRuntimeCommand(Atom.runtime(Layer.empty), {
          label,
          execute: (input: W) =>
            Effect.try({ try: () => execute(input), catch: () => new CommandError({}) }),
        });
      const registry = AtomRegistry.make();
      let undoneElsewhere = false;
      const readLink = Effect.suspend(() =>
        AtomRegistry.getResult(registry, linkState, { suspendOnWaiting: true }),
      );
      const undoElsewhere = Effect.gen(function* () {
        yield* readLink;
        current = { ...current, holdWebhooksWhileOffline: false };
        registry.refresh(linkState);
        yield* readLink;
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      setManagedRelaySession(registry, {
        accountId: "account",
        readClerkToken: async () => "token",
      });
      const { save } = createAccessSettingWriter({
        registry,
        settingsAtom,
        linkStateAtom: () => linkState,
        commands: {
          link: command("link", () => undefined),
          unlink: command("unlink", () => current),
          updatePreferences: command("preferences", ({ target: _, ...changed }) => {
            if (preferencesFail) throw new Error("Refused");
            current = { ...current, ...changed };
            return current;
          }),
        },
        updateSettings: command("settings", () => {}),
        refreshRelayEnvironments: createRuntimeCommand(Atom.runtime(Layer.empty), {
          label: "refresh",
          execute: () => (undoneElsewhere ? undoElsewhere : Effect.void),
        }),
        onTunnelsChanged: () => {},
      });
      yield* AtomRegistry.getResult(registry, linkState);

      setManagedRelaySession(registry, {
        accountId: "other",
        readClerkToken: async () => "other-token",
      });
      expect(tunnelProblems(registry.get(settingsAtom), mSource)).toMatchObject([
        { label: "mini", message: expect.stringContaining("t3 connect unlink") },
      ]);
      yield* Effect.promise(() => save("activity", [mini], true, mSource));
      expect(current.publishAgentActivity).toBe(false);
      setManagedRelaySession(registry, {
        accountId: "account",
        readClerkToken: async () => "token",
      });
      expect(tunnelProblems(registry.get(settingsAtom), mSource)).toEqual([]);

      // Another device turns activity on, and this one still has the old answer.
      current = { ...current, publishAgentActivity: true };
      expect(registry.get(settingsAtom)[0]?.link?.publishAgentActivity).toBe(false);
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      expect(current).toMatchObject({ publishAgentActivity: true, holdWebhooksWhileOffline: true });

      yield* Effect.promise(() =>
        Promise.all([
          save("activity", [mini], false, mSource),
          save("webhooks", [mini], false, mSource),
        ]),
      );
      expect(current).toMatchObject({
        publishAgentActivity: false,
        holdWebhooksWhileOffline: false,
      });

      // The new value shows from the tap on, and nothing changes again until it is reported.
      const seen: Array<boolean | undefined> = [];
      const release = registry.subscribe(settingsAtom, ([entry]) =>
        seen.push(entry && accessSettingTarget("webhooks", entry)?.on),
      );
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      yield* AtomRegistry.getResult(registry, linkState, { suspendOnWaiting: true });
      expect(new Set(seen)).toEqual(new Set([true]));
      preferencesFail = true;
      yield* Effect.promise(() => save("webhooks", [mini], false, mSource));
      expect(seen.at(-1)).toBe(true);
      expect(seen).toContain(false);
      release();

      // Another device undoes a save before it has settled here: the newer value shows.
      preferencesFail = false;
      current = { ...current, holdWebhooksWhileOffline: false };
      registry.refresh(linkState);
      yield* readLink;
      undoneElsewhere = true;
      yield* Effect.promise(() => save("webhooks", [mini], true, mSource));
      const [entry] = registry.get(settingsAtom);
      expect(entry && accessSettingTarget("webhooks", entry)?.on).toBe(false);
    }),
  );
});

describe("the managed tunnel", () => {
  const id = EnvironmentId.make("mini");
  const relay: ConnectionRoute = {
    target: new RelayConnectionTarget({ environmentId: id, label: "mini" }),
    profile: Option.none(),
  };
  const address = (connectionId: string, learned: boolean): ConnectionRoute => ({
    target: new BearerConnectionTarget({ environmentId: id, label: "mini", connectionId }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId: id,
        label: "mini",
        httpBaseUrl: "http://192.168.1.20:3773",
        wsBaseUrl: "ws://192.168.1.20:3773",
        ...(learned ? { learned: true, authorization: "t3-connect" as const } : {}),
      }),
    ),
  });
  const use = (active: ConnectionRoute, ...others: ReadonlyArray<ConnectionRoute>) =>
    tunnelUse({ ...active, enabled: true, alternateRoutes: others }, active);
  const settings = (
    connection: AccessSettingsEnvironment["connection"],
    publishAgentActivity: boolean,
    scopes = PHONE,
  ): AccessSettingsEnvironment => ({
    environment: environment("mini", scopes),
    config: null,
    link: {
      linked: true,
      cloudUserId: "account",
      relayUrl: null,
      relayIssuer: null,
      managedTunnelActive: true,
      publishAgentActivity,
    },
    linkPending: false,
    accountMismatch: false,
    linkFailure: null,
    relayProviderKind: "cloudflare_tunnel",
    connection,
  });

  it("asks before a device cuts itself off, or can't undo it", () => {
    const paired = address("paired", false);
    const learned = address("learned", true);
    expect(use(paired, relay).needsTunnel).toBe(false);
    expect(use(learned, relay, paired).needsTunnel).toBe(false);
    expect(use(learned, relay).needsTunnel).toBe(true);
    expect(use(relay, paired)).toEqual({ throughTunnel: true, needsTunnel: true });

    const admin = [...PHONE, AuthRelayConfigureScope];
    expect(tunnelOffQuestion([settings(use(paired, relay), false, admin)], mSource)).toBeNull();
    expect(tunnelOffQuestion([settings(use(relay), false)], mSource)?.message).toBe(
      "This device loses its connection to mini. You can't turn it back on from here for mini.",
    );
  });

  it("isn't replaced by a new link through itself", () => {
    const admin = [...PHONE, AuthRelayConfigureScope];
    const off = (publish: boolean) =>
      accessSettingTarget("tunnel", settings(use(relay), publish, admin))?.blocked.off;
    expect(off(true)).toBe("Turn off Agent activity first");
    expect(off(false)).toBeNull();
  });

  it("lets the host turn off activity before unlinking a different account", () => {
    const entry = {
      ...settings(use(address("paired", false)), true, [...PHONE, AuthRelayConfigureScope]),
      accountMismatch: true,
    };
    expect(accessSettingTarget("tunnel", entry)?.blocked.off).toBe("Turn off Agent activity first");
    expect(accessSettingTarget("activity", entry)?.blocked.off).toBeNull();
    expect(
      accessSettingTarget("tunnel", {
        ...entry,
        link: entry.link && { ...entry.link, publishAgentActivity: false },
      })?.blocked.off,
    ).toBeNull();
  });
});
