import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerSetTelemetryTierInput, ServerTelemetryStatus } from "@t3tools/contracts/server";
import type { TelemetryTier } from "@t3tools/contracts/settings";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createTelemetryFleet,
  fullTelemetryTargets,
  initialRaiseSelection,
  planTelemetryChange,
  planTelemetrySync,
  type TelemetryChoice,
  telemetryChangeStep,
  type TelemetryHost,
  type TelemetryHostState,
} from "./telemetryFleet.logic.ts";

const MARCH = "2026-03-01T00:00:00.000Z";
const APRIL = "2026-04-01T00:00:00.000Z";
const MAY = "2026-05-01T00:00:00.000Z";

const host = (
  name: string,
  tier: TelemetryTier,
  options: {
    readonly state?: TelemetryHostState;
    readonly updatedAt?: string;
    readonly status?: Partial<ServerTelemetryStatus>;
  } = {},
): TelemetryHost => ({
  environmentId: EnvironmentId.make(name),
  label: name,
  state: options.state ?? "editable",
  choice: { tier, updatedAt: options.updatedAt },
  status: { effectiveTier: tier, configuredTier: tier, ...options.status },
});
const offline: TelemetryHost = {
  environmentId: EnvironmentId.make("laptop"),
  label: "laptop",
  state: "offline",
};
const legacy: TelemetryHost = { ...offline, label: "old", state: "unsupported" };
const locked = host("ci", "off", {
  state: "locked",
  status: { lockedBy: "environment", lockDetail: "DO_NOT_TRACK" },
});
const names = (hosts: ReadonlyArray<{ readonly host: TelemetryHost }>) =>
  hosts.map(({ host: { label } }) => label);

describe("planTelemetryChange", () => {
  it("lowers every editable host and leaves the rest with a reason", () => {
    const plan = planTelemetryChange("off", [
      host("studio", "full"),
      locked,
      host("shared", "minimal", { state: "read_only" }),
      host("quiet", "off"),
      offline,
      legacy,
    ]);
    expect(names(plan.writes)).toEqual(["studio"]);
    expect(plan.unchanged.map(({ host: { label }, reason }) => [label, reason])).toEqual([
      ["ci", "locked"],
      ["shared", "read_only"],
      ["quiet", "same"],
      ["laptop", "offline"],
      ["old", "unsupported"],
    ]);
  });

  it("raises only the hosts the user selected", () => {
    const hosts = [
      host("studio", "minimal"),
      host("mini", "off"),
      host("paused", "minimal", { status: { paused: true } }),
      host("already", "full"),
    ];
    // A paused host is never selected for the user.
    expect(fullTelemetryTargets(hosts).map(({ label }) => label)).toEqual(["studio", "mini"]);
    expect([...initialRaiseSelection("minimal", "off", hosts)]).toEqual(["mini"]);
    // Lowering this device selects no host to send more.
    expect([...initialRaiseSelection("minimal", "full", hosts)]).toEqual([]);
    const plan = planTelemetryChange("full", hosts, new Set([EnvironmentId.make("studio")]));
    expect(plan.writes.map(({ host: { label }, raise }) => [label, raise])).toEqual([
      ["studio", true],
    ]);
    expect(plan.unchanged.map(({ reason }) => reason)).toEqual([
      "not_selected",
      "not_selected",
      "same",
    ]);
  });
});

describe("telemetryChangeStep", () => {
  it("lets a device that is already Off turn off a host that still sends", () => {
    expect(telemetryChangeStep("off", "off", [host("studio", "minimal"), locked])).toBe(
      "confirm_off",
    );
    expect(telemetryChangeStep("off", "off", [host("quiet", "off"), locked, offline])).toBe("none");
  });

  it("applies Full at once unless a target is Off, and again while a target still differs", () => {
    expect(telemetryChangeStep("full", "minimal", [])).toBe("apply");
    // A host that came back, or that refused before, can be added to Full.
    expect(telemetryChangeStep("full", "full", [host("studio", "minimal")])).toBe("apply");
    const paused = host("paused", "minimal", { status: { paused: true } });
    expect(telemetryChangeStep("full", "full", [paused, locked, offline])).toBe("none");
    // A computer the user turned off is asked about first.
    expect(telemetryChangeStep("full", "minimal", [host("quiet", "off")])).toBe("review");
  });

  it("reviews a raise to Minimal, also of a host when this device goes down", () => {
    // Lowering this device would raise a host that is Off, so it is reviewed, not applied.
    expect(telemetryChangeStep("minimal", "full", [host("mini", "off")])).toBe("review");
    expect(telemetryChangeStep("minimal", "full", [host("studio", "full"), locked])).toBe("apply");
    expect(telemetryChangeStep("minimal", "minimal", [host("studio", "full")])).toBe("apply");
    expect(telemetryChangeStep("minimal", "minimal", [host("studio", "minimal")])).toBe("none");
    expect(telemetryChangeStep("minimal", "off", [])).toBe("review");
  });
});

