import { SourceControlProviderError } from "@t3tools/contracts";
import {
  Manifest,
  decodeReview,
  encodeRequest,
} from "@t3tools/source-control-core/shared/pluginProtocol";
import {
  UNKNOWN_SOURCE_CONTROL_CLIENT,
  parseGitRemoteHost,
} from "@t3tools/source-control-core/shared/definition";
import { defineSourceControlDriver } from "@t3tools/source-control-core/server/driver";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  sourceBranch,
  repositoryPathFromRemoteUrl,
} from "@t3tools/source-control-core/server/SourceControlProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { unsupportedProvider } from "./unsupportedProvider.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

function installedDriver(manifest: typeof Manifest.Type, directory: string, entry: string) {
  const { id: kind, label, hosts } = manifest;
  const definition = { ...UNKNOWN_SOURCE_CONTROL_CLIENT, kind, label };
  return defineSourceControlDriver({
    kind,
    definition,
    make: Effect.gen(function* () {
      const host = yield* SourceControlHost.SourceControlHost;
      return {
        sourceControl: {
          ...unsupportedProvider(kind),
          reviewLookupOnly: true as const,
          listChangeRequests: Effect.fn("SourceControlPlugin.lookup")(function* (input) {
            const remote = input.context && parseGitRemoteHost(input.context.remoteUrl);
            if (!remote || !hosts.includes(remote.host)) return [];
            const branch = sourceBranch(input);
            const repository = repositoryPathFromRemoteUrl(remote.remoteUrl);
            if (!repository) return [];
            const commit = yield* host.git
              .resolveCommit({ cwd: input.cwd, revision: `refs/heads/${branch}` })
              .pipe(Effect.option);
            if (Option.isNone(commit)) return [];
            const sha = commit.value.commitSha;
            const review = yield* host.process
              .run({
                operation: "source-control.plugin.lookup",
                cwd: directory,
                command: process.execPath,
                args: [entry],
                env: { ELECTRON_RUN_AS_NODE: "1" },
                stdin: encodeRequest({
                  apiVersion: 1,
                  operation: "lookupReview",
                  host: remote.host,
                  repository,
                  branch,
                  commit: sha,
                }),
                timeoutMs: 10_000,
                outputMode: "error",
                maxOutputBytes: 64 * 1024,
              })
              .pipe(
                Effect.flatMap(({ stdout }) => decodeReview(stdout)),
                Effect.mapError(
                  (cause) =>
                    new SourceControlProviderError({
                      cause,
                      provider: kind,
                      cwd: input.cwd,
                      operation: "lookupReview",
                      detail: "The installed plugin could not look up this review.",
                    }),
                ),
              );
            if (!review || (input.state !== "all" && input.state !== review.state)) return [];
            return [
              {
                provider: kind,
                number: review.number,
                title: review.title,
                url: review.url,
                state: review.state,
                baseRefName: review.baseBranch,
                headRefName: branch,
                headSha: sha,
                updatedAt: Option.none(),
              },
            ];
          }),
        },
        pullRequests: null,
        discovery: { type: "plugin" as const, kind, label, installHint: label, hosts },
      };
    }),
  });
}

export const readInstalledPlugins = Effect.fn("SourceControlPlugins.read")(function* (
  baseDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(baseDir, "plugins", "source-control");
  const entries = yield* fs
    .readDirectory(root)
    .pipe(
      Effect.catch((e) =>
        e.reason._tag === "NotFound"
          ? Effect.succeed([])
          : Effect.logWarning("Cannot read source control plugins directory").pipe(Effect.as([])),
      ),
    );
  const claimed = new Set<string>();
  const plugins = [];
  for (const name of entries.toSorted()) {
    const dir = path.join(root, name);
    const plugin = yield* Effect.gen(function* () {
      const manifest = yield* fs
        .readFileString(path.join(dir, "plugin.json"))
        .pipe(Effect.flatMap(Schema.decodeEffect(Manifest)));
      const entry = path.join(dir, "index.mjs");
      if (
        manifest.id !== name ||
        name === "unknown" ||
        sourceControlDefinitions.find(manifest.id) ||
        manifest.hosts.some(
          (host) =>
            claimed.has(host) ||
            sourceControlDefinitions.recognizeRemote(`https://${host}/`)?.kind !== "unknown",
        ) ||
        (yield* fs.stat(entry)).type !== "File"
      ) {
        return yield* Effect.fail("Invalid source control plugin registration" as const);
      }
      return { manifest, driver: installedDriver(manifest, dir, entry) };
    }).pipe(
      Effect.tapError(() =>
        Effect.logWarning("Skipping invalid source control plugin", { directory: name }),
      ),
      Effect.option,
    );
    if (Option.isSome(plugin)) {
      const { manifest, driver } = plugin.value;
      for (const host of manifest.hosts) claimed.add(host);
      plugins.push({ kind: manifest.id, load: () => Promise.resolve({ driver }) });
    }
  }
  return plugins;
});
