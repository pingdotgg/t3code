import { assert, it } from "@effect/vitest";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";

import * as ServerSettings from "../serverSettings.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as SourceControlSettingsIdentityRefresh from "./SourceControlSettingsIdentityRefresh.ts";

const WEB_URL = "https://bitbucket.acme.test:7990/projects/WEB/repos/shop";
const PROVIDERS: Record<string, string> = {
  "/recognized": "bitbucket-data-center",
  "/unknown": "unknown",
  "/github": "github",
};

it.effect("publishes the identities a saved source control server places, and no others", () => {
  let saved = false;
  const refreshed: Array<string> = [];
  const cached = new Map<string, RepositoryIdentity>();
  // Like the real resolver, keeps an identity until it is asked to refresh.
  const layerMetadata = Layer.merge(
    Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
      resolve: (workspaceRoot, options) =>
        Effect.sync(() => {
          if (options?.refresh) {
            refreshed.push(workspaceRoot);
            cached.delete(workspaceRoot);
          }
          const identity: RepositoryIdentity = cached.get(workspaceRoot) ?? {
            canonicalKey: `bitbucket.acme.test${workspaceRoot}`,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "ssh://git@bitbucket.acme.test:7999/web/shop.git",
            },
            provider: SourceControlProviderKind.make(PROVIDERS[workspaceRoot]!),
            ...(saved ? { webUrl: WEB_URL } : {}),
          };
          cached.set(workspaceRoot, identity);
          return identity;
        }),
    }),
    Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
      invalidate: () => Effect.void,
      resolvePath: () => Effect.succeed(null),
    }),
  );

  return Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
    yield* Effect.forEach(Object.keys(PROVIDERS), enrichment.readRepositoryIdentity);
    yield* SourceControlSettingsIdentityRefresh.watch;
    const changes = yield* enrichment.subscribeChanges;

    saved = true;
    yield* settings.updateSettings({
      sourceControlHosts: {
        "bitbucket-data-center": { serverUrl: "https://bitbucket.acme.test:7990" },
      },
    });

    const published = [yield* PubSub.take(changes), yield* PubSub.take(changes)];
    assert.deepStrictEqual(
      published
        .map((change) => [change.workspaceRoot, change.enrichment.repositoryIdentity?.webUrl])
        .toSorted(),
      [
        ["/recognized", WEB_URL],
        ["/unknown", WEB_URL],
      ],
    );
    assert.deepStrictEqual(refreshed.toSorted(), ["/recognized", "/unknown"]);
  }).pipe(
    Effect.provide(
      ProjectEnrichmentService.layer.pipe(
        Layer.provide(layerMetadata),
        Layer.provideMerge(ServerSettings.layerTest()),
      ),
    ),
  );
});
