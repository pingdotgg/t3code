import { DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as DesktopUpdateMarker from "../desktopUpdate/DesktopUpdateMarker.ts";
import { UpdateRestartWindow } from "../scheduledTasks/ScheduledTaskService.ts";

/** Longer than the launcher's trial timeout; an older marker belongs to some earlier restart. */
const MAX_UPDATE_RESTART = Duration.hours(1);

/**
 * Read at boot, before the desktop releases its update marker: the marker says when the old
 * server handed off, so the gap until now was an update restart.
 */
export const layer = Layer.effect(
  UpdateRestartWindow,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const toMs = yield* Clock.currentTimeMillis;
    const startedAt = yield* DesktopUpdateMarker.readStartedAt(
      path.join(config.baseDir, "runtime", DESKTOP_UPDATE_IN_PROGRESS_MARKER_FILE),
    );
    if (Option.isNone(startedAt)) return undefined;
    const fromMs = startedAt.value;
    if (fromMs > toMs || toMs - fromMs > Duration.toMillis(MAX_UPDATE_RESTART)) return undefined;
    return { fromMs, toMs };
  }).pipe(Effect.orElseSucceed(() => undefined)),
);
