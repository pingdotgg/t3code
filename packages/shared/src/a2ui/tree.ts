import { readA2uiPath, resolveA2uiPath, type A2uiScope } from "./expressions.ts";
import { A2UI_MAX_TEMPLATE_ITEMS, isA2uiRecord } from "./protocol.ts";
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
