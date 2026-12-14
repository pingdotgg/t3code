/** A Moorage Next view inside T3 Code's right panel: which view, its key and its tab title. */
export interface MoorageSurface {
  readonly id: `moorage:${string}`;
  readonly kind: "moorage";
  readonly view: string;
  readonly key: string;
  readonly title: string;
}

export function moorageSurface(view: string, key: string, title: string): MoorageSurface {
  return { id: `moorage:${view}:${key}`, kind: "moorage", view, key, title };
}
