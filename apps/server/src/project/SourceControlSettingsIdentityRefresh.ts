import type { ServerSettings } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ServerSettingsService from "../serverSettings.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";

type Hosts = ServerSettings["sourceControlHosts"];

const changedKinds = (before: Hosts, after: Hosts): ReadonlySet<string> =>
  new Set(
    Object.keys({ ...before, ...after }).filter(
      (kind) => JSON.stringify(before[kind]) !== JSON.stringify(after[kind]),
    ),
  );

/**
 * A host's settings can decide which web server a remote is on, and clients build pull request
 * links from the published identity, so a change to them republishes the identities it affects.
 */
export const watch = Effect.gen(function* () {
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const enrichment = yield* ProjectEnrichmentService.ProjectEnrichmentService;
  const changes = yield* settings.subscribeChanges;
  let hosts = yield* settings.getSettings.pipe(
    Effect.map((current): Hosts => current.sourceControlHosts),
    Effect.orElseSucceed((): Hosts => ({})),
  );
  yield* changes.pipe(
    Stream.runForEach(({ sourceControlHosts }) => {
      const kinds = changedKinds(hosts, sourceControlHosts);
      hosts = sourceControlHosts;
      return kinds.size === 0 ? Effect.void : enrichment.refreshHostIdentities(kinds);
    }),
    Effect.forkScoped,
  );
});
