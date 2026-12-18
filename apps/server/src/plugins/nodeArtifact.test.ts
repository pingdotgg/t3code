import { describe, expect, it } from "vite-plus/test";

import { loadNodePluginArtifact, nodePluginRegistration } from "./nodeArtifact.ts";

const artifact = { entry: "https://plugins.example.test/mf-manifest.json", expose: "./feature" };

function resolveArtifact(
  pluginId: string,
  releaseId: string,
  compiledName?: string,
  entry = "https://plugins.example.test/remoteEntry.js",
) {
  const registration = nodePluginRegistration({ pluginId, releaseId, artifact });
  return registration.afterResolve({
    remote: { name: registration.alias },
    remoteInfo: {
      name: registration.alias,
      entry,
      ...(compiledName === undefined ? {} : { entryGlobalName: compiledName }),
    },
    remoteSnapshot: {},
  });
}

describe("shared Node artifact loading", () => {
  it("reserves a compiled container across provider and feature runtime instances", () => {
    const container = "shared_family_container";
    resolveArtifact("test/provider", "v1", container);
    expect(() => resolveArtifact("test/feature", "v1", container)).toThrow("already belongs");
    expect(() =>
      resolveArtifact("test/provider", "v2", container, "https://plugins.example.test/changed.js"),
    ).toThrow("already belongs");
  });

  it("keeps distinct release aliases while sharing one producer's compiled artifact", () => {
    const container = "one_producer_container";
    const first = resolveArtifact("test/one-producer", "v1", container);
    const next = resolveArtifact("test/one-producer", "v2", container);
    for (const resolution of [first, next]) {
      expect(resolution.remote).toMatchObject({
        name: container,
        alias: expect.stringMatching(/^t3_plugin_/),
      });
      expect(resolution.remoteInfo).toMatchObject(resolution.remote);
    }
    expect(first.remote).not.toEqual(next.remote);
  });

  it("rejects invalid manifest boundaries before fetching or evaluating code", async () => {
    for (const entry of [
      "file:///plugins/mf-manifest.json",
      "https://user:secret@plugins.example.test/mf-manifest.json",
      "https://plugins.example.test/mf-manifest.json#fragment",
    ]) {
      await expect(
        loadNodePluginArtifact(
          { pluginId: "test/invalid", releaseId: "v1", artifact: { ...artifact, entry } },
          {},
        ),
      ).rejects.toThrow();
    }
    expect(() => resolveArtifact("test/invalid", "v1")).toThrow("compiled container name");
  });
});
