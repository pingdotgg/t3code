import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

export interface ElectronMenuPosition {
  readonly x: number;
  readonly y: number;
}

export interface ElectronMenuContextInput {
  readonly window: Electron.BrowserWindow;
  readonly items: readonly ContextMenuItem[];
  readonly position: Option.Option<ElectronMenuPosition>;
  readonly source: Option.Option<ContextMenuSource>;
}

export interface ElectronMenuTemplateInput {
  readonly window: Electron.BrowserWindow;
  readonly template: readonly Electron.MenuItemConstructorOptions[];
  readonly frame?: Electron.WebFrameMain;
  readonly source: Option.Option<NonNullable<Electron.PopupOptions["sourceType"]>>;
}

const ElectronMenuOperation = Schema.Literals([
  "set-application-menu",
  "popup-template",
  "show-context-menu",
]);

export class ElectronMenuOperationError extends Schema.TaggedError<ElectronMenuOperationError>()(
  "ElectronMenuOperationError",
  {
    operation: ElectronMenuOperation,
    platform: Schema.String,
    windowId: Schema.NullOr(Schema.Number),
    itemCount: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const window = this.windowId === null ? "" : ` for window ${this.windowId}`;
    return `Electron menu operation ${JSON.stringify(this.operation)} failed${window} with ${this.itemCount} items on ${this.platform}.`;
  }
}

