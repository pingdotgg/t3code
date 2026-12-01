import * as NodeBuffer from "node:buffer";

import {
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  PluginSnapshot,
  PluginSubscribeInput,
  type PluginManifest,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import { expect, it } from "@effect/vitest";

import { pluginCatalog } from "./catalog.ts";
import { pluginSnapshotForClient, pluginSnapshotsForClient } from "./PluginSnapshotWire.ts";

const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(PluginSnapshot));
const decodeCatalog = Schema.decodeUnknownSync(PluginSnapshot.fields.catalog);

it("keeps server configuration out of snapshots while preserving activation requirements", () => {
  const manifest: PluginManifest = {
    apiVersion: 1,
    id: "sample",
    name: "Sample",
    version: "1",
    contributes: {
      providerTools: { direnvProjects: ["/srv/workspace"], accountSync: true },
      automation: [{ id: "sample", trigger: "milestones", entrypoint: "sample.mjs" }],
      providers: [{ id: "sample", name: "Sample", command: "/srv/bin/provider" }],
      composerDraftSync: true,
    },
  };
  const snapshot: PluginSnapshot = {
    installed: [{ manifest, enabled: false, source: "local" }],
    catalog: [],
  };

  const projected = pluginSnapshotForClient(snapshot);
  const wire = encodeSnapshot(projected);
  expect(wire).not.toContain("/srv/");
  expect(wire).not.toContain("sample.mjs");
  expect(projected.installed[0]?.manifest).toMatchObject({
    activationScopes: [AuthProvidersManageScope, AuthTerminalOperateScope],
    contributes: { composerDraftSync: true, providerTools: { accountSync: true } },
  });
  expect(pluginSnapshotForClient(snapshot).installed).toBe(projected.installed);
});

it("keeps the bundled catalog and installed entries within a 128 KiB snapshot", () => {
  const catalog = decodeCatalog(pluginCatalog);
  const snapshot = pluginSnapshotForClient({
    catalog,
    installed: catalog.map((manifest) => ({ manifest, enabled: true, source: "catalog" })),
  });
  const wire = encodeSnapshot(snapshot);
  expect(NodeBuffer.Buffer.byteLength(wire)).toBeLessThan(128 * 1024);
});

const decodeSubscription = Schema.decodeUnknownSync(PluginSubscribeInput);

it("keeps empty subscription input compatible and validates the enabled view", () => {
  expect(decodeSubscription({})).toEqual({});
  expect(decodeSubscription({ view: "enabled" })).toEqual({ view: "enabled" });
  expect(() => decodeSubscription({ view: "full" })).toThrow();
});

it.effect("keeps manager updates and sends only changed enabled entries to runtime clients", () =>
  Effect.gen(function* () {
    const manifest: PluginManifest = {
      apiVersion: 1,
      id: "sample",
      name: "Sample",
      version: "1",
      contributes: { providers: [{ id: "sample", name: "Sample", command: "/srv/bin/provider" }] },
    };
    const catalog = [manifest];
    const disabled = { manifest, enabled: false, source: "local" } as const;
    const enabled = { ...disabled, enabled: true };
    const changes = Stream.make(
      { catalog, installed: [] },
      { catalog, installed: [disabled] },
      { catalog, installed: [enabled] },
      { catalog, installed: [enabled, { ...disabled, manifest: { ...manifest, id: "other" } }] },
      { catalog, installed: [disabled] },
    );

    const full = yield* pluginSnapshotsForClient(changes, undefined).pipe(Stream.runCollect);
    const runtime = yield* pluginSnapshotsForClient(changes, "enabled").pipe(Stream.runCollect);
    expect(full.map(({ installed }) => installed.length)).toEqual([0, 1, 1, 2, 1]);
    expect(full.every(({ catalog }) => catalog.length === 1)).toBe(true);
    expect(runtime.map(({ installed }) => installed.length)).toEqual([0, 1, 0]);
    expect(runtime.every(({ catalog }) => catalog.length === 0)).toBe(true);
    expect(encodeSnapshot(runtime[0]!)).toBe('{"installed":[],"catalog":[]}');
    expect(encodeSnapshot(runtime[1]!)).not.toContain("/srv/");
  }),
);
