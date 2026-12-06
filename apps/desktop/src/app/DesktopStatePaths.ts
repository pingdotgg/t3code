import { resolveDataHome } from "@l3tools/shared/dataHome";
import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

export interface DesktopHomes {
  /** The server home: L3's own, or the upstream app's when its data is used in place. */
  readonly baseDir: string;
  /** The server's state directory inside `baseDir`. */
  readonly stateDir: string;
  /**
   * Desktop-owned files, always in L3's own home. They hold safeStorage-encrypted secrets, and
   * the safeStorage key belongs to the app name, so the upstream app's copies cannot be read here.
   */
  readonly desktopStateDir: string;
}

export function resolveDesktopHomes(input: {
  readonly homeDirectory: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly l3Home: Option.Option<string>;
}): DesktopHomes {
  const configured = input.l3Home.pipe(
    Option.map((value) => value.trim()),
    Option.filter((value) => value.length > 0),
  );
  const useDevSubdir = input.isDevelopment && Option.isNone(configured);
  const l3Home = Option.getOrElse(configured, () => input.joinPath(input.homeDirectory, ".l3"));
  // Dev keeps its own state under ~/.l3/dev whatever the recorded data choice is.
  const baseDir =
    Option.isSome(configured) || input.isDevelopment
      ? l3Home
      : resolveDataHome({ env: {}, homeDirectory: input.homeDirectory }).home;
  return {
    baseDir,
    stateDir: input.joinPath(baseDir, useDevSubdir ? "dev" : "userdata"),
    desktopStateDir: useDevSubdir
      ? input.joinPath(l3Home, "dev", "desktop")
      : input.joinPath(l3Home, "desktop"),
  };
}
