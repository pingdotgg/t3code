// oxlint-disable-next-line effecttsgo/node-builtin-import -- Immutable artifact identities isolate Module Federation's Node cache.
import * as NodeCrypto from "node:crypto";

import type { createInstance } from "@module-federation/runtime";
import { validateManifestUrl } from "@t3tools/plugin-api/release";

interface NodePluginArtifact {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly artifact: { readonly entry: string; readonly expose: string };
}

// The Node chunk loader resolves compiled container names across runtime instances and
// plugin contribution families. Pin each name to one producer and artifact until restart.
const nodeContainers = new Map<string, { readonly pluginId: string; readonly entry: string }>();

export function validateNodePluginArtifact(artifact: NodePluginArtifact["artifact"]): void {
  validateManifestUrl(artifact.entry);
  if (new URL(artifact.entry).hash) {
    throw new Error("Plugin manifest URLs cannot contain fragments.");
  }
}

interface ContainerResolution {
  remote: { name: string; alias?: string };
  remoteInfo: { name: string; alias?: string; entry: string; entryGlobalName?: string };
  remoteSnapshot?: object;
}

export function nodePluginRegistration(input: NodePluginArtifact) {
  const identity = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([input.pluginId, input.releaseId, input.artifact]))
    .digest("hex");
  const alias = `t3_plugin_${identity}`;
  function afterResolve<T extends ContainerResolution>(args: T) {
    if (args.remote.name !== alias && args.remote.alias !== alias) return args;
    const name = args.remoteInfo.entryGlobalName;
    if (!args.remoteSnapshot || typeof name !== "string" || name.trim() === "") {
      throw new Error("Plugin manifests must declare their compiled container name.");
    }
    const entry = args.remoteInfo.entry;
    const existing = nodeContainers.get(name);
    if (
      existing !== undefined &&
      (existing.pluginId !== input.pluginId || existing.entry !== entry)
    ) {
      throw new Error(`Plugin container '${name}' already belongs to another artifact.`);
    }
    nodeContainers.set(name, { pluginId: input.pluginId, entry });
    // The snapshot hook has resolved the manifest's actual entry URL. Register its
    // compiled name for @module-federation/node's dependent chunk lookup, retaining
    // the immutable release alias for the host request and cache identity.
    args.remote.name = name;
    args.remote.alias = alias;
    args.remoteInfo.name = name;
    args.remoteInfo.alias = alias;
    return args;
  }
  return { identity, alias, afterResolve };
}

export async function loadNodePluginArtifact(
  input: NodePluginArtifact,
  shared: NonNullable<Parameters<typeof createInstance>[0]["shared"]>,
): Promise<unknown> {
  validateNodePluginArtifact(input.artifact);
  const { createInstance } = await import("@module-federation/runtime");
  const { identity, alias, afterResolve } = nodePluginRegistration(input);
  const federation = createInstance({
    name: `t3_plugin_host_${identity}`,
    remotes: [{ name: alias, entry: input.artifact.entry }],
    shared,
    shareStrategy: "loaded-first",
    plugins: [
      {
        name: "t3-node-plugin-container-name",
        afterResolve,
      },
    ],
  });
  return federation.loadRemote(`${alias}/${input.artifact.expose.slice(2)}`);
}
