import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

export class ElectronTrayError extends Schema.TaggedError<ElectronTrayError>()(
  "ElectronTrayError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to create desktop system tray icon.";
  }
}

export interface ElectronTrayMenuItem {
  readonly label?: string;
  readonly type?: "separator";
  readonly enabled?: boolean;
  readonly click?: () => void;
}

export interface ElectronTrayConfig {
  readonly iconPath: string | undefined;
  readonly resizeForTaskbar: boolean;
  readonly tooltip: string;
  readonly menu: ReadonlyArray<ElectronTrayMenuItem>;
  readonly onClick: () => void;
}

export class ElectronTray extends Context.Service<
  ElectronTray,
  {
    readonly show: (config: ElectronTrayConfig) => Effect.Effect<void, ElectronTrayError>;
    readonly destroy: Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronTray") {}

/** @public */
export const make = Effect.sync(() => {
  let activeTray: Electron.Tray | null = null;

  const destroy = Effect.sync(() => {
    if (activeTray === null) return;
    const tray = activeTray;
    activeTray = null;
    try {
      if (!tray.isDestroyed()) tray.destroy();
    } catch {
      // Tray teardown during shutdown is best-effort.
    }
  });

  const show = (config: ElectronTrayConfig) =>
    Effect.try({
      try: () => {
        if (activeTray !== null && !activeTray.isDestroyed()) return;
        if (
          typeof Electron.Tray !== "function" ||
          typeof Electron.nativeImage?.createFromPath !== "function"
        ) {
          throw new Error("Electron Tray API is unavailable.");
        }
        const rawIcon = config.iconPath
          ? Electron.nativeImage.createFromPath(config.iconPath)
          : Electron.nativeImage.createEmpty();
        const icon =
          !rawIcon.isEmpty() && config.resizeForTaskbar
            ? rawIcon.resize({ width: 16, height: 16 })
            : rawIcon;
        const tray = new Electron.Tray(icon);
        try {
          tray.setToolTip(config.tooltip);
          if (typeof Electron.Menu?.buildFromTemplate === "function") {
            tray.setContextMenu(
              Electron.Menu.buildFromTemplate(
                config.menu.map((item) => ({
                  ...(item.type === undefined ? {} : { type: item.type }),
                  ...(item.label === undefined ? {} : { label: item.label }),
                  ...(item.enabled === undefined ? {} : { enabled: item.enabled }),
                  ...(item.click === undefined ? {} : { click: item.click }),
                })),
              ),
            );
          }
          tray.on("click", config.onClick);
        } catch (error) {
          if (!tray.isDestroyed()) {
            tray.destroy();
          }
          throw error;
        }
        activeTray = tray;
      },
      catch: (cause) => new ElectronTrayError({ cause }),
    });

  return ElectronTray.of({ show, destroy });
});

export const layer = Layer.effect(ElectronTray, make);
