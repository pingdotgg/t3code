import {
  type AuthEnvironmentScope,
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  accessSettingTarget,
  type AccessSettingsEnvironment,
  tunnelOffQuestion,
  tunnelUse,
} from "./accessSettings.ts";
import { BearerConnectionProfile, type ConnectionRoute } from "./connection/catalog.ts";
import { BearerConnectionTarget, RelayConnectionTarget } from "./connection/model.ts";
import { scopedSwitch, type SwitchTarget } from "./scopedSwitch.ts";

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
});
