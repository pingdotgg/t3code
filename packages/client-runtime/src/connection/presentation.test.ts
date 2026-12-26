import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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
  connectionSummary,
  environmentMcpUrl,
  handoffDestinations,
  presentConnectionState,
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

  it("tells a machine that stopped answering from one that is only reconnecting", () => {
    const summary = (overrides: Partial<SupervisorConnectionState>, headline?: string) =>
      connectionSummary(presentConnectionState(supervisorState(overrides)), headline);
    const lastFailure = new ConnectionTransientError({ reason: "timeout", detail: "Timed out." });

    expect(summary({ phase: "backoff" }).signal).toBe("attention");
    expect(summary({ phase: "backoff", lastFailure }, "Studio did not answer")).toEqual({
      signal: "disconnected",
      text: "Studio did not answer",
    });
    // A retry in progress does not make a dead machine look close to connecting.
    expect(summary({ phase: "connecting", attempt: 4, lastFailure }).signal).toBe("disconnected");
    expect(
      summary({
        phase: "backoff",
        lastFailure: new ConnectionTransientError({ reason: "approval-pending", detail: "Code." }),
      }).signal,
    ).toBe("attention");
  });

  it("keeps a draft on the source when the destination is only reachable through a peer", () => {
    const environmentId = TARGET.environmentId;
    const target = { environmentId, label: "Studio", projectId: null, reason: null };
    expect(handoffDestinations([target], [], "Laptop", true, [environmentId])[0]).toMatchObject({
      movable: false,
      status: { signal: "disconnected" },
    });
    const needsProject = { ...target, projectSelectionRequired: true, reason: "Pick a checkout" };
    for (const option of handoffDestinations(
      [target, needsProject],
      [environmentId],
      "Laptop",
      true,
      [],
    )) {
      expect(option).toMatchObject({
        movable: false,
        projectSelectionRequired: false,
        status: { signal: "attention", text: "Read-only" },
      });
    }
    expect(
      handoffDestinations([needsProject], [environmentId], "Laptop", true, [environmentId])[0],
    ).toMatchObject({
      movable: true,
      projectSelectionRequired: true,
      status: { signal: "attention", text: "Pick a checkout" },
    });
    for (const option of handoffDestinations([target, needsProject], [], null, false, [])) {
      expect(option).toMatchObject({ movable: true, status: { signal: "attention" } });
    }
    expect(
      handoffDestinations(
        [{ ...target, reason: "Link expired" }],
        [environmentId],
        "Laptop",
        true,
        [environmentId],
      )[0],
    ).toMatchObject({
      movable: false,
      status: { signal: "attention", text: "Link expired" },
    });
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
