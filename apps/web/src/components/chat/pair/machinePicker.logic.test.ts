import { EnvironmentId, type BootServiceStatus } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { BootServiceView } from "../../settings/bootService/bootServiceState.logic";
import {
  defaultPickerMachine,
  isOtherAccountMove,
  machinePickerRows,
  type PickerMachineInput,
} from "./machinePicker.logic";

const ready = (status: BootServiceStatus): BootServiceView => ({ kind: "ready", status });
const on = ready({ _tag: "on", startsAt: "boot", version: "1.0.0" });
const off = ready({ _tag: "off", startsAt: "boot", turnOnRestartsServer: false });

const input = (overrides: Partial<PickerMachineInput> & { id: string }): PickerMachineInput => {
  const { id, ...rest } = overrides;
  return {
    environmentId: EnvironmentId.make(id),
    label: id,
    kind: "server",
    os: "linux",
    isCurrent: false,
    connected: true,
    account: null,
    sshHost: null,
    boot: off,
    referee: null,
    pairs: "ready",
    canRunPairs: true,
    moveReason: null,
    projectSelectionRequired: false,
    ...rest,
  };
};

const macbookPro = input({
  id: "macbook-pro",
  kind: "laptop",
  os: "darwin",
  isCurrent: true,
  boot: ready({ _tag: "off", startsAt: "login", turnOnRestartsServer: false }),
});
const devboxPersonal = input({
  id: "devbox-personal",
  account: "sam",
  sshHost: "devbox",
  boot: on,
});
const devboxWork = input({ id: "devbox-work", account: "work", sshHost: "devbox", boot: on });
const macbookAir = input({
  id: "macbook-air",
  kind: "laptop",
  os: "darwin",
  connected: false,
  boot: { kind: "unknown", reason: "disconnected" },
});
const scene = [macbookPro, devboxPersonal, devboxWork, macbookAir];

const id = (value: string) => EnvironmentId.make(value);
const rowFor = (
  inputs: ReadonlyArray<PickerMachineInput>,
  name: string,
  packFailure: string | null = null,
) => machinePickerRows(inputs, packFailure).find((row) => row.input.environmentId === id(name))!;

