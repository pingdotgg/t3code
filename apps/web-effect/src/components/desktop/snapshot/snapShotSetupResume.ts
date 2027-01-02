import * as Router from "effect/ui/Router";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { storedString } from "../../../lib/storage.ts";
import { AppRoute } from "../../../routes.ts";
import * as SnapShots from "../../../services/desktop/SnapShots.ts";

// apps/web's lib/snapShotSetupResume.ts, under its key and values: macOS can quit the app from a
// permission prompt, so setup notes whether capture was on before it, and the next startup
// reopens setup at Access until the user closes it.
const storedSetupResume = storedString(
  "t3code:snap-shot-setup-resume:v1",
  Schema.Literals(["enabled", "disabled"]),
);

/** Whether capture was on before the setup that was interrupted, or null when none was. */
export const readSnapShotSetupResume = (): boolean | null =>
  Option.match(storedSetupResume.read(), {
    onNone: () => null,
    onSome: (value) => value === "enabled",
  });

export const saveSnapShotSetupResume = (wasEnabled: boolean): void =>
  storedSetupResume.write(wasEnabled ? "enabled" : "disabled");

/** A silent Command that forgets the interrupted setup. */
export const clearSnapShotSetupResume = () => storedSetupResume.clear();

/**
 * apps/web's root `beforeLoad`: a signed-in desktop app with an interrupted setup starts on
 * SnapShot settings, which reopens it. The auth check builds it and runs it once per startup.
 */
export const makeReopenInterruptedSnapShotSetup = Effect.gen(function* () {
  const snapShots = yield* Effect.serviceOption(SnapShots.SnapShots);
  const router = yield* Router.Router;
  return Effect.gen(function* () {
    if (Option.isNone(snapShots) || !snapShots.value.available) return;
    if (readSnapShotSetupResume() === null) return;
    const route = yield* Router.currentRoute(AppRoute).pipe(
      Effect.provideService(Router.Router, router),
    );
    if (route._tag === "SettingsSection" && route.params.section === "snap-shot") return;
    yield* router.replace(
      AppRoute.SettingsSection({ params: { section: "snap-shot" }, search: {} }),
    );
  });
});
