import type { EnvironmentId, ScopedProjectRef } from "@t3tools/contracts";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";

import { resolveStorage } from "./lib/storage";

export type MachineRailPreferences = {
  readonly initialized: boolean;
  readonly visibility: Readonly<Record<string, boolean>>;
  readonly collapsed?: boolean;
  readonly order?: readonly string[];
};
type RailPreferences = Readonly<Record<string, MachineRailPreferences>>;
type VisibilityGroup = {
  readonly environmentId: EnvironmentId;
  readonly memberProjectRefs: readonly ScopedProjectRef[];
};

function sanitizeProjectOrder(order: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const key of order) {
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    unique.push(key);
  }
  return unique;
}

function sameStringOrder(a: readonly string[] | undefined, b: readonly string[]): boolean {
  const left = a ?? [];
  if (left.length !== b.length) return false;
  return left.every((value, index) => value === b[index]);
}

function buildMachinePreferences(input: {
  readonly initialized: boolean;
  readonly visibility: Readonly<Record<string, boolean>>;
  readonly collapsed?: boolean | undefined;
  readonly order?: readonly string[] | undefined;
}): MachineRailPreferences {
  const next: {
    initialized: boolean;
    visibility: Readonly<Record<string, boolean>>;
    collapsed?: boolean;
    order?: readonly string[];
  } = {
    initialized: input.initialized,
    visibility: input.visibility,
  };
  if (input.collapsed === true) next.collapsed = true;
  if (input.order && input.order.length > 0) next.order = input.order;
  return next;
}

export function reconcileProjectRailVisibility(
  current: RailPreferences,
  groups: readonly VisibilityGroup[],
  snapshotEnvironmentIds: readonly EnvironmentId[] = groups.map((group) => group.environmentId),
): RailPreferences {
  const groupsByEnvironment = new Map<string, VisibilityGroup[]>(
    snapshotEnvironmentIds.map((id) => [id, []]),
  );
  for (const group of groups) {
    const entries = groupsByEnvironment.get(group.environmentId) ?? [];
    entries.push(group);
    groupsByEnvironment.set(group.environmentId, entries);
  }
  const ready = new Set<string>(snapshotEnvironmentIds);
  let next: Record<string, MachineRailPreferences> | undefined;
  for (const [environmentId, entries] of groupsByEnvironment) {
    const previous = current[environmentId];
    if (!previous?.initialized && !ready.has(environmentId)) continue;
    if (
      previous?.initialized &&
      entries.every((entry) =>
        entry.memberProjectRefs.every((ref) => ref.projectId in previous.visibility),
      )
    )
      continue;
    const visibility = { ...previous?.visibility };
    for (const [index, entry] of entries.entries()) {
      for (const ref of entry.memberProjectRefs) {
        visibility[ref.projectId] ??= previous?.initialized !== true && index < 3;
      }
    }
    next ??= { ...current };
    next[environmentId] = buildMachinePreferences({
      initialized: true,
      visibility,
      collapsed: previous?.collapsed,
      order: previous?.order,
    });
  }
  return next ?? current;
}

interface ProjectRailState {
  readonly byEnvironment: RailPreferences;
  readonly reconcile: (
    groups: readonly VisibilityGroup[],
    snapshotEnvironmentIds?: readonly EnvironmentId[],
  ) => void;
  readonly setVisible: (projects: readonly ScopedProjectRef[], visible: boolean) => void;
  readonly setCollapsed: (environmentId: EnvironmentId, collapsed: boolean) => void;
  readonly toggleCollapsed: (environmentId: EnvironmentId) => void;
  readonly setOrder: (environmentId: EnvironmentId, order: readonly string[]) => void;
}

