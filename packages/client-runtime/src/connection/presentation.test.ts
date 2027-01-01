import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopDiscoveredSshHost } from "@t3tools/contracts/ipc";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionStatusText,
  connectionStatusTitle,
  environmentMcpUrl,
  presentConnectionState,
  unsavedSshHosts,
} from "./presentation.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
  ),
  enabled: true,
};

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    retryAt: null,
    refusedRouteIds: [],
    ...overrides,
  };
}

describe("connection presentation", () => {
  it("copies the T3 Connect MCP address first, then the route this device is connected over", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => {
      const target = new BearerConnectionTarget({ ...TARGET, connectionId });
      return {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
      };
    };
    const lan = route("lan", "http://192.168.4.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const serve = route("serve", "https://machine.tailnet.ts.net/");
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, serve],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: tailnet.target })).toBe(
      "http://100.115.1.44:3773/mcp",
    );
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.4.53:3773/mcp");
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: lan.target,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
    const awaitingApproval = presentConnectionState(
      supervisorState({
        phase: "backoff",
        attempt: 1,
        retryAt: 1,
        lastFailure: new ConnectionTransientError({
          reason: "approval-pending",
          detail: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
          traceId: "trace-2",
        }),
      }),
    );
    expect(awaitingApproval).toEqual({
      phase: "reconnecting",
      error: "Approve this device on Mac mini. It shows code K7QM-2XFD.",
      traceId: "trace-2",
      awaitingApproval: true,
    });
    expect(connectionStatusText(awaitingApproval)).toBe(
      "Approve this device on Mac mini. It shows code K7QM-2XFD.",
    );
    expect(connectionStatusTitle(awaitingApproval)).toBe("Waiting for approval");
  });
});

it("matches only saved destinations across users, ports and repeated saves", () => {
  const users = [null, "dev", "admin"];
  const ports = [null, 22, 2222, 2223];
  for (const alias of ["box", "2001:db8::1", "box:22"]) {
    for (const configuredPort of [22, 2222]) {
      for (const username of users) {
        for (const port of ports) {
          const saved = { alias, hostname: "box.example", username, port };
          const other = { ...saved, alias: "other", hostname: "other" };
          for (const user of users) {
            for (const candidate of ports) {
              const host: DesktopDiscoveredSshHost = {
                alias,
                hostname: alias,
                username: user,
                configuredPort,
                port: candidate,
                source: candidate === null ? "ssh-config" : "known-hosts",
              };
              const matches =
                (user === null || user === username) &&
                (port ?? configuredPort) === (candidate ?? configuredPort);
              for (const entries of [
                [saved, other, saved],
                [other, saved],
              ]) {
                expect(unsavedSshHosts([host], entries)).toEqual(matches ? [] : [host]);
              }
            }
          }
        }
      }
    }
  }
});

it("keeps distinct aliases sharing an address and avoids formatted address collisions", () => {
  const saved = { alias: "box", hostname: "2001:db8::1", username: "dev", port: 2222 };
  const config = {
    ...saved,
    source: "ssh-config",
    port: null,
    configuredPort: 2222,
    username: null,
  } as const;
  const alternate = { ...config, alias: "admin" };
  const literal = { ...config, alias: "box:2222" };
  const address = { ...config, source: "known-hosts", alias: saved.hostname, port: 2222 } as const;
  const sibling = { ...address, port: 2223 };
  expect(unsavedSshHosts([config, alternate, literal, address, sibling], [saved])).toEqual([
    alternate,
    literal,
    sibling,
  ]);
});

it("uses the implicit default only when config does not specify a port", () => {
  const host = {
    alias: "box",
    hostname: "box",
    username: null,
    port: null,
    source: "known-hosts",
  } as const;
  const standard = { ...host, port: 22 };
  const alternate = { ...host, port: 2223 };
  const hosts = [host, standard, alternate];
  expect(unsavedSshHosts(hosts, [standard])).toEqual([alternate]);
  expect(unsavedSshHosts(hosts, [host, alternate])).toEqual([]);
  const wildcard = hosts.map((h) => ({ ...h, configuredPort: 2222 }));
  expect(unsavedSshHosts(wildcard, [alternate, host])).toEqual([wildcard[1]]);
  const unknown = { ...host, configuredPort: null };
  expect(unsavedSshHosts([unknown, standard], [standard])).toEqual([unknown]);
});

it("distinguishes SSH aliases and port hints by case but folds hostnames", () => {
  const upper = {
    alias: "Box",
    hostname: "ONE.example",
    username: null,
    port: null,
    configuredPort: 2222,
    source: "ssh-config",
  } as const;
  const lower = { ...upper, alias: "box", hostname: "two.example" };
  const address = {
    ...upper,
    alias: "one.example",
    hostname: "one.example",
    port: 2222,
    source: "known-hosts",
  } as const;
  const saved = { ...upper, port: 2222 };
  expect(unsavedSshHosts([upper, lower, address], [saved])).toEqual([lower]);
  const sibling = { ...lower, configuredPort: 2223 };
  expect(unsavedSshHosts([upper, sibling], [saved])).toEqual([sibling]);
});

it("compares a known_hosts port against the destination of its SSH alias", () => {
  const office = {
    alias: "office",
    hostname: "common",
    username: null,
    port: null,
    configuredPort: 2222,
    source: "ssh-config",
  } as const;
  const common = { ...office, alias: "common", hostname: "other.example" };
  const known = { ...office, alias: "common", port: 2223, source: "known-hosts" } as const;
  const saved = { ...office, username: "dev", port: 2223 };
  const hosts = [office, common, known];
  expect(unsavedSshHosts(hosts, [saved])).toEqual(hosts);
  expect(unsavedSshHosts(hosts, [{ ...saved, hostname: "OTHER.example" }])).toEqual([
    office,
    common,
  ]);
  expect(unsavedSshHosts([office, known], [saved])).toEqual([office]);
  const wildcard = { ...known, configuredHostname: "other.example" };
  expect(unsavedSshHosts([wildcard], [saved])).toEqual([wildcard]);
  expect(unsavedSshHosts([wildcard], [{ ...saved, hostname: "other.example" }])).toEqual([]);
  const uncertain = { ...known, configuredHostname: null };
  expect(unsavedSshHosts([office, uncertain], [saved])).toEqual([office, uncertain]);
});
