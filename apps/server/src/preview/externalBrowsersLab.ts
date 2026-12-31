import { ExternalBrowsersDisabledError } from "@t3tools/contracts/externalBrowser";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

/** Whether Labs lets agents use the user's own browsers now. Unreadable settings count as off. */
export const externalBrowsersEnabled = ServerSettings.ServerSettingsService.pipe(
  Effect.flatMap((settings) => settings.getSettings),
  Effect.map((settings) => settings.externalBrowsersEnabled),
  Effect.orElseSucceed(() => false),
);

export const requireExternalBrowsers = externalBrowsersEnabled.pipe(
  Effect.filterOrFail(
    (enabled) => enabled,
    () => new ExternalBrowsersDisabledError(),
  ),
  Effect.asVoid,
);

/** The switch now, then each time it is turned. */
export const externalBrowsersEnabledChanges = Stream.unwrap(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const changes = yield* settings.subscribeChanges;
    return Stream.concat(
      Stream.fromEffect(externalBrowsersEnabled),
      Stream.map(changes, (next) => next.externalBrowsersEnabled),
    ).pipe(Stream.changes);
  }),
);
