import { createElement, type ComponentType } from "react";

/**
 * Gives each `resetKey` its own menu instance. A list can hand a row another item while its menu
 * is open; replacing the instance closes that menu, so its actions cannot run on the next item.
 */
export function ownedMenu<Props extends object>(Menu: ComponentType<Props>) {
  return function OwnedMenu({
    resetKey,
    ...props
  }: Props & { readonly resetKey?: string | undefined }) {
    return createElement(Menu, { ...(props as Props), key: resetKey });
  };
}
