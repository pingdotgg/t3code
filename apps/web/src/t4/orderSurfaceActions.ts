import type { ThreadWorkKind } from "@t3tools/contracts/threadWorkKind";

// Browser, files, designs, side chat, subagents, linked items, terminal, device.
const GENERAL_WORK_ORDER = ["B", "F", "G", "S", "A", "L", "T", "M"];

/** Threads without a codebase lead with documents and leave out the diff and pull request. */
export function orderSurfaceActions<T extends { readonly shortcut: string }>(
  workKind: ThreadWorkKind | undefined,
  actions: ReadonlyArray<T>,
): ReadonlyArray<T> {
  if (workKind !== "general") return actions;
  return GENERAL_WORK_ORDER.flatMap((shortcut) =>
    actions.filter((action) => action.shortcut === shortcut),
  );
}
