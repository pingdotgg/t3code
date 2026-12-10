import { isPackageRelativePath } from "../host/manifest.ts";

const priority = { prefix: 0, parameter: 1, exact: 2 } as const;

export type CompiledRoute = {
  readonly path: string;
  readonly key: string;
  readonly kind: keyof typeof priority;
  readonly segments: ReadonlyArray<string>;
};

export function compileRoute(pattern: string): CompiledRoute {
  const path = pattern.replace(/^\/+/, "").replace(/^\.\//, "");
  const segments = path === "" ? [] : path.split("/");
  const wildcard = segments.at(-1) === "*";
  if (wildcard) segments.pop();

  const shape = segments.map((segment) => {
    const parameter = segment.startsWith(":");
    const name = parameter ? segment.slice(1) : segment;
    if (segment.includes("*") || !isPackageRelativePath(name)) {
      throw new Error("Invalid plugin HTTP route path.");
    }
    return parameter ? ":" : segment;
  });
  if (wildcard) {
    return { path, key: [...shape, "*"].join("/"), kind: "prefix", segments };
  }
  return {
    path,
    key: shape.join("/"),
    kind: shape.includes(":") ? "parameter" : "exact",
    segments,
  };
}

function matchSegments(segments: ReadonlyArray<string>, parts: ReadonlyArray<string>) {
  const params: Array<[string, string]> = [];
  for (const [index, segment] of segments.entries()) {
    const part = parts[index];
    if (segment.startsWith(":")) {
      if (!part) return;
      params.push([segment.slice(1), part]);
    } else if (segment !== part) {
      return;
    }
  }
  return Object.fromEntries(params);
}

export function matchRoute<Route extends CompiledRoute>(
  routes: ReadonlyArray<Route>,
  subPath: string,
): { route: Route; params: Record<string, string>; rest?: string } | undefined {
  let parts: string[] | undefined;
  let best: { route: Route; params: Record<string, string>; rest?: string } | undefined;
  for (const route of routes) {
    if (route.kind === "exact") {
      if (route.path === subPath) return { route, params: {} };
      continue;
    }

    if (best !== undefined) {
      const order =
        priority[route.kind] - priority[best.route.kind] ||
        route.segments.length - best.route.segments.length;
      if (order <= 0) continue;
    }

    parts ??= subPath === "" ? [] : subPath.split("/");
    const prefixLength = route.segments.length;
    const prefix = route.kind === "prefix";
    if (parts.length < prefixLength || (!prefix && parts.length !== prefixLength)) continue;
    const params = matchSegments(route.segments, parts);
    if (params === undefined) continue;

    best = prefix
      ? { route, params, rest: parts.slice(prefixLength).join("/") }
      : { route, params };
  }
  return best;
}