describe("machinePickerRows", () => {
  it("keeps the input order and returns nothing for an empty list", () => {
    expect(machinePickerRows(scene, null).map((row) => row.input.environmentId)).toEqual([
      id("macbook-pro"),
      id("devbox-personal"),
      id("devbox-work"),
      id("macbook-air"),
    ]);
    expect(machinePickerRows([], null)).toEqual([]);
  });

  it("disables a machine that is not connected", () => {
    expect(rowFor(scene, "macbook-air").disabled).toEqual({ kind: "not-connected" });
    expect(rowFor(scene, "devbox-personal").disabled).toBeNull();
  });

  it("disables the current machine too when it is not connected", () => {
    const row = rowFor([{ ...macbookPro, connected: false }], "macbook-pro");
    expect(row.disabled).toEqual({ kind: "not-connected" });
  });

  it("maps each pairs state to its own disabled kind", () => {
    const pairsOf = (pairs: PickerMachineInput["pairs"]) =>
      rowFor([input({ id: "m", pairs })], "m").disabled;
    expect(pairsOf("unsupported")).toEqual({ kind: "server-too-old" });
    expect(pairsOf("dp-missing")).toEqual({ kind: "dispatch-missing" });
    expect(pairsOf("dp-incompatible")).toEqual({ kind: "dispatch-incompatible" });
    expect(pairsOf("ready")).toBeNull();
    expect(pairsOf("loading")).toBeNull();
    expect(pairsOf("operator-unbound")).toEqual({ kind: "operator-unbound" });
    expect(pairsOf("unreadable")).toEqual({ kind: "unreadable" });
  });

  it("keeps the chat's own machine enabled when dp there is unbound or unreadable, so Start pair can say why", () => {
    for (const pairs of ["operator-unbound", "unreadable"] as const) {
      expect(rowFor([input({ id: "c", isCurrent: true, pairs })], "c").disabled).toBeNull();
    }
  });

  it("disables a target this connection may not run pairs on, before the chat could move", () => {
    const denied = input({ id: "t", canRunPairs: false });
    expect(rowFor([denied], "t").disabled).toEqual({ kind: "no-permission" });
    expect(rowFor([{ ...denied, isCurrent: true }], "t").disabled).toBeNull();
  });

  it("puts the target's own reasons before a pack failure and the move reasons", () => {
    const target = input({ id: "t", canRunPairs: false, moveReason: "no grant" });
    expect(rowFor([target], "t", "pack broke").disabled).toEqual({ kind: "no-permission" });
    expect(rowFor([{ ...target, pairs: "operator-unbound" }], "t", "pack broke").disabled).toEqual({
      kind: "operator-unbound",
    });
  });

  it("puts not-connected before the pairs reasons and the pairs reasons before the move reasons", () => {
    const both = input({ id: "m", connected: false, pairs: "dp-missing" });
    expect(rowFor([both], "m").disabled).toEqual({ kind: "not-connected" });
    const pairsAndMove = input({
      id: "m",
      pairs: "unsupported",
      moveReason: "no checkout",
      projectSelectionRequired: true,
    });
    expect(rowFor([pairsAndMove], "m", "dp said no").disabled).toEqual({
      kind: "server-too-old",
    });
  });

  it("disables every machine except the chat's own after a pack failure, carrying dp's message", () => {
    const rows = machinePickerRows(scene.slice(0, 3), "a part is past specced");
    expect(rows[0]!.disabled).toBeNull();
    expect(rows[1]!.disabled).toEqual({ kind: "pack-failed", message: "a part is past specced" });
    expect(rows[2]!.disabled).toEqual({ kind: "pack-failed", message: "a part is past specced" });
  });

  it("orders pack-failed before pick-project-there before move-unavailable", () => {
    const target = input({ id: "t", moveReason: "no grant", projectSelectionRequired: true });
    expect(rowFor([target], "t", "pack broke").disabled).toEqual({
      kind: "pack-failed",
      message: "pack broke",
    });
    expect(rowFor([target], "t").disabled).toEqual({ kind: "pick-project-there" });
    expect(rowFor([{ ...target, projectSelectionRequired: false }], "t").disabled).toEqual({
      kind: "move-unavailable",
      reason: "no grant",
    });
  });

  it("never disables the current machine by move reasons", () => {
    const current = input({
      id: "c",
      isCurrent: true,
      moveReason: "no grant",
      projectSelectionRequired: true,
    });
    expect(rowFor([current], "c", "pack broke").disabled).toBeNull();
  });

  it("says a Mac stops when it sleeps whatever its boot status", () => {
    const mac = (boot: BootServiceView) => rowFor([{ ...macbookPro, boot }], "macbook-pro");
    for (const boot of [
      on,
      off,
      { kind: "loading" } as const,
      { kind: "unknown", reason: "error" } as const,
    ] satisfies BootServiceView[]) {
      const row = mac(boot);
      expect(row.bootFact).toBe("stops-when-mac-sleeps");
      expect(row.startsUnattended).toBe(false);
    }
    expect(rowFor(scene, "macbook-air").bootFact).toBe("stops-when-mac-sleeps");
  });

  it("gives a Linux machine with the service on a start fact and counts it unattended", () => {
    const personal = rowFor(scene, "devbox-personal");
    expect(personal.bootFact).toBe("starts-at-boot");
    expect(personal.startsUnattended).toBe(true);
    const login = rowFor(
      [input({ id: "m", boot: ready({ _tag: "on", startsAt: "login", version: "1" }) })],
      "m",
    );
    expect(login.bootFact).toBe("starts-at-login");
    expect(login.startsUnattended).toBe(true);
  });

  it("gives no-boot-start for a Linux machine with the service off, and no-login-start by startsAt", () => {
    const row = rowFor([input({ id: "m", boot: off })], "m");
    expect(row.bootFact).toBe("no-boot-start");
    expect(row.startsUnattended).toBe(false);
    const login = rowFor(
      [
        input({
          id: "m",
          boot: ready({ _tag: "off", startsAt: "login", turnOnRestartsServer: false }),
        }),
      ],
      "m",
    );
    expect(login.bootFact).toBe("no-login-start");
  });

  it("counts an unavailable service as not starting at boot", () => {
    const row = rowFor(
      [
        input({
          id: "m",
          boot: ready({ _tag: "unavailable", reason: "no-service-manager" }),
        }),
      ],
      "m",
    );
    expect(row.bootFact).toBe("no-boot-start");
    expect(row.startsUnattended).toBe(false);
  });

  it("gives a service that is installing or waiting on lingering no start fact of 'starts'", () => {
    const installing = rowFor(
      [input({ id: "m", boot: ready({ _tag: "installing", startsAt: "boot" }) })],
      "m",
    );
    expect(installing.bootFact).toBe("no-boot-start");
    expect(installing.startsUnattended).toBe(false);
    const lingering = rowFor(
      [
        input({
          id: "m",
          boot: ready({ _tag: "needs-lingering", startsAt: "boot", lingerCommand: "loginctl" }),
        }),
      ],
      "m",
    );
    expect(lingering.startsUnattended).toBe(false);
  });

  it("gives no boot fact while the view loads or when its outcome is unknown, and leaves the row enabled", () => {
    const outcomes: BootServiceView[] = [
      { kind: "loading" },
      { kind: "unknown", reason: "server-too-old" },
      { kind: "unknown", reason: "error" },
    ];
    for (const boot of outcomes) {
      const row = rowFor([input({ id: "m", boot })], "m");
      expect(row.bootFact).toBeNull();
      expect(row.startsUnattended).toBe(false);
      expect(row.disabled).toBeNull();
    }
    const disconnected = rowFor(
      [input({ id: "m", connected: false, boot: { kind: "unknown", reason: "disconnected" } })],
      "m",
    );
    expect(disconnected.bootFact).toBeNull();
  });

  it("starts counting a machine as unattended once its view is ready", () => {
    expect(rowFor([input({ id: "m", boot: { kind: "loading" } })], "m").startsUnattended).toBe(
      false,
    );
    expect(rowFor([input({ id: "m", boot: on })], "m").startsUnattended).toBe(true);
  });
});

