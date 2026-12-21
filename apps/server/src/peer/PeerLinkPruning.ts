/**
 * Unlinks sandboxes unused for longer than `sandboxLinkRetentionDays`: once the server is up,
 * then hourly and when the setting changes. Stale links pile up as sandboxes come and go.
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerLinks from "./PeerLinks.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const links = yield* PeerLinks.PeerLinks;
    const settings = yield* ServerSettings.ServerSettingsService;
    if (links.disabled !== undefined) return;

    const prune = settings.getSettings.pipe(
      Effect.flatMap(({ sandboxLinkRetentionDays }) =>
        sandboxLinkRetentionDays === null
          ? Effect.void
          : links.pruneStaleSandboxLinks(sandboxLinkRetentionDays),
      ),
      Effect.catchCause((cause) => Effect.logWarning("Could not unlink old sandboxes", { cause })),
    );

    const changes = yield* settings.subscribeChanges;
    let retentionDays = yield* settings.getSettings.pipe(
      Effect.map((current) => current.sandboxLinkRetentionDays),
      Effect.orElseSucceed(() => null),
    );
    yield* forkParked(prune.pipe(Effect.repeat(Schedule.spaced(Duration.hours(1)))));
    yield* forkParked(
      changes.pipe(
        Stream.runForEach((current) => {
          if (current.sandboxLinkRetentionDays === retentionDays) return Effect.void;
          retentionDays = current.sandboxLinkRetentionDays;
          return prune;
        }),
      ),
    );
  }),
);
