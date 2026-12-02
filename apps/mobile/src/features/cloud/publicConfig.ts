import Constants from "expo-constants";
import { resolveConfiguredRelayUrl } from "@t3tools/shared/relayUrl";

export interface CloudPublicConfig {
  readonly relay: {
    readonly url: string | null;
  };
  readonly observability: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

type UntrustedSection<T> = {
  readonly [Key in keyof T]?: unknown;
};

type ExpoExtra =
  | ({
      readonly [Section in keyof CloudPublicConfig]?: UntrustedSection<CloudPublicConfig[Section]>;
    } & {
      readonly appVariant?: unknown;
    })
  | undefined;

type ExpoSchemeConfig =
  | {
      readonly scheme?: string | readonly string[] | undefined;
      readonly extra?: { readonly appVariant?: unknown } | undefined;
    }
  | null
  | undefined;

function trimNonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeSecureUrl(value: unknown): string | null {
  const raw = trimNonEmpty(value);
  if (raw === null) {
    return null;
  }
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

export function resolveCloudPublicConfig(extra: ExpoExtra = Constants.expoConfig?.extra) {
  return {
    relay: {
      url:
        extra?.relay?.url === null
          ? null
          : resolveConfiguredRelayUrl(
              typeof extra?.relay?.url === "string" ? extra.relay.url : undefined,
            ),
    },
    observability: {
      tracesUrl: normalizeSecureUrl(extra?.observability?.tracesUrl),
      tracesDataset: trimNonEmpty(extra?.observability?.tracesDataset),
      tracesToken: trimNonEmpty(extra?.observability?.tracesToken),
    },
  } satisfies CloudPublicConfig;
}

export function hasCloudPublicConfig(): boolean {
  return Boolean(resolveCloudPublicConfig().relay.url);
}

export function resolveCloudUrlScheme(expoConfig: ExpoSchemeConfig = Constants.expoConfig): string {
  const scheme = expoConfig?.scheme;
  if (Array.isArray(scheme)) {
    const configured = scheme.find((entry) => typeof entry === "string" && entry.trim().length > 0);
    if (configured) {
      return configured.trim();
    }
  } else if (typeof scheme === "string" && scheme.trim().length > 0) {
    return scheme.trim();
  }

  switch (expoConfig?.extra?.appVariant) {
    case "development":
      return "t3code-dev";
    case "preview":
      return "t3code-preview";
    default:
      return "t3code";
  }
}

export function resolveCloudRedirectUri(
  expoConfig: ExpoSchemeConfig = Constants.expoConfig,
): string {
  return `${resolveCloudUrlScheme(expoConfig)}://auth/callback`;
}

type Configured<T> = {
  readonly [Key in keyof T]: NonNullable<T[Key]>;
};

type TracingPublicConfig = Omit<CloudPublicConfig, "observability"> & {
  readonly observability: Configured<CloudPublicConfig["observability"]>;
};

export function hasTracingPublicConfig(
  config: CloudPublicConfig = resolveCloudPublicConfig(),
): config is TracingPublicConfig {
  return Boolean(
    config.observability.tracesUrl &&
    config.observability.tracesDataset &&
    config.observability.tracesToken,
  );
}