function restorePreferences(value: unknown): RailPreferences {
  if (!value || typeof value !== "object" || !("byEnvironment" in value)) return {};
  const byEnvironment = value.byEnvironment;
  if (!byEnvironment || typeof byEnvironment !== "object") return {};
  return Object.fromEntries(
    Object.entries(byEnvironment).flatMap(([id, machine]) => {
      if (
        !machine ||
        typeof machine !== "object" ||
        typeof machine.initialized !== "boolean" ||
        !machine.visibility ||
        typeof machine.visibility !== "object"
      )
        return [];
      const collapsed = "collapsed" in machine && machine.collapsed === true ? true : undefined;
      const order =
        "order" in machine && Array.isArray(machine.order)
          ? sanitizeProjectOrder(
              machine.order.filter((entry: unknown): entry is string => typeof entry === "string"),
            )
          : undefined;
      return [
        [
          id,
          buildMachinePreferences({
            initialized: machine.initialized,
            visibility: Object.fromEntries(
              Object.entries(machine.visibility).filter(
                (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
              ),
            ),
            collapsed,
            order,
          }),
        ],
      ];
    }),
  );
}

export const useProjectRailStore = create<ProjectRailState>()(
  persist(
    (set, get) => ({
      byEnvironment: {},
      reconcile: (groups, snapshotEnvironmentIds) => {
        const current = get().byEnvironment;
        const next = reconcileProjectRailVisibility(current, groups, snapshotEnvironmentIds);
        if (next !== current) set({ byEnvironment: next });
      },
      setVisible: (projects, visible) => {
        const state = get();
        const updates = new Map<string, Record<string, boolean>>();
        for (const ref of projects) {
          let visibility = updates.get(ref.environmentId);
          const previous = state.byEnvironment[ref.environmentId];
          if ((visibility ?? previous?.visibility)?.[ref.projectId] === visible) continue;
          if (!visibility) {
            visibility = { ...previous?.visibility };
            updates.set(ref.environmentId, visibility);
          }
          visibility[ref.projectId] = visible;
        }
        if (updates.size === 0) return;
        const next = { ...state.byEnvironment };
        for (const [environmentId, visibility] of updates) {
          const previous = state.byEnvironment[environmentId];
          const hasVisibleProject = Object.values(visibility).some(Boolean);
          next[environmentId] = buildMachinePreferences({
            initialized: previous?.initialized ?? false,
            visibility,
            collapsed: hasVisibleProject ? previous?.collapsed : undefined,
            order: previous?.order,
          });
        }
        set({ byEnvironment: next });
      },
      setCollapsed: (environmentId, collapsed) => {
        const state = get();
        const previous = state.byEnvironment[environmentId];
        if ((previous?.collapsed ?? false) === collapsed) return;
        set({
          byEnvironment: {
            ...state.byEnvironment,
            [environmentId]: buildMachinePreferences({
              initialized: previous?.initialized ?? false,
              visibility: previous?.visibility ?? {},
              collapsed,
              order: previous?.order,
            }),
          },
        });
      },
      toggleCollapsed: (environmentId) => {
        const collapsed = get().byEnvironment[environmentId]?.collapsed ?? false;
        get().setCollapsed(environmentId, !collapsed);
      },
      setOrder: (environmentId, order) => {
        const sanitized = sanitizeProjectOrder(order);
        const state = get();
        const previous = state.byEnvironment[environmentId];
        if (sameStringOrder(previous?.order, sanitized)) return;
        set({
          byEnvironment: {
            ...state.byEnvironment,
            [environmentId]: buildMachinePreferences({
              initialized: previous?.initialized ?? false,
              visibility: previous?.visibility ?? {},
              collapsed: previous?.collapsed,
              order: sanitized,
            }),
          },
        });
      },
    }),
    {
      name: "t3code:project-rail:v1",
      storage: createJSONStorage(() =>
        resolveStorage(typeof window !== "undefined" ? window.localStorage : undefined),
      ),
      partialize: (state) => ({ byEnvironment: state.byEnvironment }),
      merge: (persisted, state) => ({ ...state, byEnvironment: restorePreferences(persisted) }),
    },
  ),
);
