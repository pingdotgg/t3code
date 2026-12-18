import * as Schema from "effect/Schema";

const PluginId = Schema.Literal("tracedecay/workspace");
const ReleaseId = Schema.String.check(Schema.isPattern(/^tracedecay-v[1-9][0-9]{0,15}$/));
const Platform = Schema.Literals(["darwin", "linux", "win32"]);
const Architecture = Schema.Literals(["arm64", "x64"]);
const Sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const isSha256 = Schema.is(Sha256);
export const maxMetadataBytes = 8 * 1024 * 1024;
const maxFileBytes = 64 * 1024 * 1024;
const maxExpandedBytes = 192 * 1024 * 1024;
const pin = (maximum: number) => ({
  size: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum })),
  sha256: Sha256,
});
const targetFields = {
  platforms: Schema.Tuple([Platform]),
  architectures: Schema.Tuple([Architecture]),
};
const resourceFields = { ...targetFields, ...pin(maxFileBytes) };
const Engine = Schema.Struct({
  ...resourceFields,
  localId: Schema.Literal("engine"),
  kind: Schema.Literal("node-worker"),
  path: Schema.Literal("engine.mjs"),
  protocol: Schema.Literal("query-v1"),
});
const Addon = Schema.Struct({
  ...resourceFields,
  localId: Schema.Literal("addon"),
  kind: Schema.Literal("data"),
  path: Schema.Literal("engine.node.gz"),
  gzip: Schema.Struct(pin(maxExpandedBytes)),
});
const identity = { pluginId: PluginId, releaseId: ReleaseId };
const Resource = Schema.Union([Engine, Addon]);
const ProjectWorker = Schema.Struct({
  localId: Schema.Literal("project"),
  resources: Schema.Tuple([Resource, Resource]),
});
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      format: Schema.Literal(1),
      ...identity,
      variants: Schema.NonEmptyArray(
        Schema.Struct({
          platform: Platform,
          architecture: Architecture,
          libc: Schema.optionalKey(Schema.Literals(["glibc", "musl"])),
          minNapi: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
          inventorySha256: Sha256,
          release: Schema.Struct({
            ...identity,
            projectWorkers: Schema.Tuple([ProjectWorker]),
          }),
        }),
      ),
    }),
  ),
);
const decodeInventory = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      format: Schema.Literal(1),
      ...identity,
      ...targetFields,
      targets: Schema.Struct({
        resources: Schema.String.check(
          Schema.isPattern(/^resources\/plugin\/id-[a-z2-7]{1,200}\/release\/id-[a-z2-7]{1,200}$/),
        ),
      }),
      files: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          sha256: Sha256,
          size: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxFileBytes })),
        }),
      ),
    }),
  ),
);

export interface HostTarget {
  readonly platform: string;
  readonly architecture: string;
  readonly libc: "glibc" | undefined;
  readonly napi: number;
}

function supportedHost({ platform, architecture, libc }: HostTarget) {
  return (
    (platform === "darwin" && architecture === "arm64" && libc === undefined) ||
    (platform === "linux" && architecture === "x64" && libc === "glibc") ||
    (platform === "win32" && architecture === "x64" && libc === undefined)
  );
}

export function selectArtifact(manifestJson: string, host: HostTarget) {
  const { releaseId, variants } = decodeManifest(manifestJson);
  const targets = new Set<string>();
  const eligible = variants.map((variant) => {
    const { platform, architecture, libc, release } = variant;
    const key = [platform, architecture, libc].join("/");
    const resources = release.projectWorkers[0].resources;
    const engine = resources.find((resource) => resource.localId === "engine");
    const addon = resources.find((resource) => resource.localId === "addon");
    if (
      targets.has(key) ||
      (platform === "linux") !== (libc !== undefined) ||
      (platform === "win32" && architecture !== "x64") ||
      release.releaseId !== releaseId ||
      !engine ||
      !addon ||
      resources.some(
        (resource) =>
          resource.platforms[0] !== platform || resource.architectures[0] !== architecture,
      )
    ) {
      throw new Error("Invalid TraceDecay variant");
    }
    targets.add(key);
    return {
      platform,
      architecture,
      libc,
      minNapi: variant.minNapi,
      inventorySha256: variant.inventorySha256,
      releaseId,
      engine,
      addon,
    };
  });

  const match = eligible.find(
    ({ platform, architecture, libc, minNapi }) =>
      platform === host.platform &&
      architecture === host.architecture &&
      libc === host.libc &&
      minNapi <= host.napi,
  );
  if (!supportedHost(host) || !Number.isSafeInteger(host.napi) || !match) {
    throw new Error("No compatible TraceDecay variant");
  }
  return match;
}

export function resourceDirectory(
  inventoryJson: string,
  artifact: ReturnType<typeof selectArtifact>,
) {
  const inventory = decodeInventory(inventoryJson);
  if (
    inventory.releaseId !== artifact.releaseId ||
    inventory.platforms[0] !== artifact.platform ||
    inventory.architectures[0] !== artifact.architecture
  ) {
    throw new Error("Mismatched TraceDecay inventory");
  }

  const directory = inventory.targets.resources;
  const files = new Map(inventory.files.map((file) => [file.path.toLowerCase(), file]));
  if (files.size !== inventory.files.length) throw new Error("Duplicate inventory file");
  for (const resource of [artifact.engine, artifact.addon]) {
    const path = `${directory}/${resource.path}`;
    const file = files.get(path);
    if (file?.path !== path || file.size !== resource.size || file.sha256 !== resource.sha256) {
      throw new Error("Mismatched TraceDecay inventory pin");
    }
  }
  return directory;
}