describe("planTelemetrySync", () => {
  it("spreads a newer stricter choice to this device and to editable hosts", () => {
    const plan = planTelemetrySync({ tier: "full", updatedAt: MARCH }, [
      host("studio", "off", { updatedAt: MAY }),
      host("mini", "minimal", { updatedAt: MARCH }),
      host("shared", "full", { state: "read_only" }),
      host("ci", "full", { state: "locked" }),
    ]);
    expect(plan.local).toEqual({ tier: "off", updatedAt: MAY });
    expect(plan.writes.map(({ host: { label }, choice }) => [label, choice.tier])).toEqual([
      ["mini", "off"],
    ]);
    // Of two Off choices the newer one is taken, so it still outranks a choice made between.
    const newest = planTelemetrySync({ tier: "full", updatedAt: MARCH }, [
      host("older", "off", { updatedAt: APRIL }),
      host("newer", "off", { updatedAt: MAY }),
    ]);
    expect(newest.local).toEqual({ tier: "off", updatedAt: MAY });
  });

  it("never raises, and keeps a host's newer choice", () => {
    const plan = planTelemetrySync({ tier: "off", updatedAt: MARCH }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "full", { updatedAt: MARCH }),
      host("fresh", "minimal"),
    ]);
    expect(plan.local).toBeUndefined();
    // A tie and a host that never chose both go to the more private tier.
    expect(names(plan.writes)).toEqual(["mini", "fresh"]);
  });

  it("does not spread a default that nobody chose", () => {
    const plan = planTelemetrySync({ tier: "minimal" }, [
      host("studio", "full", { updatedAt: MAY }),
      host("mini", "off"),
    ]);
    expect(plan).toEqual({ local: undefined, writes: [] });
  });

  it("does not undo a raise when the settings arrive before the status", () => {
    // Host A was Off in March. Another device raised it to Full in May. This client has the new
    // saved choice but still the old status.
    const raised: TelemetryHost = {
      ...host("a", "full", { updatedAt: MAY }),
      status: { effectiveTier: "off", configuredTier: "off" },
    };
    const plan = planTelemetrySync({ tier: "minimal", updatedAt: APRIL }, [
      raised,
      host("b", "minimal", { updatedAt: APRIL }),
    ]);
    expect(plan).toEqual({ local: undefined, writes: [] });
  });
});

