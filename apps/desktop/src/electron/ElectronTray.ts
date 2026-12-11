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

export interface ElectronTrayConfig {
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

/** @public */
export const make = Effect.sync(() => {
  let tray: Electron.Tray | null = null;

  const destroy = Effect.sync(() => {
    if (tray !== null && !tray.isDestroyed()) tray.destroy();
    tray = null;
  });

  const show = (config: ElectronTrayConfig) =>
    Effect.try({
      try: () => {
        if (tray !== null && !tray.isDestroyed()) return;
        const icon =
          config.iconPath === undefined
            ? Electron.nativeImage.createEmpty()
            : Electron.nativeImage.createFromPath(config.iconPath);
        // An .ico carries its own tray size; a full-size PNG overflows the tray.
        const next = new Electron.Tray(
          icon.isEmpty() || config.iconPath?.endsWith(".ico")
            ? icon
            : icon.resize({ width: 16, height: 16 }),
        );
        next.setToolTip(config.tooltip);
        next.setContextMenu(Electron.Menu.buildFromTemplate([...config.menu]));
        next.on("click", config.onClick);
        tray = next;
      },
      catch: (cause) => new ElectronTrayError({ cause }),
    });

  return ElectronTray.of({ show, destroy });
});

export const layer = Layer.effect(ElectronTray, make);
