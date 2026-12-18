import { ProviderDriverKind } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { Identifier, LocalId, PluginId } from "./identifier.ts";
import { ProviderPreparationDeclaration } from "./providerPreparation.ts";

export const PROVIDER_PLUGIN_API_VERSION = "1";
export const BUILT_IN_PROVIDER_PLUGIN_ID = "t3/builtin";

const Order = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Title = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed(), Schema.isMaxLength(80));
const Description = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.isMaxLength(280),
);
const Artifact = Schema.Struct({
  entry: Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed()),
  expose: Schema.String.check(Schema.isPattern(/^\.\/[a-zA-Z0-9][a-zA-Z0-9_./-]*$/)),
});

export const ProviderOwnership = Schema.Struct({
  pluginId: PluginId,
  localId: LocalId,
  driverKind: ProviderDriverKind,
  /**
   * Config fields the driver's schema marks as secrets. Persisted with the owner so a secret saved
   * while the plugin cannot load is still classified as one, never stored as plain text.
   */
  secretFields: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type ProviderOwnership = typeof ProviderOwnership.Type;

const ProviderReleaseMetadata = Schema.Struct({
  format: Schema.Literals([1, 2]),
  pluginId: PluginId,
  releaseId: Identifier,
  hostApiVersion: Identifier,
  effectVersion: Identifier,
  title: Schema.optionalKey(Title),
  description: Schema.optionalKey(Description),
  providers: Schema.Array(
    Schema.Struct({
      localId: LocalId,
      driverKind: ProviderDriverKind,
      driverOrder: Order,
      usageOrder: Schema.optionalKey(Order),
    }),
  ),
  preparations: Schema.optionalKey(
    Schema.NonEmptyArray(ProviderPreparationDeclaration).check(Schema.isMaxLength(32)),
  ),
});
type ProviderReleaseMetadata = typeof ProviderReleaseMetadata.Type;

const validContribution = Schema.makeFilter(
  (release: ProviderReleaseMetadata) =>
    (release.format >= 2 || release.preparations === undefined) &&
    (release.providers.length > 0 || (release.preparations?.length ?? 0) > 0),
  { message: "Provider preparations require format 2 and releases must contribute a capability." },
);

export const BrowserProviderRelease = Schema.Struct({
  ...ProviderReleaseMetadata.fields,
  artifacts: Schema.Struct({ web: Artifact }),
}).check(validContribution);
export type BrowserProviderRelease = typeof BrowserProviderRelease.Type;

export const ProviderPluginRelease = Schema.Struct({
  ...ProviderReleaseMetadata.fields,
  artifacts: Schema.Struct({ node: Artifact, web: Artifact }),
}).check(validContribution);
export type ProviderPluginRelease = typeof ProviderPluginRelease.Type;

export const ProviderPluginSelection = Schema.Struct({
  format: Schema.Literal(1),
  plugins: Schema.Array(
    Schema.Struct({
      enabled: Schema.Boolean,
      release: ProviderPluginRelease,
    }),
  ),
});
export type ProviderPluginSelection = typeof ProviderPluginSelection.Type;

export const decodeProviderPluginSelection = Schema.decodeUnknownSync(ProviderPluginSelection);

type ProviderCatalog = {
  readonly format: 1 | 2;
  readonly plugins: ReadonlyArray<{
    readonly enabled: boolean;
    readonly release: ProviderReleaseMetadata;
  }>;
};

/** Every driver kind the selection reserves, whether or not its artifact is enabled or available. */
export function contributedDriverKinds(
  selection: ProviderCatalog,
): ReadonlyArray<ProviderDriverKind> {
  return [
    ...new Set(
      selection.plugins.flatMap(({ release }) =>
        release.providers.map(({ driverKind }) => driverKind),
      ),
    ),
  ];
}

/**
 * A manifest URL a host may load executable code from. Plain HTTP is allowed only on this
 * machine's loopback interface; anywhere else, anyone on the network path could replace the code.
 */
export function validateManifestUrl(
  entry: string,
  options: { readonly allowOrigins?: ReadonlyArray<string> } = {},
): void {
  const url = new URL(entry);
  const loopback =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  const allowedOrigin = options.allowOrigins?.includes(url.origin) ?? false;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback) && !allowedOrigin) {
    throw new Error("Plugin manifests must use HTTPS, or HTTP on loopback.");
  }
  if (url.username || url.password) {
    throw new Error("Plugin manifest URLs cannot contain credentials.");
  }
}

