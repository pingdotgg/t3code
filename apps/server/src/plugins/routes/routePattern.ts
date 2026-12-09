import { isPackageRelativePath } from "../host/manifest.ts";

export type CompiledRoute = { readonly path: string };

export function compileRoute(pattern: string): CompiledRoute {
  const path = pattern.replace(/^\/+/, "").replace(/^\.\//, "");
  if (path !== "" && !isPackageRelativePath(path)) {
    throw new Error("Invalid plugin HTTP route path.");
  }
  return { path };
}

export function matchRoute<Route extends CompiledRoute>(
  routes: ReadonlyArray<Route>,
  subPath: string,
): { route: Route; params: Record<string, string>; rest?: string } | undefined {
  const route = routes.find(({ path }) => path === subPath);
  return route === undefined ? undefined : { route, params: {} };
}
