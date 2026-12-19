import type {
  ContextMenuItem,
  SidebarProjectSection,
  SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { listSidebarSectionMoveTargets } from "../../sidebarProjectSections";

export const SECTION_MENU_NEW_SUB = "section:new-sub";
export const SECTION_MENU_EDIT = "section:edit";
export const SECTION_MENU_DELETE = "section:delete";
const SECTION_MENU_MOVE_ROOT = "section:move:root";
const SECTION_MENU_MOVE_PREFIX = "section:move:id:";

const PROJECT_MENU_SECTION_ROOT = "project:section:root";
const PROJECT_MENU_SECTION_NEW = "project:section:new";
const PROJECT_MENU_SECTION_PREFIX = "project:section:id:";

function indentedSectionLabel(name: string, depth: number): string {
  return depth === 0 ? name : `${"\u00A0\u00A0".repeat(Math.min(depth, 6))}${name}`;
}

export function buildSectionContextMenuItems(
  config: SidebarProjectSectionsConfig,
  section: SidebarProjectSection,
  resolve: MessageResolver,
): ContextMenuItem[] {
  const validTargets = listSidebarSectionMoveTargets(config, {
    excludeSubtreeOfSectionId: section.id,
  });

  const moveChildren: ContextMenuItem[] = [
    {
      id: SECTION_MENU_MOVE_ROOT,
      label: resolve(msg({ context: "sidebar section move target" })`Top level`),
      checked: section.parentId === null,
    },
    ...validTargets.map((target) => ({
      id: `${SECTION_MENU_MOVE_PREFIX}${target.section.id}`,
      label: indentedSectionLabel(target.section.name, target.depth),
      checked: section.parentId === target.section.id,
    })),
  ];

  return [
    {
      id: SECTION_MENU_NEW_SUB,
      label: resolve(msg`New sub-section`),
      icon: "folder",
    },
    {
      id: SECTION_MENU_EDIT,
      label: resolve(msg`Rename section`),
      icon: "pencil",
    },
    {
      id: "section:move",
      label: resolve(msg`Move section to`),
      icon: "list-tree",
      children: moveChildren,
    },
    {
      id: SECTION_MENU_DELETE,
      label: resolve(msg`Delete section`),
      destructive: true,
      separatorBefore: true,
    },
  ];
}

export function buildMoveProjectToSectionMenuItem(
  config: SidebarProjectSectionsConfig,
  currentSectionId: string | null,
  resolve: MessageResolver,
): ContextMenuItem {
  const targets = listSidebarSectionMoveTargets(config);
  const children: ContextMenuItem[] = [
    ...(currentSectionId !== null || targets.length > 0
      ? [
          {
            id: PROJECT_MENU_SECTION_ROOT,
            label: resolve(
              msg({ context: "sidebar project section destination" })`Top level (no section)`,
            ),
            checked: currentSectionId === null,
          },
        ]
      : []),
    ...targets.map((target) => ({
      id: `${PROJECT_MENU_SECTION_PREFIX}${target.section.id}`,
      label: indentedSectionLabel(target.section.name, target.depth),
      checked: currentSectionId === target.section.id,
    })),
    {
      id: PROJECT_MENU_SECTION_NEW,
      label: resolve(msg`New section…`),
      icon: "folder",
      separatorBefore: targets.length > 0 || currentSectionId !== null,
    },
  ];

  return {
    id: "project:move-to-section",
    label: resolve(msg`Move to section`),
    icon: "folder",
    children,
  };
}

export function parseSectionMoveTarget(actionId: string): string | null | undefined {
  if (actionId === SECTION_MENU_MOVE_ROOT) return null;
  if (actionId.startsWith(SECTION_MENU_MOVE_PREFIX)) {
    return actionId.slice(SECTION_MENU_MOVE_PREFIX.length);
  }
  return undefined;
}

export function parseProjectSectionTarget(
  actionId: string,
):
  | { readonly kind: "new" }
  | { readonly kind: "assign"; readonly sectionId: string | null }
  | null {
  if (actionId === PROJECT_MENU_SECTION_NEW) return { kind: "new" };
  if (actionId === PROJECT_MENU_SECTION_ROOT) return { kind: "assign", sectionId: null };
  if (actionId.startsWith(PROJECT_MENU_SECTION_PREFIX)) {
    return { kind: "assign", sectionId: actionId.slice(PROJECT_MENU_SECTION_PREFIX.length) };
  }
  return null;
}