/** A fleet over in-memory hosts that records every write and answers with `saved`. */
function fleetOf(initial: { readonly local: TelemetryChoice; readonly hosts: TelemetryHost[] }) {
  const registry = AtomRegistry.make();
  const hostsAtom = Atom.make<ReadonlyArray<TelemetryHost>>(initial.hosts).pipe(Atom.keepAlive);
  let local = initial.local;
  const listeners = new Set<() => void>();
  const writes: Array<readonly [string, ServerSetTelemetryTierInput]> = [];
  const state = {
    saved: (
      input: ServerSetTelemetryTierInput,
    ): TelemetryTier | undefined | Promise<TelemetryTier | undefined> => input.tier,
    localSaves: true,
    /** Refuses the next save that is asked for, once. */
    failNextSave: false,
    effects: [] as Array<TelemetryTier | null>,
  };
  const fleet = createTelemetryFleet({
    registry,
    hostsAtom,
    writeHost: async (environmentId, input) => {
      writes.push([environmentId, input]);
      return state.saved(input);
    },
    readLocal: () => local,
    subscribeLocal: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    saveLocal: async (choice) => {
      const refused = state.failNextSave;
      state.failNextSave = false;
      // A real save takes time: the saved value is still the old one while it runs.
      await Promise.resolve();
      if (!state.localSaves || refused) return false;
      local = choice;
      listeners.forEach((listener) => listener());
      return true;
    },
    applyLocalEffects: (tier) => void state.effects.push(tier),
  });
  const setHosts = (hosts: ReadonlyArray<TelemetryHost>) => registry.set(hostsAtom, hosts);
  const settle = async () => {
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return { fleet, writes, state, setHosts, settle, local: () => local };
}

describe("createTelemetryFleet", () => {
  const OFF = { tier: "off", updatedAt: MAY } as const;

  it("tries a refused reduction once per connection, and again when the host returns", async () => {
    const studio = host("studio", "full", { updatedAt: MARCH });
    const { fleet, writes, state, setHosts, settle } = fleetOf({ local: OFF, hosts: [studio] });
    state.saved = () => undefined;
    const stop = fleet.start();
    await settle();
    // More pushes from the host while it is connected do not repeat the write.
    setHosts([{ ...studio, label: "Studio" }]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toEqual(["studio", { ...OFF, source: "fleet_sync" }]);

    setHosts([{ ...offline, environmentId: studio.environmentId }, locked]);
    setHosts([studio, locked]);
    await settle();
    expect(writes).toHaveLength(2);
    stop();
  });

  it("reports a host that answers with another tier as not changed", async () => {
    const studio = host("studio", "off");
    const { fleet, state, writes } = fleetOf({ local: { tier: "minimal" }, hosts: [studio] });
    // The host refuses the raise and answers with the tier it kept.
    state.saved = () => "off";
    const result = await fleet.apply("full", {
      selectedRaises: new Set([studio.environmentId]),
    });
    expect(writes[0]?.[1]).toMatchObject({ tier: "full", raise: true });
    expect(names(result.failed.map((failed) => ({ host: failed })))).toEqual(["studio"]);
  });

  it("raises only the targets shown before Full was chosen", async () => {
    const paused = host("paused", "minimal", { status: { paused: true } });
    // "late" became editable after the render, so it was not shown as a target.
    const hosts = [host("studio", "minimal"), host("late", "off"), paused, locked, offline];
    const { fleet, writes } = fleetOf({ local: { tier: "minimal" }, hosts });
    const shown = new Set([EnvironmentId.make("studio"), EnvironmentId.make("paused")]);
    const result = await fleet.apply("full", { selectedRaises: shown });
    expect(writes.map(([id, input]) => [id, input.tier, input.raise])).toEqual([
      ["studio", "full", true],
    ]);
    expect(result.plan.unchanged.map(({ host: { label } }) => label)).toEqual([
      "late",
      "paused",
      "ci",
      "laptop",
    ]);
    // No shown targets means no host is raised.
    writes.length = 0;
    await fleet.apply("full");
    expect(writes).toEqual([]);
  });

  it("writes only the Off choice and its time to each editable host, even from a device already Off", async () => {
    const paused = host("paused", "full", { status: { paused: true } });
    const hosts = [host("studio", "minimal"), host("mini", "full"), paused, locked, offline];
    const { fleet, writes, local } = fleetOf({ local: { tier: "off" }, hosts });
    const result = await fleet.apply("off");
    const choice = { tier: "off", updatedAt: local().updatedAt };
    expect(writes.filter(([, input]) => input.source !== "fleet_sync")).toEqual([
      ["studio", choice],
      ["mini", choice],
      ["paused", choice],
    ]);
    expect(result.failed).toEqual([]);
  });

  it("does not plan from a saved level that a pending save is replacing", async () => {
    const quiet = host("quiet", "off", { updatedAt: APRIL });
    const other = host("other", "minimal", { updatedAt: MAY });
    const { fleet, setHosts, settle, local } = fleetOf({
      local: { tier: "full", updatedAt: MARCH },
      hosts: [quiet, other],
    });
    const stop = fleet.start();
    // The Off host leaves while this device still saves the Off it took from it. The newer
    // Minimal of the other host must not be saved over that Off.
    setHosts([{ ...offline, environmentId: quiet.environmentId }, other]);
    await settle();
    expect(local()).toEqual({ tier: "off", updatedAt: APRIL });
    expect(fleet.localTier()).toBe("off");
    stop();

    // The other order: an Off that comes while a Minimal is being saved is saved after it, also
    // when its host has left by then.
    const late = fleetOf({
      local: { tier: "full", updatedAt: MARCH },
      hosts: [host("other", "minimal", { updatedAt: APRIL })],
    });
    const stopLate = late.fleet.start();
    const newer = host("quiet", "off", { updatedAt: MAY });
    late.setHosts([host("other", "minimal", { updatedAt: APRIL }), newer]);
    late.setHosts([{ ...offline, environmentId: newer.environmentId }]);
    await late.settle();
    expect(late.local()).toEqual({ tier: "off", updatedAt: MAY });
    stopLate();

    // An explicit choice made while that Off still waits is the newest one, and it stays.
    const chosen = fleetOf({
      local: { tier: "full", updatedAt: MARCH },
      hosts: [host("other", "minimal", { updatedAt: APRIL })],
    });
    const stopChosen = chosen.fleet.start();
    chosen.setHosts([host("other", "minimal", { updatedAt: APRIL }), newer]);
    chosen.setHosts([]);
    await chosen.fleet.apply("full");
    await chosen.settle();
    expect(chosen.local()?.tier).toBe("full");
    stopChosen();

    // When that explicit choice cannot be saved, the waiting Off is saved after all.
    const refused = fleetOf({
      local: { tier: "full", updatedAt: MARCH },
      hosts: [host("other", "minimal", { updatedAt: APRIL })],
    });
    const stopRefused = refused.fleet.start();
    refused.setHosts([host("other", "minimal", { updatedAt: APRIL }), newer]);
    refused.setHosts([]);
    refused.state.failNextSave = true;
    await refused.fleet.apply("full");
    await refused.settle();
    expect(refused.local()).toEqual({ tier: "off", updatedAt: MAY });
    stopRefused();
  });

  it("keeps a newer Off in force when an older choice saves and the Off does not", async () => {
    const { fleet, state } = fleetOf({ local: { tier: "minimal" }, hosts: [] });
    const full = fleet.apply("full");
    state.failNextSave = true;
    const off = await fleet.apply("off");
    await full;
    expect([off.localSaved, fleet.localTier(), state.effects.at(-1)]).toEqual([
      false,
      "off",
      "off",
    ]);

    // A host that goes to Off while this device saves was not Off when Full was chosen.
    const studio = EnvironmentId.make("studio");
    const late = fleetOf({ local: { tier: "minimal" }, hosts: [host("studio", "minimal")] });
    const raise = late.fleet.apply("full", { selectedRaises: new Set([studio]) });
    late.setHosts([host("studio", "off")]);
    expect(names((await raise).failed.map((failed) => ({ host: failed })))).toEqual(["studio"]);
    expect(late.writes).toEqual([]);
  });

  it("does not let an older or replaced choice win", async () => {
    // An Off older than the Minimal being saved lost to it already.
    const other = host("other", "minimal", { updatedAt: MAY });
    const raced = fleetOf({ local: { tier: "full", updatedAt: MARCH }, hosts: [other] });
    const stop = raced.fleet.start();
    raced.setHosts([other, host("quiet", "off", { updatedAt: APRIL })]);
    await raced.settle();
    expect(raced.local()).toEqual({ tier: "minimal", updatedAt: MAY });
    expect(raced.fleet.localTier()).toBe("minimal");
    stop();

    // A Full that an Off replaced during its save raises no host afterwards.
    const studio = EnvironmentId.make("studio");
    const replaced = fleetOf({ local: { tier: "minimal" }, hosts: [host("studio", "minimal")] });
    const full = replaced.fleet.apply("full", { selectedRaises: new Set([studio]) });
    await replaced.fleet.apply("off");
    await full;
    expect(replaced.writes.length).toBeGreaterThan(0);
    expect(replaced.writes.every(([, input]) => input.tier === "off" && !input.raise)).toBe(true);

    // The other order: an Off that a Full replaced does not lower the host after the Full.
    const reversed = fleetOf({ local: { tier: "minimal" }, hosts: [host("studio", "minimal")] });
    const off = reversed.fleet.apply("off");
    await reversed.fleet.apply("full", { selectedRaises: new Set([studio]) });
    await off;
    expect(reversed.writes.map(([, input]) => input.tier)).toEqual(["full"]);
  });

  it("holds back a host it is writing until the host reports or the write fails", async () => {
    const a = host("a", "minimal");
    const b = host("b", "minimal");
    const paused = host("paused", "full", { status: { paused: true } });
    const ids = (fleet: { view: () => { settling: ReadonlyMap<string, unknown> } }) =>
      [...fleet.view().settling.keys()].toSorted();
    const { fleet, state, setHosts } = fleetOf({
      local: { tier: "minimal" },
      hosts: [a, b, paused],
    });
    const stop = fleet.start();
    let told = 0;
    const unsubscribe = fleet.subscribeLocalTier(() => (told += 1));
    const full = fleet.apply("full", {
      selectedRaises: new Set([a.environmentId, b.environmentId]),
    });
    // Held back from the click on, so the row never lists them at the old level.
    expect(ids(fleet)).toEqual(["a", "b"]);
    expect(told).toBeGreaterThan(0);
    await full;
    // The answer alone does not release a host: its status push can come later.
    expect(ids(fleet)).toEqual(["a", "b"]);
    setHosts([host("a", "full"), b, paused]);
    expect(ids(fleet)).toEqual(["b"]);

    // Back to Minimal while B has not reported Full. A's reduction fails.
    state.saved = (input) => (input.tier === "minimal" ? undefined : input.tier);
    const minimal = await fleet.apply("minimal");
    expect(names(minimal.failed.map((failed) => ({ host: failed })))).toContain("a");
    // A is listed again at once, whatever the older Full choice still waits for.
    expect(fleet.view().settling.has(a.environmentId)).toBe(false);
    expect(fleet.view().settling.get(b.environmentId)?.tier).toBe("full");

    // A host that was listed before the choice, here a paused one, is never held back.
    state.saved = (input) => input.tier;
    await fleet.apply("off");
    expect(fleet.view().settling.has(paused.environmentId)).toBe(false);
    // A host that disconnects is released.
    setHosts([{ ...offline, environmentId: b.environmentId }]);
    expect(ids(fleet)).toEqual([]);
    unsubscribe();
    stop();
  });

  it("offers a reduction again only after its save failed, and keeps it a pending change meanwhile", async () => {
    const { fleet, state } = fleetOf({ local: { tier: "full" }, hosts: [] });
    const seen: boolean[] = [];
    const unsubscribe = fleet.subscribeLocalTier(() => seen.push(fleet.view().retry));
    state.localSaves = false;
    const failing = fleet.apply("minimal");
    // The row offers no retry while the save runs. A dialog still counts this device as a target.
    expect(fleet.view()).toMatchObject({ tier: "minimal", retry: false });
    expect(fleet.hasUnsavedReduction()).toBe(true);
    await failing;
    // The level shown did not change when the save failed, so the view is told.
    expect(seen.at(-1)).toBe(true);
    state.localSaves = true;
    await fleet.apply("minimal");
    expect(seen.at(-1)).toBe(false);
    expect(fleet.view()).toBe(fleet.view());
    unsubscribe();
  });

  it("says an explicit choice is running until its host writes answer", async () => {
    // This device is at Full and the host still differs, so Apply everywhere is on screen.
    const studio = host("studio", "minimal");
    const { fleet, state, writes } = fleetOf({ local: { tier: "full" }, hosts: [studio] });
    let answer = (_tier: TelemetryTier) => {};
    state.saved = () => new Promise((resolve) => (answer = resolve));
    const running = fleet.apply("full", { selectedRaises: new Set([studio.environmentId]) });
    expect(fleet.view().applying).toBe(true);
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    // The host has not answered: the button stays disabled, so no second write goes out.
    expect([writes.length, fleet.view().applying]).toEqual([1, true]);
    answer("full");
    await running;
    expect(fleet.view().applying).toBe(false);
  });

  it("keeps a failed local reduction in force and reports it", async () => {
    const { fleet, state } = fleetOf({ local: { tier: "full" }, hosts: [] });
    state.localSaves = false;
    const result = await fleet.apply("off");
    expect(result.localSaved).toBe(false);
    expect(fleet.localTier()).toBe("off");
    expect(state.effects.at(-1)).toBe("off");
    // The device shows Off, and Off can be chosen again to retry the save.
    expect(fleet.changeStep("off")).toBe("confirm_off");
    state.localSaves = true;
    expect((await fleet.apply("off")).localSaved).toBe(true);
    expect(fleet.changeStep("off")).toBe("none");
    // A raise that cannot be saved changes nothing, on the device or on a host.
    const raised = fleetOf({ local: { tier: "off" }, hosts: [host("studio", "off")] });
    raised.state.localSaves = false;
    const raise = await raised.fleet.apply("full", {
      selectedRaises: new Set([EnvironmentId.make("studio")]),
    });
    expect([raise.localSaved, raised.writes, raised.fleet.localTier()]).toEqual([false, [], "off"]);
    expect(names(raise.failed.map((failed) => ({ host: failed })))).toEqual(["studio"]);

    // Lowering this device with an Off host checked: the save fails, so the host is not raised,
    // and a host above the new level is still lowered.
    const mixed = fleetOf({
      local: { tier: "full" },
      hosts: [host("quiet", "off"), host("studio", "full")],
    });
    mixed.state.localSaves = false;
    const lowered = await mixed.fleet.apply("minimal", {
      selectedRaises: new Set([EnvironmentId.make("quiet")]),
    });
    expect(mixed.writes.map(([id, input]) => [id, input.tier])).toEqual([["studio", "minimal"]]);
    expect(names(lowered.failed.map((failed) => ({ host: failed })))).toEqual(["quiet"]);
  });
});
