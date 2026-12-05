import { readA2uiPath, resolveA2uiPath, rootA2uiScope, type A2uiScope } from "./expressions.ts";
import {
  A2UI_MAX_TEMPLATE_ITEMS,
  A2UI_MAX_TREE_DEPTH,
  isA2uiRecord,
  type A2uiError,
  type A2uiSurfaceState,
} from "./protocol.ts";
import { joinJsonPointer } from "./surface.ts";

export interface A2uiChildInstance {
  readonly componentId: string;
  readonly scope: A2uiScope;
  /** Stable among siblings, for list keys. */
  readonly key: string;
}

/**
 * Expands a `ChildList`: static ids keep the parent scope; a template instantiates its component
 * once per item of the bound array, each in a child scope for relative paths and `@index`.
 */
export function resolveA2uiChildren(
  children: unknown,
  scope: A2uiScope,
): ReadonlyArray<A2uiChildInstance> {
  if (Array.isArray(children)) {
    return children.flatMap((id, index) =>
      typeof id === "string" ? [{ componentId: id, scope, key: `${id}:${index}` }] : [],
    );
  }
  if (!isA2uiRecord(children) || typeof children.componentId !== "string") return [];
  if (typeof children.path !== "string") return [];
  const items = readA2uiPath(children.path, scope);
  if (!Array.isArray(items)) return [];
  const base = resolveA2uiPath(children.path, scope);
  const componentId = children.componentId;
  return items.slice(0, A2UI_MAX_TEMPLATE_ITEMS).map((_, index) => ({
    componentId,
    key: `${componentId}#${index}`,
    scope: {
      dataModel: scope.dataModel,
      basePath: joinJsonPointer(base, [index]),
      indices: [...scope.indices, index],
    },
  }));
}

/** Most component instances one surface may render, counting repeated references and templates. */
const A2UI_MAX_RENDERED_NODES = 2_000;

const CHILD_PROPERTIES = ["child", "trigger", "content"] as const;

/**
 * Whether the surface renders at most `budget` component instances. Ids may be referenced from
 * many parents, so a few dozen components can name billions of instances; renderers check this
 * first instead of finding out while rendering.
 */
export function a2uiSurfaceFitsBudget(
  components: Readonly<Record<string, { readonly [key: string]: unknown }>>,
  scope: A2uiScope,
  budget = A2UI_MAX_RENDERED_NODES,
): boolean {
  let visited = 0;
  const visit = (id: unknown, at: A2uiScope, ancestors: ReadonlySet<string>): boolean => {
    if (typeof id !== "string" || ancestors.has(id) || ancestors.size > A2UI_MAX_TREE_DEPTH)
      return true;
    const component = Object.hasOwn(components, id) ? components[id] : undefined;
    if (component === undefined) return true;
    if (++visited > budget) return false;
    const within = new Set(ancestors).add(id);
    for (const child of resolveA2uiChildren(component.children, at)) {
      if (!visit(child.componentId, child.scope, within)) return false;
    }
    for (const key of CHILD_PROPERTIES) {
      if (!visit(component[key], at, within)) return false;
    }
    if (Array.isArray(component.tabs)) {
      for (const tab of component.tabs) {
        if (isA2uiRecord(tab) && !visit(tab.child, at, within)) return false;
      }
    }
    return true;
  };
  return visit("root", scope, new Set());
}

/** Every id a component names as a child, template or tab, without expanding templates. */
function childIds(component: { readonly [key: string]: unknown }): ReadonlyArray<unknown> {
  const { children, tabs } = component;
  return [
    ...(Array.isArray(children) ? children : isA2uiRecord(children) ? [children.componentId] : []),
    ...CHILD_PROPERTIES.map((key) => component[key]),
    ...(Array.isArray(tabs) ? tabs.filter(isA2uiRecord).map((tab) => tab.child) : []),
  ];
}

/**
 * The structural errors an applied surface can have that no single message shows: a component
 * that contains itself, or more instances than a client renders once ids and templates expand.
 */
export function checkA2uiSurfaceTree(surface: A2uiSurfaceState): A2uiError | undefined {
  const { components } = surface;
  const done = new Set<string>();
  const open = new Set<string>();
  const cycleFrom = (id: unknown): string | undefined => {
    if (typeof id !== "string" || done.has(id) || !Object.hasOwn(components, id)) return undefined;
    if (open.has(id)) return id;
    open.add(id);
    for (const child of childIds(components[id]!)) {
      const found = cycleFrom(child);
      if (found !== undefined) return found;
    }
    open.delete(id);
    done.add(id);
    return undefined;
  };
  for (const id of Object.keys(components)) {
    const cycle = cycleFrom(id);
    if (cycle !== undefined) {
      return {
        code: "INTEGRITY_ERROR",
        surfaceId: surface.surfaceId,
        path: "",
        message: `Component "${cycle}" contains itself. A component may appear only once on any path from the root.`,
      };
    }
  }
  if (!a2uiSurfaceFitsBudget(components, rootA2uiScope(surface.dataModel))) {
    return {
      code: "VALIDATION_FAILED",
      surfaceId: surface.surfaceId,
      path: "",
      message: `Surface "${surface.surfaceId}" expands to more than ${A2UI_MAX_RENDERED_NODES} component instances. Reference each component from one parent, and keep templates and their data small.`,
    };
  }
  return undefined;
}
