import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

export class ElectronTrayError extends Schema.TaggedError<ElectronTrayError>()(
  "ElectronTrayError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to create desktop system tray icon.";
  }
}

interface ElectronTrayConfig {
  readonly iconPath: string | undefined;
  readonly tooltip: string;
  readonly menu: ReadonlyArray<Electron.MenuItemConstructorOptions>;
  readonly onClick: () => void;
}

/** One tray icon at a time: `show` is a no-op while it exists. */
export class ElectronTray extends Context.Service<
  ElectronTray,
  {
    readonly show: (config: ElectronTrayConfig) => Effect.Effect<void, ElectronTrayError>;
    readonly destroy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronTray") {}

export const layer = Layer.sync(ElectronTray, () => {
  let tray: Electron.Tray | null = null;

  const destroy = () => {
    if (tray !== null && !tray.isDestroyed()) tray.destroy();
    tray = null;
  };

  const show = (config: ElectronTrayConfig) =>
    Effect.try({
      try: () => {
        if (tray !== null && !tray.isDestroyed()) return;
        if (!config.iconPath) throw new Error("Missing tray icon path");
        const icon = Electron.nativeImage.createFromPath(config.iconPath);
        if (icon.isEmpty()) throw new Error("Could not load tray icon");
        // An .ico carries its own tray size; a full-size PNG overflows the tray.
        tray = new Electron.Tray(
          config.iconPath.endsWith(".ico") ? icon : icon.resize({ width: 16, height: 16 }),
        );
        tray.setToolTip(config.tooltip);
        tray.setContextMenu(Electron.Menu.buildFromTemplate([...config.menu]));
        tray.on("click", config.onClick);
      },
      catch: (cause) => {
        destroy();
        return new ElectronTrayError({ cause });
      },
    });

  return ElectronTray.of({ show, destroy: Effect.sync(destroy) });
});