const unsafeRemoteUrlCharacters = /[\s\p{Cc}\\#]|%(?![\da-f]{2})/iu;
const remoteUrlAuthority = /^https?:\/\/[^/?#@]+(?:[/?]|$)/i;
const remoteCspOrigin = /^https?:\/\/(?:\[[\da-f:]+\]|[a-z\d-]+(?:\.[a-z\d-]+)*)(?::\d+)?$/;

export function validateRemoteProviderUrl(value: string): string {
  const url = URL.parse(value);
  if (
    !url ||
    unsafeRemoteUrlCharacters.test(value) ||
    !remoteUrlAuthority.test(value) ||
    !remoteCspOrigin.test(url.origin)
  ) {
    throw new Error("Invalid remote provider URL.");
  }
  validateManifestUrl(url.href);
  return url.href;
}

const decodeRemoteRelease = Schema.decodeUnknownOption(ProviderPluginRelease, {
  onExcessProperty: "error",
});

export function resolveRemoteProviderRelease(
  input: unknown,
  source: string,
): ProviderPluginRelease {
  const base = new URL(validateRemoteProviderUrl(source));
  const release = Option.getOrThrowWith(
    decodeRemoteRelease(input),
    () => new Error("Invalid provider release descriptor."),
  );
  const resolveEntry = (entry: string) => {
    if (unsafeRemoteUrlCharacters.test(entry))
      throw new Error("Invalid remote provider entry URL.");
    if (/^[a-z][a-z\d+.-]*:/i.test(entry)) return validateRemoteProviderUrl(entry);
    if (entry.startsWith("//")) return validateRemoteProviderUrl(`${base.protocol}${entry}`);
    return validateRemoteProviderUrl(new URL(entry, base).href);
  };

  return {
    ...release,
    artifacts: {
      node: { ...release.artifacts.node, entry: resolveEntry(release.artifacts.node.entry) },
      web: { ...release.artifacts.web, entry: resolveEntry(release.artifacts.web.entry) },
    },
  };
}

export interface ProviderHostCompatibility {
  readonly hostApiVersion: string;
  readonly effectVersion: string;
}

export function validateProviderReleaseCompatibility(
  release: ProviderReleaseMetadata,
  host: ProviderHostCompatibility,
): void {
  if (release.hostApiVersion !== host.hostApiVersion) {
    throw new Error(`Plugin '${release.pluginId}' requires a different provider API version.`);
  }
  if (release.effectVersion !== host.effectVersion) {
    throw new Error(`Plugin '${release.pluginId}' requires a different Effect version.`);
  }
}

const ownershipKey = (owner: Pick<ProviderOwnership, "pluginId" | "localId">) =>
  JSON.stringify([owner.pluginId, owner.localId]);

export function planProviderOwnership(
  selection: ProviderCatalog,
  retainedOwners: ReadonlyArray<ProviderOwnership>,
  builtInDriverKinds: ReadonlyArray<ProviderDriverKind>,
): ReadonlyArray<ProviderOwnership> {
  const byDriver = new Map<ProviderDriverKind, ProviderOwnership>();
  const byOwner = new Map<string, ProviderOwnership>();
  const register = (owner: ProviderOwnership) => {
    const key = ownershipKey(owner);
    const previousOwner = byOwner.get(key);
    if (previousOwner && previousOwner.driverKind !== owner.driverKind) {
      throw new Error(`Provider '${owner.pluginId}/${owner.localId}' cannot change its driver ID.`);
    }
    const previousDriver = byDriver.get(owner.driverKind);
    if (previousDriver && ownershipKey(previousDriver) !== key) {
      throw new Error(`Provider driver '${owner.driverKind}' is already owned by another plugin.`);
    }
    const retained =
      previousOwner && owner.secretFields === undefined
        ? previousOwner
        : Object.freeze({ ...owner });
    byOwner.set(key, retained);
    byDriver.set(owner.driverKind, retained);
  };

  const builtInIds = new Set<ProviderDriverKind>();
  for (const driverKind of builtInDriverKinds) {
    if (builtInIds.has(driverKind)) {
      throw new Error(`Built-in provider driver '${driverKind}' is defined more than once.`);
    }
    builtInIds.add(driverKind);
    register({ pluginId: BUILT_IN_PROVIDER_PLUGIN_ID, localId: driverKind, driverKind });
  }

  const retainedKeys = new Set<string>();
  for (const owner of retainedOwners) {
    const key = ownershipKey(owner);
    if (retainedKeys.has(key)) {
      throw new Error(`Retained provider '${owner.pluginId}/${owner.localId}' is duplicated.`);
    }
    retainedKeys.add(key);
    register(owner);
  }

  const pluginIds = new Set<string>();
  for (const { release } of selection.plugins) {
    if (pluginIds.has(release.pluginId)) {
      throw new Error(`Plugin '${release.pluginId}' has more than one selected release.`);
    }
    pluginIds.add(release.pluginId);
    const preparationIds = new Set<string>();
    const preparationDrivers = new Set<ProviderDriverKind>();
    for (const preparation of release.preparations ?? []) {
      if (
        release.pluginId === BUILT_IN_PROVIDER_PLUGIN_ID ||
        preparationIds.has(preparation.localId) ||
        preparation.driverKinds.some((kind) => preparationDrivers.has(kind)) ||
        new Set(preparation.driverKinds).size !== preparation.driverKinds.length ||
        new Set(preparation.configFields).size !== preparation.configFields.length ||
        new Set(preparation.environmentNames).size !== preparation.environmentNames.length
      ) {
        throw new Error(
          "Provider preparation declarations must have unique identities and fields.",
        );
      }
      preparationIds.add(preparation.localId);
      for (const kind of preparation.driverKinds) preparationDrivers.add(kind);
    }
    const localIds = new Set<string>();
    const driverIds = new Set<ProviderDriverKind>();
    for (const provider of release.providers) {
      if (localIds.has(provider.localId) || driverIds.has(provider.driverKind)) {
        throw new Error(`Plugin '${release.pluginId}' declares a provider more than once.`);
      }
      localIds.add(provider.localId);
      driverIds.add(provider.driverKind);
      if (
        release.pluginId === BUILT_IN_PROVIDER_PLUGIN_ID &&
        (!builtInIds.has(provider.driverKind) || provider.localId !== provider.driverKind)
      ) {
        throw new Error("The built-in provider namespace is reserved for existing host drivers.");
      }
      // Disabled releases reserve stored account IDs so another plugin cannot adopt their data.
      register({
        pluginId: release.pluginId,
        localId: provider.localId,
        driverKind: provider.driverKind,
      });
    }
  }

  return Object.freeze(Array.from(byOwner.values()));
}

export type ProviderPluginTarget = "node" | "web";

export interface ProviderPluginIdentity {
  readonly pluginId: string;
  readonly releaseId: string;
  readonly hostApiVersion: string;
}

const RemoteModuleIdentity = Schema.Struct({
  providerPlugin: Schema.Struct({
    pluginId: PluginId,
    releaseId: Identifier,
    hostApiVersion: Identifier,
    target: Schema.Literals(["node", "web"]),
    providers: Schema.Array(
      Schema.Struct({
        localId: LocalId,
        driverKind: ProviderDriverKind,
        driver: Schema.optionalKey(Schema.Unknown),
        client: Schema.optionalKey(Schema.Unknown),
      }),
    ),
  }),
});
const decodeRemoteModuleIdentity = Schema.decodeUnknownSync(RemoteModuleIdentity);
const decodeImplementationIdentity = Schema.decodeUnknownSync(
  Schema.Struct({ driverKind: ProviderDriverKind }),
);

export function validateProviderPluginIdentity(
  remoteModule: unknown,
  release: ProviderReleaseMetadata,
  target: ProviderPluginTarget,
): void {
  const { providerPlugin } = decodeRemoteModuleIdentity(remoteModule);
  if (
    providerPlugin.pluginId !== release.pluginId ||
    providerPlugin.releaseId !== release.releaseId ||
    providerPlugin.hostApiVersion !== release.hostApiVersion ||
    providerPlugin.target !== target
  ) {
    throw new Error(`Plugin '${release.pluginId}' exported a different release or target.`);
  }
  const expected = new Map(release.providers.map((provider) => [provider.localId, provider]));
  if (providerPlugin.providers.length !== expected.size) {
    throw new Error(`Plugin '${release.pluginId}' exported a different provider catalog.`);
  }
  const seen = new Set<string>();
  for (const provider of providerPlugin.providers) {
    const declaration = expected.get(provider.localId);
    if (
      seen.has(provider.localId) ||
      !declaration ||
      declaration.driverKind !== provider.driverKind
    ) {
      throw new Error(`Plugin '${release.pluginId}' exported an undeclared or duplicate provider.`);
    }
    seen.add(provider.localId);
    const implementation = decodeImplementationIdentity(
      target === "node" ? provider.driver : provider.client,
    );
    if (implementation.driverKind !== provider.driverKind) {
      throw new Error(`Plugin '${release.pluginId}' exported a provider with another driver ID.`);
    }
  }
}
