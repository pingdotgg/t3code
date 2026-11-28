import { ContextMenuView, type MenuItem } from "app-t3uikit";
import { type ReactNode, useCallback, useLayoutEffect, useRef } from "react";
import { registerView, type SharedViewProps, viewPropsSetters } from "react-nitro-renderer";

interface NativeProps extends SharedViewProps {
  items?: MenuItem[];
  menuTitle?: string;
}

declare module "react-nitro-renderer" {
  interface ViewDefinitionMap {
    ContextMenuView: { view: ContextMenuView; props: NativeProps };
  }
}

const NativeContextMenu = registerView("ContextMenuView", () => new ContextMenuView(), {
  ...viewPropsSetters,
  items: (view, value) => {
    view.items = value ?? [];
  },
  menuTitle: (view, value) => {
    view.menuTitle = value ?? "";
  },
});

/** A native menu entry; one with `children` is a submenu. */
export type MenuEntry = {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string;
  readonly systemImage?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  readonly on?: boolean;
  readonly children?: ReadonlyArray<MenuEntry>;
};

function flattenUnder(entries: ReadonlyArray<MenuEntry>, parent: string): MenuItem[] {
  return entries.flatMap((entry) => [
    {
      id: entry.id,
      title: entry.title,
      subtitle: entry.subtitle ?? "",
      systemImage: entry.systemImage ?? "",
      parent,
      destructive: entry.destructive ?? false,
      disabled: entry.disabled ?? false,
      on: entry.on ?? false,
    },
    ...flattenUnder(entry.children ?? [], entry.id),
  ]);
}

/** The native menu's flat form: submenu entries are named by their children's `parent`. */
export function flattenMenu(entries: ReadonlyArray<MenuEntry>): MenuItem[] {
  return flattenUnder(entries, "");
}

/**
 * Long press opens a native context menu that lifts its children, like apps/mobile's
 * `shouldOpenOnLongPress` menus. Taps still reach the children.
 */
export function ContextMenu(
  props: Omit<SharedViewProps, "children"> & {
    readonly items: ReadonlyArray<MenuEntry>;
    readonly title?: string;
    readonly onSelect: (id: string) => void;
    readonly children?: ReactNode;
  },
) {
  const { items, title, onSelect, ...viewProps } = props;
  const handler = useRef(onSelect);
  useLayoutEffect(() => {
    handler.current = onSelect;
  });
  const ref = useCallback((view: ContextMenuView | null) => {
    if (view === null) return;
    view.setOnSelect((id) => handler.current(id));
    return () => view.setOnSelect(undefined);
  }, []);
  return (
    <NativeContextMenu
      {...viewProps}
      items={flattenMenu(items)}
      menuTitle={title ?? ""}
      ref={ref}
    />
  );
}
