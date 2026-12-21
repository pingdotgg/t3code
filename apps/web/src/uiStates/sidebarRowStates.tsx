import {
  SidebarCompactThreadRow,
  type SidebarCompactThreadRowProps,
} from "../sidebarThreadRow/SidebarCompactThreadRow";
import { PROJECT } from "./sidebarRowFixtures";

/* States of the sidebar's thread rows, shared by the sheets that show them. */

export const noop = () => undefined;

export function threadRowProps(
  thread: SidebarCompactThreadRowProps["thread"],
  overrides: Partial<SidebarCompactThreadRowProps> = {},
): SidebarCompactThreadRowProps {
  return {
    thread,
    variantAction: "settle",
    sweepAction: null,
    snoozeWakeLabelText: null,
    isActive: false,
    jumpLabel: null,
    project: PROJECT,
    projectDisplayName: PROJECT.title,
    onThreadClick: noop,
    onThreadActivate: noop,
    onStartRename: noop,
    onRenameTitleChange: noop,
    onCommitRename: noop,
    onCancelRename: noop,
    isRenaming: false,
    renamingTitle: "",
    onContextMenu: noop,
    ...overrides,
  };
}

export function threadRow(props: SidebarCompactThreadRowProps) {
  return () => (
    <ul>
      <SidebarCompactThreadRow {...props} />
    </ul>
  );
}

export async function waitForImages(cell: HTMLElement) {
  await Promise.all([...cell.querySelectorAll("img")].map((image) => image.decode()));
}