describe("defaultPickerMachine", () => {
  const pick = (inputs: ReadonlyArray<PickerMachineInput>) =>
    defaultPickerMachine(machinePickerRows(inputs, null));

  it("picks the personal devbox when the chat is on a Mac and the devbox starts unattended", () => {
    expect(pick(scene)).toBe(id("devbox-personal"));
  });

  it("picks the chat's own machine when it is Linux with its boot service on", () => {
    const linux = input({ id: "own", isCurrent: true, boot: on });
    expect(pick([devboxPersonal, linux])).toBe(id("own"));
  });

  it("skips a disconnected unattended machine", () => {
    const down = { ...devboxPersonal, connected: false };
    expect(pick([macbookPro, down, devboxWork])).toBe(id("devbox-work"));
  });

  it("skips an unattended machine the move cannot reach", () => {
    const blocked = { ...devboxPersonal, moveReason: "no checkout" };
    expect(pick([macbookPro, blocked, devboxWork])).toBe(id("devbox-work"));
  });

  it("picks the chat's own machine when no enabled machine starts unattended", () => {
    const offBox = { ...devboxPersonal, boot: off };
    expect(pick([macbookPro, offBox, macbookAir])).toBe(id("macbook-pro"));
  });

  it("picks the chat's own machine when it is Linux and the others do not start unattended", () => {
    const own = input({ id: "own", isCurrent: true, boot: off });
    expect(
      pick([devboxPersonal, own].map((m) => (m === devboxPersonal ? { ...m, boot: off } : m))),
    ).toBe(id("own"));
  });

  it("returns null for no rows", () => {
    expect(defaultPickerMachine([])).toBeNull();
    expect(pick([])).toBeNull();
  });
});

describe("isOtherAccountMove", () => {
  it("is true when the hosts match and the accounts differ", () => {
    expect(isOtherAccountMove(devboxPersonal, devboxWork)).toBe(true);
  });

  it("is false when the hosts differ", () => {
    expect(isOtherAccountMove(devboxPersonal, { ...devboxWork, sshHost: "other" })).toBe(false);
  });

  it("is false when the accounts match", () => {
    expect(isOtherAccountMove(devboxPersonal, { ...devboxWork, account: "sam" })).toBe(false);
  });

  it("is false when either account is unknown", () => {
    expect(isOtherAccountMove(devboxPersonal, { ...devboxWork, account: null })).toBe(false);
    expect(isOtherAccountMove({ ...devboxPersonal, account: null }, devboxWork)).toBe(false);
  });

  it("is false when either host is unknown, even with no hosts to differ", () => {
    expect(
      isOtherAccountMove({ ...devboxPersonal, sshHost: null }, { ...devboxWork, sshHost: null }),
    ).toBe(false);
    expect(isOtherAccountMove(macbookPro, devboxWork)).toBe(false);
  });
});
