import type * as Path from "effect/Path";

/** fx keeps its profile in `FX_HOME` when set, else `~/.fx`. */
export function fxProfileDir(environment: NodeJS.ProcessEnv, path: Path.Path): string | undefined {
  const fxHome = environment.FX_HOME?.trim();
  if (fxHome) return fxHome;
  const home = environment.HOME?.trim();
  return home ? path.join(home, ".fx") : undefined;
}
