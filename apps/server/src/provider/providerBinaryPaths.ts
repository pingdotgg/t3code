import type { ProviderInstanceConfigMap } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));

export const providerBinaryPaths = Effect.fn("providerBinaryPaths")(function* (
  entries: ProviderInstanceConfigMap,
) {
  const paths: string[] = [];
  const home = yield* HostProcess.HomeDirectory;
  for (const entry of Object.values(entries)) {
    if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) continue;
    const binary = expandHomePath(entry.config.binaryPath.trim(), home);
    paths.push(binary);
    const resolved = yield* resolveCommandPath(binary, {
      env: yield* mergeProviderInstanceEnvironment(entry.environment),
    });
    if (resolved && resolved !== binary) paths.push(resolved);
  }
  return paths;
});
