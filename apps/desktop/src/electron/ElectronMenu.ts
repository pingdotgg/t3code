import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Electron from "electron";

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
    readonly popupTemplate: (input: ElectronMenuTemplateInput) => Effect.Effect<void>;
    readonly popupApplicationMenu: (
      input: Required<Pick<Electron.PopupOptions, "x" | "y">> & {
        readonly window: Electron.BrowserWindow;
      },
    ) => Effect.Effect<void>;
    readonly getPopupState: () => ElectronMenuPopupState;
  }
>()("@t3tools/desktop/electron/ElectronMenu") {}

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
      options: Omit<Electron.PopupOptions, "callback">,
      onClosed: () => void,
    ) {
      const owner = options.window;
      if (owner?.isDestroyed() || menu.items?.every((i) => i.visible === false)) {
        onClosed();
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
        if (release()) onClosed();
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

  return ElectronMenu.of({
    pasteAndMatchStyle: Effect.sync(() => {
      const focused = Electron.webContents.getFocusedWebContents();
      // A mounted guest can report focus while the host owns the focused frame.
      // Chromium forwards the host's paste to the guest that has the keyboard, if any.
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
  });
});

export const layer = Layer.effect(ElectronMenu, make);
