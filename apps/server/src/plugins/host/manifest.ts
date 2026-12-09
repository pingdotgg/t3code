import { RefreshPluginManifest } from "@t3tools/contracts";
import { satisfiesSemverRange } from "@t3tools/shared/semver";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { ValidateManifestResult } from "../contracts.ts";

const decodePackage = Schema.decodeUnknownResult(
  Schema.Struct({
    refresh: RefreshPluginManifest,
    engines: Schema.Struct({ refresh: Schema.String.check(Schema.isNonEmpty()) }),
  }),
);

export const isPluginId = (id: string) => /^[a-z0-9][a-z0-9._-]*$/i.test(id);

export function isPackageRelativePath(value: string): boolean {
  const parts = value.replace(/^\.\//, "").split("/");
  return (
    !/[\\:\0?#]/.test(value) &&
    parts.every((part) => part.length > 0 && part !== "." && part !== "..")
  );
}

export function validateManifest(
  pkgJson: unknown,
  hostVersion: string,
  opts?: { readonly acceptRisk?: boolean },
): ValidateManifestResult {
  const decoded = decodePackage(pkgJson);
  if (Result.isFailure(decoded)) {
    return { ok: false, reason: `Invalid plugin manifest: ${decoded.failure.message}` };
  }

  const { refresh: manifest, engines } = decoded.success;
  if (!isPluginId(manifest.id)) {
    return { ok: false, reason: "Invalid refresh.id: expected a single plugin identifier." };
  }
  for (const entry of [manifest.server, manifest.client]) {
    if (entry !== undefined && !isPackageRelativePath(entry)) {
      return { ok: false, reason: "Plugin entry points must be relative to the package." };
    }
  }
  if (!opts?.acceptRisk && !satisfiesSemverRange(hostVersion, engines.refresh)) {
    return {
      ok: false,
      reason: `Incompatible Refresh host version ${hostVersion}; plugin requires ${engines.refresh}.`,
      incompatible: true,
    };
  }
  return { ok: true, manifest };
}
