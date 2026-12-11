import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServiceLauncherClient from "../cloud/serviceLauncherClient.ts";
import * as ServerConfig from "../config.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { UpdateRestartWindow } from "../scheduledTasks/ScheduledTaskService.ts";

/**
 * Read at boot, before the desktop releases its update marker: the marker says when the old
 * server handed off, so the gap until now was an update restart. A lapsed marker, or one a
 * service left behind after its launcher recorded the outcome (a later crash restart sees the
 * outcome, the update's own trial does not), belongs to an earlier restart.
 */
export const layer = Layer.effect(
  UpdateRestartWindow,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
    const path = yield* Path.Path;
    const toMs = yield* Clock.currentTimeMillis;
    if (launcher.lastOutcome !== undefined) return undefined;
    const marker = yield* DesktopUpdateMarker.read(
      path.join(config.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
    );
    if (Option.isNone(marker)) return undefined;
    const { startedAt: fromMs, expiresAt } = marker.value;
    if (fromMs > toMs || toMs > expiresAt) return undefined;
    return { fromMs, toMs };
  }).pipe(Effect.orElseSucceed(() => undefined)),
);
