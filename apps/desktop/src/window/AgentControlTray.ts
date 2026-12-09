import type { AgentControlActivity } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopBrowserHost from "../preview/DesktopBrowserHost.ts";

// Actions last milliseconds; the pill stays a moment so a burst of them does not flicker.
const LINGER = "3 seconds";

const describe = (target: AgentControlActivity["controlling"][number]) =>
  target.kind === "chrome" ? m(msg`Chrome: ${{ profile: target.name }}`) : target.name;

const isIdle = (activity: AgentControlActivity) =>
  activity.controlling.length === 0 && activity.approved.length === 0;

/**
 * Shows a menu-bar pill while agents act in Mac apps or Chrome, or hold an app or site approval. Its menu
 * names what they control and stops them. A status item never takes focus from the user's app.
 */
const run = Effect.gen(function* () {
  const host = yield* DesktopBrowserHost.DesktopBrowserHost;
  const assets = yield* DesktopAssets.DesktopAssets;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  // A violet pill with a white pointer; macOS shows it as is (not a template). The @2x file sits beside it.
  const pillPath = yield* assets
    .resolveResourcePath("agent-control-pill.png")
    .pipe(Effect.orElseSucceed(() => Option.none<string>()));
  let tray: Electron.Tray | undefined;
  let image: Electron.NativeImage | undefined;

  const hide = () => {
    tray?.destroy();
    tray = undefined;
  };

  const show = (activity: AgentControlActivity) => {
    image ??= Option.match(pillPath, {
      onNone: () => Electron.nativeImage.createEmpty(),
      onSome: (path) => Electron.nativeImage.createFromPath(path),
    });
    tray ??= new Electron.Tray(image);
    const controlling = activity.controlling.map(describe);
    tray.setToolTip(
      controlling.length > 0
        ? m(msg`Agents are controlling ${{ targets: controlling.join(", ") }}`)
        : m(msg`Agents may control ${{ apps: activity.approved.join(", ") }}`),
    );
    tray.setContextMenu(
      Electron.Menu.buildFromTemplate([
        ...(controlling.length > 0
          ? [
              { label: m(msg("Agents are controlling")), enabled: false },
              ...controlling.map((label) => ({ label, enabled: false })),
            ]
          : []),
        ...(activity.approved.length > 0
          ? [
              { label: m(msg("Allowed for this session")), enabled: false },
              ...activity.approved.map((label) => ({ label, enabled: false })),
            ]
          : []),
        { type: "separator" },
        { label: m(msg("Stop agents")), click: () => runFork(host.stopAgentControl) },
      ]),
    );
  };

  yield* host.agentControl.pipe(
    // A newer report cancels a pending hide.
    Stream.switchMap((activity) =>
      isIdle(activity)
        ? Stream.fromEffect(Effect.sleep(LINGER).pipe(Effect.as(activity)))
        : Stream.make(activity),
    ),
    Stream.runForEach((activity) =>
      Effect.sync(() => (isIdle(activity) ? hide() : show(activity))),
    ),
    Effect.ensuring(Effect.sync(hide)),
  );
});

export const layer = Layer.effectDiscard(run.pipe(Effect.forkScoped));