export class ElectronMenu extends Context.Service<
  ElectronMenu,
  {
    readonly setApplicationMenu: (
      template: readonly Electron.MenuItemConstructorOptions[],
    ) => Effect.Effect<void>;
    readonly pasteAndMatchStyle: Effect.Effect<void>;
    readonly showContextMenu: (
      input: ElectronMenuContextInput,
    ) => Effect.Effect<Option.Option<string>>;
    readonly popupTemplate: (input: ElectronMenuTemplateInput) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/electron/ElectronMenu") {}

function normalizeContextMenuItems(source: readonly ContextMenuItem[]): ContextMenuItem[] {
  const normalizedItems: ContextMenuItem[] = [];

  for (const sourceItem of source) {
    if (typeof sourceItem.id !== "string" || typeof sourceItem.label !== "string") {
      continue;
    }

    // Native menus cannot display the web fallback's decorative headers.
    if (sourceItem.header === true) {
      continue;
    }

    const normalizedItem: ContextMenuItem = {
      id: sourceItem.id,
      label:
        typeof sourceItem.detail === "string" && sourceItem.detail.length > 0
          ? `${sourceItem.label} (${sourceItem.detail})`
          : sourceItem.label,
      destructive: sourceItem.destructive === true,
      disabled: sourceItem.disabled === true,
      ...(sourceItem.separatorBefore === true ? { separatorBefore: true } : {}),
      ...(typeof sourceItem.checked === "boolean" ? { checked: sourceItem.checked } : {}),
      ...(typeof sourceItem.accelerator === "string"
        ? { accelerator: sourceItem.accelerator }
        : {}),
      ...(typeof sourceItem.icon === "string" && sourceItem.icon.length > 0
        ? { icon: sourceItem.icon }
        : {}),
      ...(typeof sourceItem.iconImage === "string" ? { iconImage: sourceItem.iconImage } : {}),
    };

    if (sourceItem.children) {
      const normalizedChildren = normalizeContextMenuItems(sourceItem.children);
      if (normalizedChildren.length === 0) {
        continue;
      }
      normalizedItem.children = normalizedChildren;
    }

    normalizedItems.push(normalizedItem);
  }

  return normalizedItems;
}

// popup() takes window points; renderer CSS coordinates must account for page zoom.
const normalizePosition = (
  position: Option.Option<ElectronMenuPosition>,
  zoomFactor: number,
): Option.Option<ElectronMenuPosition> =>
  Option.filter(
    position,
    ({ x, y }) =>
      Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && Number.isFinite(zoomFactor),
  ).pipe(
    Option.map(({ x, y }) => ({ x: Math.floor(x * zoomFactor), y: Math.floor(y * zoomFactor) })),
  );

// Renderer icons are 32px PNGs; a 2x representation keeps them 16pt and sharp on Retina.
function menuBrandIconImage(dataUrl: string): Option.Option<Electron.NativeImage> {
  try {
    const image = Electron.nativeImage.createEmpty();
    image.addRepresentation({ scaleFactor: 2, dataURL: dataUrl });
    return image.isEmpty() ? Option.none() : Option.some(image);
  } catch {
    return Option.none();
  }
}

const TEMPLATE_MENU_ICON_CACHE_MAX = 256;
const DARK_MENU_ICON_SHADE = 224;
const LIGHT_MENU_ICON_SHADE = 76;
const DISABLED_MENU_ICON_OPACITY = 0.45;

// Grayscale RGB channels are equal, so premultiplied tinting works identically for BGRA and RGBA bitmaps.
function tintMonochromeMenuIcon(
  dataUrl: string,
  dark: boolean,
  disabled: boolean,
): Option.Option<Electron.NativeImage> {
  try {
    const decoded = Electron.nativeImage.createFromDataURL(dataUrl);
    if (decoded.isEmpty()) {
      return Option.none();
    }
    const { width, height } = decoded.getSize();
    if (width <= 0 || height <= 0) {
      return Option.none();
    }
    const bitmap = Buffer.from(decoded.toBitmap());
    if (bitmap.length !== width * height * 4) {
      return Option.none();
    }
    const shade = dark ? DARK_MENU_ICON_SHADE : LIGHT_MENU_ICON_SHADE;
    const opacity = disabled ? DISABLED_MENU_ICON_OPACITY : 1;
    for (let offset = 0; offset < bitmap.length; offset += 4) {
      const alpha = Math.round((bitmap[offset + 3] ?? 0) * opacity);
      const premultiplied = Math.round((shade * alpha) / 255);
      bitmap[offset] = premultiplied;
      bitmap[offset + 1] = premultiplied;
      bitmap[offset + 2] = premultiplied;
      bitmap[offset + 3] = alpha;
    }
    const tinted = Electron.nativeImage.createFromBitmap(bitmap, {
      width,
      height,
      scaleFactor: 2,
    });
    return tinted.isEmpty() ? Option.none() : Option.some(tinted);
  } catch {
    return Option.none();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  let destructiveMenuIconCache: Option.Option<Electron.NativeImage> | undefined;
  const templateMenuIconCache = new Map<string, Option.Option<Electron.NativeImage>>();

  const getTemplateMenuIcon = (
    dataUrl: string,
    disabled: boolean,
  ): Option.Option<Electron.NativeImage> => {
    const dark = platform === "darwin" ? false : Electron.nativeTheme?.shouldUseDarkColors === true;
    const cacheKey =
      platform === "darwin" ? dataUrl : `${dark ? "d" : "l"}|${disabled ? "0" : "1"}|${dataUrl}`;
    const cached = templateMenuIconCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    let resolved: Option.Option<Electron.NativeImage>;
    if (platform === "darwin") {
      resolved = menuBrandIconImage(dataUrl);
      if (Option.isSome(resolved)) {
        resolved.value.setTemplateImage(true);
      }
    } else {
      resolved = tintMonochromeMenuIcon(dataUrl, dark, disabled);
    }

    if (templateMenuIconCache.size >= TEMPLATE_MENU_ICON_CACHE_MAX) {
      templateMenuIconCache.clear();
    }
    templateMenuIconCache.set(cacheKey, resolved);
    return resolved;
  };

  const getDestructiveMenuIcon = (): Option.Option<Electron.NativeImage> => {
    if (platform !== "darwin") {
      return Option.none();
    }
    if (destructiveMenuIconCache !== undefined) {
      return destructiveMenuIconCache;
    }

    try {
      const icon = Electron.nativeImage.createFromNamedImage("trash").resize({
        width: 12,
        height: 12,
      });
      icon.setTemplateImage(true);
      destructiveMenuIconCache = icon.isEmpty() ? Option.none() : Option.some(icon);
    } catch {
      destructiveMenuIconCache = Option.none();
    }

    return destructiveMenuIconCache;
  };

  const buildTemplate = (
    entries: readonly ContextMenuItem[],
    complete: (selectedItemId: Option.Option<string>) => void,
  ): Electron.MenuItemConstructorOptions[] => {
    const template: Electron.MenuItemConstructorOptions[] = [];
    let hasInsertedDestructiveSeparator = false;
    let sectionStartedByExplicitSeparator = false;
    const appendSeparator = () => {
      if (template.length === 0 || template.at(-1)?.type === "separator") return;
      template.push({ type: "separator" });
    };

    for (const item of entries) {
      if (item.separatorBefore) {
        appendSeparator();
        sectionStartedByExplicitSeparator = true;
      }
      if (
        item.destructive &&
        !hasInsertedDestructiveSeparator &&
        !sectionStartedByExplicitSeparator &&
        template.length > 0
      ) {
        appendSeparator();
        hasInsertedDestructiveSeparator = true;
      }

      const itemOption: Electron.MenuItemConstructorOptions = {
        // Electron reads a single & as a mnemonic marker and drops it.
        label: item.label.replaceAll("&", "&&"),
        enabled: !item.disabled,
        ...(typeof item.checked === "boolean" ? { type: "checkbox", checked: item.checked } : {}),
        // Shown beside the label for learning; the app's own handler runs the key.
        ...(item.accelerator ? { accelerator: item.accelerator, registerAccelerator: false } : {}),
      };
      if (item.children && item.children.length > 0) {
        itemOption.submenu = buildTemplate(item.children, complete);
      } else {
        itemOption.click = () => complete(Option.some(item.id));
      }
      if (typeof item.checked !== "boolean" && item.iconImage !== undefined) {
        const image =
          item.icon !== undefined
            ? getTemplateMenuIcon(item.iconImage, item.disabled === true)
            : menuBrandIconImage(item.iconImage);
        if (Option.isSome(image)) {
          itemOption.icon = image.value;
        }
      }
      if (
        itemOption.icon === undefined &&
        item.destructive &&
        (!item.children || item.children.length === 0)
      ) {
        const destructiveIcon = getDestructiveMenuIcon();
        if (Option.isSome(destructiveIcon)) {
          itemOption.icon = destructiveIcon.value;
        }
      }

      template.push(itemOption);
    }

    return template;
  };

  return ElectronMenu.of({
    pasteAndMatchStyle: Effect.sync(() => {
      const focused = Electron.webContents.getFocusedWebContents();
      // A mounted guest can report focus while the host owns the focused frame.
      const target = focused?.hostWebContents ?? focused;
      if (target && !target.isDestroyed()) {
        target.pasteAndMatchStyle();
      }
    }),
    setApplicationMenu: Effect.fn("ElectronMenu.setApplicationMenu")(function (template) {
      return Effect.try({
        try: () => {
          Electron.Menu.setApplicationMenu(Electron.Menu.buildFromTemplate([...template]));
        },
        catch: (cause) =>
          new ElectronMenuOperationError({
            operation: "set-application-menu",
            platform,
            windowId: null,
            itemCount: template.length,
            cause,
          }),
      }).pipe(Effect.orDie);
    }),
    popupTemplate: Effect.fn("ElectronMenu.popupTemplate")(function (input) {
      return input.template.length === 0
        ? Effect.void
        : Effect.try({
            try: () =>
              Electron.Menu.buildFromTemplate([...input.template]).popup({
                window: input.window,
                ...(input.frame ? { frame: input.frame } : {}),
                ...(Option.isSome(input.source) ? { sourceType: input.source.value } : {}),
              }),
            catch: (cause) =>
              new ElectronMenuOperationError({
                operation: "popup-template",
                platform,
                windowId: input.window.id,
                itemCount: input.template.length,
                cause,
              }),
          }).pipe(Effect.orDie);
    }),
    showContextMenu: Effect.fn("ElectronMenu.showContextMenu")(function (input) {
      return Effect.callback<Option.Option<string>>((resume) => {
        const normalizedItems = normalizeContextMenuItems(input.items);
        if (normalizedItems.length === 0) {
          resume(Effect.succeedNone);
          return;
        }

        let completed = false;
        const complete = (selectedItemId: Option.Option<string>) => {
          if (completed) {
            return;
          }
          completed = true;
          resume(Effect.succeed(selectedItemId));
        };

        try {
          const menu = Electron.Menu.buildFromTemplate(buildTemplate(normalizedItems, complete));
          const popupPosition = normalizePosition(
            input.position,
            input.window.webContents.getZoomFactor(),
          );
          const popupOptions = Option.match(popupPosition, {
            onNone: (): Electron.PopupOptions => ({
              window: input.window,
              callback: () => complete(Option.none()),
            }),
            onSome: (position): Electron.PopupOptions => ({
              window: input.window,
              x: position.x,
              y: position.y,
              callback: () => complete(Option.none()),
            }),
          });
          menu.popup(
            Option.isSome(input.source)
              ? { ...popupOptions, sourceType: input.source.value }
              : popupOptions,
          );
        } catch (cause) {
          if (completed) {
            return;
          }
          completed = true;
          resume(
            Effect.die(
              new ElectronMenuOperationError({
                operation: "show-context-menu",
                platform,
                windowId: input.window.id,
                itemCount: normalizedItems.length,
                cause,
              }),
            ),
          );
        }
      });
    }),
  });
});

export const layer = Layer.effect(ElectronMenu, make);
