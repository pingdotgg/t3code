import type { ContextMenuItem, ContextMenuSource } from "@t3tools/contracts/ipc";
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

export interface ElectronMenuPopupState {
  readonly open: boolean;
  readonly seq: number;
}

const ElectronMenuOperation = Schema.Literals([
  "set-application-menu",
  "popup-application-menu",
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
    readonly popupApplicationMenu: (
      input: ElectronMenuPosition & { readonly window: Electron.BrowserWindow },
    ) => Effect.Effect<void>;
    readonly getPopupState: () => ElectronMenuPopupState;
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
function menuIconImage(dataUrl: string): Option.Option<Electron.NativeImage> {
  try {
    const image = Electron.nativeImage.createEmpty();
    image.addRepresentation({ scaleFactor: 2, dataURL: dataUrl });
    return image.isEmpty() ? Option.none() : Option.some(image);
  } catch {
    return Option.none();
  }
}

export function makeOpenMenuTracker() {
  let count = 0;
  let seq = 0;
  const active = new Map<object, () => void>();
  return {
    getPopupState: (): ElectronMenuPopupState => ({ open: count > 0, seq }),
    isOpen: (menu: object) => active.has(menu),
    popup(
      menu: {
        readonly items?: ReadonlyArray<{ readonly visible?: boolean }>;
        readonly popup: (o: Electron.PopupOptions) => void;
      },
      options: Electron.PopupOptions,
      onClosed = options.callback,
    ) {
      const owner = options.window;
      if (owner?.isDestroyed() || menu.items?.every((i) => i.visible === false)) {
        onClosed?.();
        return;
      }
      active.get(menu)?.();
      let open = true;
      const release = () => {
        if (!open) return false;
        open = false;
        owner?.off("closed", close);
        if (active.get(menu) === close) active.delete(menu);
        count -= 1;
        return true;
      };
      const close = () => {
        if (release()) onClosed?.();
      };
      active.set(menu, close);
      count += 1;
      seq += 1;
      owner?.once("closed", close);
      try {
        menu.popup({ ...options, callback: close });
      } catch (cause) {
        release();
        throw cause;
      }
    },
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  let destructiveMenuIconCache: Option.Option<Electron.NativeImage> | undefined;
  const openMenus = makeOpenMenuTracker();

  const popupUntilClosed = (
    operation: "popup-application-menu" | "popup-template",
    itemCount: number,
    buildMenu: () => Electron.Menu,
    options: Omit<Electron.PopupOptions, "callback"> & { readonly window: Electron.BrowserWindow },
  ) =>
    Effect.callback<void>((resume) => {
      try {
        openMenus.popup(buildMenu(), options, () => resume(Effect.void));
      } catch (cause) {
        resume(
          Effect.die(
            new ElectronMenuOperationError({
              operation,
              platform,
              windowId: options.window.id,
              itemCount,
              cause,
            }),
          ),
        );
      }
    });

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
      if (!item.destructive) {
        sectionStartedByExplicitSeparator = false;
      }

      const itemOption: Electron.MenuItemConstructorOptions = {
        // Electron reads a single & as a mnemonic marker and drops it.
        label: item.label.replaceAll("&", "&&"),
        enabled: !item.disabled,
        ...(typeof item.checked === "boolean" ? { type: "checkbox", checked: item.checked } : {}),
      };
      if (item.children && item.children.length > 0) {
        itemOption.submenu = buildTemplate(item.children, complete);
      } else {
        itemOption.click = () => complete(Option.some(item.id));
      }
      if (item.iconImage !== undefined) {
        const image = menuIconImage(item.iconImage);
        if (Option.isSome(image)) {
          itemOption.icon = image.value;
        }
      }
      if (item.destructive && (!item.children || item.children.length === 0)) {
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
    getPopupState: openMenus.getPopupState,
    popupApplicationMenu: Effect.fn("ElectronMenu.popupApplicationMenu")(function (input) {
      const menu = Electron.Menu.getApplicationMenu();
      return input.window.isDestroyed() || !menu || openMenus.isOpen(menu)
        ? Effect.void
        : popupUntilClosed("popup-application-menu", menu.items.length, () => menu, input);
    }),
    popupTemplate: Effect.fn("ElectronMenu.popupTemplate")(function (input) {
      return input.template.length === 0
        ? Effect.void
        : popupUntilClosed(
            "popup-template",
            input.template.length,
            () => Electron.Menu.buildFromTemplate([...input.template]),
            {
              window: input.window,
              ...(input.frame ? { frame: input.frame } : {}),
              ...(Option.isSome(input.source) ? { sourceType: input.source.value } : {}),
            },
          );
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
          openMenus.popup(
            menu,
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
