import "./registerExtensions";

import { Fragment, useSyncExternalStore } from "react";

import {
  t4ExtensionSlots,
  type T4SidebarPlacement,
  type T4SidebarSectionContext,
} from "./T4ExtensionSlots";

export function T4SidebarSlotOutlet({
  placement,
  context,
}: {
  readonly placement: T4SidebarPlacement;
  readonly context: T4SidebarSectionContext;
}) {
  useSyncExternalStore(t4ExtensionSlots.subscribe, t4ExtensionSlots.getVersion);
  const sections = t4ExtensionSlots.listSidebarSections(placement, context);
  if (sections.length === 0) return null;
  return (
    <>
      {sections.map((section) => (
        <Fragment key={section.id}>{section.render(context)}</Fragment>
      ))}
    </>
  );
}
