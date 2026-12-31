import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  SshConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  SshConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionCatalogDisplayUrl,
  connectionStatusText,
  connectionStatusTitle,
  environmentMcpUrl,
  presentConnectionState,
} from "./presentation.ts";
import { routingEnvironmentLabel } from "../pullRequestRoutingOptions.ts";
import { projectEnvironmentConnectionSummary } from "../state/presentation.ts";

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

  it("omits the username from SSH display URLs when none is configured", () => {
    const sshEntry = (
      environmentId: string,
      target: {
        readonly alias: string;
        readonly hostname: string;
        readonly username: string | null;
        readonly port: number | null;
      },
    ): ConnectionCatalogEntry => {
      const id = EnvironmentId.make(environmentId);
      const connectionId = `ssh-${environmentId}`;
      return {
        target: new SshConnectionTarget({
          environmentId: id,
          label: "Build",
          connectionId,
        }),
        profile: Option.some(
          new SshConnectionProfile({
            connectionId,
            environmentId: id,
            label: "Build",
            target,
          }),
        ),
        enabled: true,
      };
    };

    const noUser = sshEntry("ssh-1", {
      alias: "build-host",
      hostname: "build-host",
      username: null,
      port: null,
    });
    const blankUser = sshEntry("ssh-2", {
      alias: "build-host",
      hostname: "build-host.internal",
      username: "   ",
      port: 22,
    });
    const withUser = sshEntry("ssh-3", {
      alias: "build-host",
      hostname: "build-host.internal",
      username: "alice",
      port: 22,
    });
    const aliasFallback = sshEntry("ssh-4", {
      alias: "build-alias",
      hostname: "   ",
      username: null,
      port: null,
    });
    const emptyHost = sshEntry("ssh-5", {
      alias: "   ",
      hostname: "",
      username: "alice",
      port: null,
    });

    expect(connectionCatalogDisplayUrl(noUser)).toBe("build-host");
    expect(connectionCatalogDisplayUrl(blankUser)).toBe("build-host.internal");
    expect(connectionCatalogDisplayUrl(withUser)).toBe("alice@build-host.internal");
    expect(connectionCatalogDisplayUrl(aliasFallback)).toBe("build-alias");
    expect(connectionCatalogDisplayUrl(emptyHost)).toBeNull();
    expect(
      projectEnvironmentConnectionSummary(noUser.target.environmentId, {
        entry: noUser,
        connection: { phase: "available", error: null, traceId: null },
        serverConfig: null,
        refusedRouteIds: [],
      }).displayUrl,
    ).toBe("build-host");
    expect(routingEnvironmentLabel(noUser, [noUser, withUser])).toBe("Build · build-host");
    expect(routingEnvironmentLabel(withUser, [noUser, withUser])).toBe(
      "Build · alice@build-host.internal",
    );
  });
});
