import type { ServerConfig } from "@t3tools/contracts/server";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { expect, it } from "vite-plus/test";

import {
  BearerConnectionTarget,
  type ConnectionTarget,
  RelayConnectionTarget,
} from "./connection/model.ts";
import {
  connectionRouteStatus,
  environmentUpdateView,
  isReachedPastTunnel,
} from "./environmentPage.ts";

const view = (over: Partial<Parameters<typeof environmentUpdateView>[0]>, refused = false) =>
  environmentUpdateView({
    config: {
      environment: { serverVersion: "0.1.17", capabilities: { serverSelfUpdate: "standalone" } },
      ...(refused
        ? { refusedUpdates: [{ targetVersion: "0.1.19", reason: "Its disk is full." }] }
        : {}),
    } as unknown as ServerConfig,
    connected: true,
    outdated: false,
    check: { fromVersion: "0.1.17", targetVersion: "0.1.19" },
    checking: false,
    checkError: null,
    update: { status: "idle" },
    accessNote: null,
    ...over,
  });

it("offers an update only where the server can take it, and always asks for one when it must", () => {
  expect(view({}).offer).toMatchObject({ kind: "install", targetVersion: "0.1.19" });
  expect(view({}, true).offer).toMatchObject({ kind: "blocked", problem: "Its disk is full." });
  // The server was updated elsewhere since the check.
  expect(view({ check: { fromVersion: "0.1.16", targetVersion: "0.1.17" } }).offer).toBeNull();
  expect(view({ connected: false }).offer).toBeNull();
  // An organization that allows updates, but not to nightlies.
  expect(
    view({
      config: {
        environment: { serverVersion: "0.1.17", capabilities: { serverSelfUpdate: "standalone" } },
        managedPolicy: { organization: "Acme", limits: { updates: { allowNightly: false } } },
      } as unknown as ServerConfig,
      check: { fromVersion: "0.1.17", targetVersion: "0.1.19-nightly.20261229.1" },
    }).offer?.kind,
  ).toBe("blocked");
  // Nightlies of one version differ only by build, which the short names leave out.
  const nightly = view({
    config: {
      environment: {
        serverVersion: "0.1.19-nightly.20261228.3",
        capabilities: { serverSelfUpdate: "standalone" },
      },
    } as unknown as ServerConfig,
    check: {
      fromVersion: "0.1.19-nightly.20261228.3",
      targetVersion: "0.1.19-nightly.20261229.6",
    },
  });
  expect(nightly).toMatchObject({
    version: "0.1.19 nightly",
    note: { text: "0.1.19-nightly.20261228.3" },
    offer: { title: "Update to 0.1.19 nightly", line: "A newer build of this version" },
  });
  expect(view({ accessNote: "No permission." }).offer?.kind).toBe("blocked");
  // A server too old for this app says nothing until it is asked for an update.
  expect(view({ config: null, connected: false, outdated: true, check: null }).offer?.kind).toBe(
    "required",
  );
  expect(view({ config: null, connected: false, outdated: true }).offer?.kind).toBe("install");
});

it("calls the tunnel of a machine on the LAN ready only once T3 Connect says so", () => {
  const environmentId = EnvironmentId.make("machine");
  const routeTo = (target: ConnectionTarget) => ({ target, profile: Option.none() });
  const tunnel = routeTo(new RelayConnectionTarget({ environmentId, label: "Machine" }));
  const lan = (connectionId: string) =>
    routeTo(new BearerConnectionTarget({ environmentId, label: "Machine", connectionId }));
  const status = (
    route: ReturnType<typeof routeTo>,
    relayStatus: "online" | "offline" | null,
    active = lan("lan"),
  ) =>
    connectionRouteStatus(route, {
      enabled: true,
      connected: true,
      active,
      refusedRouteIds: [],
      failure: null,
      relayStatus,
    })?.text ?? null;
  expect(status(tunnel, null)).toBeNull();
  expect(status(tunnel, "offline")).toBe("Offline");
  expect(status(tunnel, "online")).toBe("Ready");
  // Its own connection says enough, and another address is not T3 Connect's to judge.
  expect(status(tunnel, null, tunnel)).toBe("In use");
  expect(status(lan("other"), null)).toBe("Ready");

  // A page asks about the tunnel only then.
  const saved = { ...lan("lan"), enabled: true, alternateRoutes: [tunnel] };
  expect(isReachedPastTunnel(saved, lan("lan"))).toBe(true);
  expect(isReachedPastTunnel(saved, tunnel)).toBe(false);
  expect(isReachedPastTunnel(saved, null)).toBe(false);
  expect(isReachedPastTunnel({ ...lan("lan"), enabled: true }, lan("lan"))).toBe(false);
});
