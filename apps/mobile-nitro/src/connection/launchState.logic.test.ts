import {
  BearerConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  bootstrapFrames,
  type LaunchCursor,
  launchSocketFor,
  makeLaunchState,
  parseLaunchState,
} from "./launchState.logic.ts";

const NOW = 1_800_000_000_000;
const environmentId = EnvironmentId.make("env-1");
const origin = {
  serverVersion: "1.2.3",
  databaseMigration: 7,
  omitIdleSubagents: true,
  omitOlderSettled: false,
  snapshotAt: NOW - 60_000,
  knownProjectIdentities: "identities",
};
const cursor: LaunchCursor = { shellSequence: 42, origin, knownConfigDigest: "digest" };

const payloads = (frames: ReadonlyArray<string>) =>
  Object.fromEntries(
    frames.map((frame) => {
      const { id, payload } = JSON.parse(frame) as { id: string; payload: unknown };
      return [id, payload];
    }),
  );

function backend(initial?: string) {
  const writes: Array<string> = [];
  let pending: (() => void) | undefined;
  return {
    writes,
    run: () => pending?.(),
    state: makeLaunchState({
      read: () => initial,
      write: async (contents) => void writes.push(contents),
      now: () => NOW,
      schedule: (flush) => {
        pending = flush;
      },
    }),
  };
}

const prepared = (
  httpAuthorization: PreparedConnection["httpAuthorization"],
  authorization: string,
  httpBaseUrl = "http://192.168.1.20:3773",
): PreparedConnection => ({
  environmentId,
  label: "Studio",
  httpBaseUrl,
  socketUrl: "ws://192.168.1.20:3773/ws",
  socketHeaders: { authorization },
  httpAuthorization,
  target: new BearerConnectionTarget({ environmentId, label: "Studio", connectionId: "conn-1" }),
});

describe("bootstrapFrames", () => {
  it("asks for what the session asks for on a cold start with a fresh cursor", () => {
    expect(payloads(bootstrapFrames(cursor, NOW))).toEqual({
      "boot:config": {
        omitKeybindings: true,
        usageLimitSources: true,
        usageLimitsCommand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
        workspaceSnapshotsOnDemand: true,
        knownConfigDigest: "digest",
      },
      "boot:shell": {
        afterSequence: 42,
        httpSnapshotFallback: true,
        knownProjectIdentities: "identities",
        omitIdleSubagents: true,
        requestCompletionMarker: true,
      },
    });
  });

  it("does not resume rows the session would reload", () => {
    const stale = { ...cursor, origin: { ...origin, snapshotAt: NOW - 13 * 60 * 60 * 1000 } };
    expect(Object.keys(payloads(bootstrapFrames(stale, NOW)))).toEqual(["boot:config"]);
  });
});

describe("launchSocketFor", () => {
  it("names the stored credential of a paired host and never the token", () => {
    const socket = launchSocketFor(
      prepared(
        {
          _tag: "Dpop",
          accessToken: "secret",
          expiresAtEpochMs: NOW + 1,
          directConnection: { connectionId: "conn-1", httpBaseUrl: "http://192.168.1.20:3773" },
        },
        "DPoP secret",
      ),
      "ws://192.168.1.20:3773/ws?frameParts=1",
    );
    expect(socket).toEqual({
      url: "ws://192.168.1.20:3773/ws?frameParts=1",
      scheme: "DPoP",
      credential: { store: "credentials", key: "conn-1" },
    });
  });

  it("saves nothing for a relay token on an address that does not prove its host", () => {
    const relay = prepared(
      { _tag: "Dpop", accessToken: "secret", expiresAtEpochMs: NOW + 1 },
      "DPoP secret",
    );
    expect(launchSocketFor(relay, "ws://192.168.1.20:3773/ws")).toBeUndefined();
  });

  it("saves nothing when the upgrade did not carry the credential", () => {
    const ticket = prepared({ _tag: "Bearer", token: "secret" }, "Bearer other");
    expect(launchSocketFor(ticket, "ws://192.168.1.20:3773/ws")).toBeUndefined();
  });
});

describe("makeLaunchState", () => {
  it("writes the cursor and the requests native sends for it in one document", () => {
    const { state, writes, run } = backend();
    state.updateCursor(environmentId, () => cursor);
    state.setSocket(environmentId, {
      url: "ws://192.168.1.20:3773/ws",
      scheme: "DPoP",
      credential: { store: "credentials", key: "conn-1" },
    });
    run();
    expect(writes).toHaveLength(1);
    const reopened = parseLaunchState(writes[0]);
    expect(reopened.get(environmentId)?.cursor).toEqual(cursor);
    const { hint } = (
      JSON.parse(writes[0]!) as {
        environments: Record<string, { hint: { bootstrapFrames: ReadonlyArray<string> } }>;
      }
    ).environments[environmentId]!;
    expect(Object.keys(payloads(hint.bootstrapFrames))).toEqual(["boot:config", "boot:shell"]);
  });

  it("drops a removed environment and ignores a save that finishes after the removal", () => {
    const { state, writes, run } = backend(
      JSON.stringify({
        version: 1,
        environments: {
          [environmentId]: {
            cursor,
            hint: {
              url: "wss://studio.example/ws",
              scheme: "DPoP",
              credential: { store: "credentials", key: "conn-1" },
            },
          },
        },
      }),
    );
    expect(state.cursor(environmentId)).toEqual(cursor);

    state.setRegistered(new Set());
    // Written without waiting for the pause that batches cursor updates.
    expect(JSON.parse(writes.at(-1)!)).toEqual({ version: 1, environments: {} });

    state.updateCursor(environmentId, () => ({ shellSequence: 43, origin }));
    run();
    expect(state.cursor(environmentId)).toBeUndefined();
    expect(writes).toHaveLength(1);
  });

  it("starts empty from a document it cannot read", () => {
    expect(parseLaunchState("{").size).toBe(0);
    expect(parseLaunchState(JSON.stringify({ version: 2, environments: {} })).size).toBe(0);
    const { state } = backend(JSON.stringify({ version: 1, environments: { a: { cursor: 5 } } }));
    expect(state.cursor("a")).toBeUndefined();
  });
});
