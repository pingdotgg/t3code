import * as Effect from "effect/Effect";
import * as Electron from "electron";

import * as DesktopAssets from "../app/DesktopAssets.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";

export const make = Effect.fn("AlternateDockIcon.make")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const dock = Electron.app.dock;
  if (!dock || environment.platform !== "darwin") return () => undefined;

  let enabled = false;
  let applied: "light" | "dark" | undefined;
  const update = () => {
    const appearance = Electron.nativeTheme.shouldUseDarkColors ? "dark" : "light";
    if (applied === appearance) return;
    const folder = environment.isPackaged ? "prod-resources" : "resources";
    const path = environment.path.join(
      environment.dirname,
      "..",
      folder,
      "dock",
      `${appearance}.png`,
    );
    const image = Electron.nativeImage.createFromPath(path);
    if (image.isEmpty()) return;
    dock.setIcon(image);
    applied = appearance;
  };

  const configure = (next: boolean) => {
    if (enabled === next) return;
    enabled = next;
    if (enabled) {
      Electron.nativeTheme.on("updated", update);
      update();
    } else {
      Electron.nativeTheme.removeListener("updated", update);
      if (!applied) return;
      // An empty native image restores the macOS bundle or Finder override. Dev runs inside Electron.
      const original = DesktopAssets.resolveSourceTreeIconPath(environment, "png");
      dock.setIcon(original ?? Electron.nativeImage.createEmpty());
      applied = undefined;
    }
  };
  yield* Effect.addFinalizer(() => Effect.sync(() => configure(false)));
  return configure;
});
