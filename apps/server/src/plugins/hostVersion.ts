import * as Context from "effect/Context";
import * as Layer from "effect/Layer";

export const DEFAULT_REFRESH_HOST_VERSION = "0.1.0";
export const REFRESH_HOST_VERSION_ENV = "REFRESH_HOST_VERSION";

export interface ResolveRefreshHostVersionOptions {
  readonly override?: string | undefined;
  readonly env?: Record<string, string | undefined>;
}

export function resolveRefreshHostVersion(options: ResolveRefreshHostVersionOptions = {}): string {
  const override = options.override?.trim();
  if (override !== undefined && override.length > 0) {
    return override;
  }
  const envValue = (options.env ?? process.env)[REFRESH_HOST_VERSION_ENV]?.trim();
  if (envValue !== undefined && envValue.length > 0) {
    return envValue;
  }
  return DEFAULT_REFRESH_HOST_VERSION;
}

export class RefreshHostVersion extends Context.Service<
  RefreshHostVersion,
  { readonly version: string }
>()("t3/plugins/hostVersion/RefreshHostVersion") {}

export const layer = (version: string) =>
  Layer.succeed(RefreshHostVersion, RefreshHostVersion.of({ version }));

export const layerDefault = Layer.sync(RefreshHostVersion, () =>
  RefreshHostVersion.of({ version: resolveRefreshHostVersion() }),
);
