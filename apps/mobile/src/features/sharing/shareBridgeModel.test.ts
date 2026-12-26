import { describe, expect, it } from "vite-plus/test";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

import type { SavedRemoteConnection } from "../../lib/connection";
import {
  buildShareCredentialsPayload,
  buildShareTargetsPayload,
  composeHandoffDraftText,
  parseShareHandoffPayload,
} from "./shareBridgeModel";

describe("shareBridgeModel", () => {
  it("builds sorted active share targets excluding archived and hidden threads", () => {
    const envId = EnvironmentId.make("env-1");
    const projId = ProjectId.make("proj-1");
    const payload = buildShareTargetsPayload({
      savedConnectionsById: {
        "env-1": {
          environmentId: envId,
          environmentLabel: "MacBook Pro",
          pairingUrl: "https://mac.test",
          displayUrl: "mac.test",
          httpBaseUrl: "https://mac.test",
          wsBaseUrl: "wss://mac.test",
          bearerToken: "secret-bearer",
        },
      },
      projects: [{ environmentId: envId, id: projId, title: "Cue" } as never],
      threads: [
        {
          id: ThreadId.make("t-older"),
          environmentId: envId,
          projectId: projId,
          title: "Older thread",
          updatedAt: "2026-12-03T01:00:00.000Z",
          latestUserMessageAt: "2026-12-03T01:00:00.000Z",
          latestRun: null,
          archivedAt: null,
          deletedAt: null,
        } as unknown as EnvironmentThreadShell,
        {
          id: ThreadId.make("t-newest"),
          environmentId: envId,
          projectId: projId,
          title: "Fix prod (urgent)",
          updatedAt: "2026-12-03T03:00:00.000Z",
          latestUserMessageAt: "2026-12-03T03:00:00.000Z",
          latestRun: null,
          archivedAt: null,
          deletedAt: null,
        } as unknown as EnvironmentThreadShell,
        {
          id: ThreadId.make("t-archived"),
          environmentId: envId,
          projectId: projId,
          title: "Archived",
          updatedAt: "2026-12-03T04:00:00.000Z",
          latestUserMessageAt: "2026-12-03T04:00:00.000Z",
          latestRun: null,
          archivedAt: "2026-12-03T04:00:00.000Z",
          deletedAt: null,
        } as unknown as EnvironmentThreadShell,
      ],
    });

    expect(payload.defaultEnvironmentId).toBe("env-1");
    expect(payload.threads.map((t) => t.threadId)).toEqual(["t-newest", "t-older"]);
    expect(payload.threads[0]?.projectTitle).toBe("Cue");
  });

  it("prioritizes connected environments and real projects over disconnected or No project", () => {
    const offlineEnv = EnvironmentId.make("env-a-offline");
    const onlineEnv = EnvironmentId.make("env-z-online");
    const payload = buildShareTargetsPayload({
      savedConnectionsById: {
        "env-a-offline": {
          environmentId: offlineEnv,
          environmentLabel: "Alpha Offline",
          pairingUrl: "http://offline.test",
          displayUrl: "offline.test",
          httpBaseUrl: "http://offline.test",
          wsBaseUrl: "ws://offline.test",
          bearerToken: "tok-1",
        },
        "env-z-online": {
          environmentId: onlineEnv,
          environmentLabel: "Zeta Online",
          pairingUrl: "http://online.test",
          displayUrl: "online.test",
          httpBaseUrl: "http://online.test",
          wsBaseUrl: "ws://online.test",
          bearerToken: "tok-2",
        },
      },
      connectedEnvironmentIds: new Set(["env-z-online"]),
      projects: [
        { environmentId: offlineEnv, id: ProjectId.make("p-off"), title: "App" } as never,
        { environmentId: onlineEnv, id: ProjectId.make("p-none"), title: "No project" } as never,
        { environmentId: onlineEnv, id: ProjectId.make("p-real"), title: "Server" } as never,
      ],
      threads: [],
    });

    expect(payload.defaultEnvironmentId).toBe("env-z-online");
    expect(payload.projects.map((p) => p.projectId)).toEqual(["p-real", "p-none", "p-off"]);
  });

  it("serializes both bearer and DPoP credentials for direct share extension send", () => {
    const connections: Record<string, SavedRemoteConnection> = {
      "env-bearer": {
        environmentId: EnvironmentId.make("env-bearer"),
        environmentLabel: "LAN Mac",
        pairingUrl: "http://192.168.1.5:3773",
        displayUrl: "192.168.1.5:3773",
        httpBaseUrl: "http://192.168.1.5:3773",
        wsBaseUrl: "ws://192.168.1.5:3773",
        bearerToken: "tok-lan",
        authenticationMethod: "bearer",
      },
      "env-dpop": {
        environmentId: EnvironmentId.make("env-dpop"),
        environmentLabel: "Cloud Tunnel",
        pairingUrl: "https://tunnel.cue.test",
        displayUrl: "tunnel.cue.test",
        httpBaseUrl: "https://tunnel.cue.test",
        wsBaseUrl: "wss://tunnel.cue.test",
        bearerToken: null,
        authenticationMethod: "dpop",
        dpopAccessToken: "tok-dpop",
        relayManaged: true,
      },
    };
    const dpopKey = { kty: "EC", crv: "P-256", x: "x1", y: "y1", d: "d1" };
    const creds = buildShareCredentialsPayload({
      savedConnectionsById: connections,
      dpopPrivateJwk: dpopKey,
    });
    expect(creds.credentials).toEqual([
      {
        environmentId: "env-bearer",
        httpOrigin: "http://192.168.1.5:3773",
        authMethod: "bearer",
        token: "tok-lan",
      },
      {
        environmentId: "env-dpop",
        httpOrigin: "https://tunnel.cue.test",
        authMethod: "dpop",
        token: "tok-dpop",
        dpopKey,
      },
    ]);
  });

  it("parses handoff JSON and composes draft text without duplicating URL", () => {
    const raw = JSON.stringify({
      version: 1,
      createdAt: "2026-12-03T04:00:00.000Z",
      promptText: "Fix this spacing bug",
      sharedUrl: "https://ebay.com/itm/shrek-mug",
      sharedText: "https://ebay.com/itm/shrek-mug",
      environmentId: "env-1",
      projectId: "proj-1",
      threadId: "t-1",
      files: [],
    });
    const parsed = parseShareHandoffPayload(raw);
    expect(parsed).not.toBeNull();
    expect(composeHandoffDraftText(parsed!)).toBe(
      "https://ebay.com/itm/shrek-mug\n\nFix this spacing bug",
    );
  });
});
